"""Servicio auxiliar de voz para la excavadora IoT (práctica 5.3).

Una sola ruta nueva: POST /voice/interpret. Recibe audio (o texto de prueba), consulta
Gemini o Groq y devuelve una PROPUESTA validada contra el catálogo real. No ejecuta
movimientos ni toca las 21 APIs, la base de datos ni el hardware.

    uvicorn main:app --host 127.0.0.1 --port 8001
"""

from __future__ import annotations

import inspect
import logging
import os
from contextlib import asynccontextmanager
from dataclasses import dataclass, field

import httpx
from dotenv import load_dotenv
from fastapi import FastAPI, File, Form, Header, Request, UploadFile
from fastapi.exceptions import RequestValidationError
from fastapi.middleware.cors import CORSMiddleware
from fastapi.responses import JSONResponse

from providers import ConstructorInstruccion, ProveedorGemini, ProveedorGroq, RegistroProveedores
from rutinas import RepertorioRutinas
from schemas import ErrorServicio, PalabraClave, RespuestaInterpretacion
from servicios import ClienteApiIoT, ErrorServicioVoz, InterpreteVoz, LimitadorPeticiones, ValidadorAudio

load_dotenv()
registro_log = logging.getLogger("voz-iot")


@dataclass(frozen=True)
class Configuracion:
    """Variables de entorno (.env solo en el servidor; .env.example sin valores reales)."""

    api_base_url: str = "https://quetzali-iot.duckdns.org"
    cors_origins: list[str] = field(default_factory=lambda: ["https://quetzali-vit.github.io"])
    gemini_api_key: str = ""
    gemini_model: str = "gemini-2.5-flash"
    groq_api_key: str = ""
    groq_stt_model: str = "whisper-large-v3-turbo"
    groq_chat_model: str = "openai/gpt-oss-120b"
    max_audio_bytes: int = 2 * 1024 * 1024
    max_audio_ms: int = 8000
    ia_timeout_s: float = 20
    limite_por_minuto: int = 10
    palabra_clave: str = "carrito"  # vacía = sin palabra de activación
    rutinas_archivo: str = ""  # vacío = frontend/rutinas.json del mismo repositorio

    @classmethod
    def desde_entorno(cls) -> "Configuracion":
        e = os.environ.get
        origenes = [o.strip().rstrip("/") for o in e("CORS_ORIGINS", "https://quetzali-vit.github.io").split(",") if o.strip()]
        return cls(
            api_base_url=e("API_BASE_URL", cls.api_base_url),
            cors_origins=origenes,
            gemini_api_key=e("GEMINI_API_KEY", ""),
            gemini_model=e("GEMINI_MODEL", cls.gemini_model),
            groq_api_key=e("GROQ_API_KEY", ""),
            groq_stt_model=e("GROQ_STT_MODEL", cls.groq_stt_model),
            groq_chat_model=e("GROQ_CHAT_MODEL", cls.groq_chat_model),
            max_audio_bytes=int(e("MAX_AUDIO_BYTES", cls.max_audio_bytes)),
            max_audio_ms=int(e("MAX_AUDIO_MS", cls.max_audio_ms)),
            ia_timeout_s=float(e("IA_TIMEOUT_S", cls.ia_timeout_s)),
            limite_por_minuto=int(e("LIMITE_POR_MINUTO", cls.limite_por_minuto)),
            palabra_clave=e("PALABRA_CLAVE", cls.palabra_clave).strip(),
            rutinas_archivo=e("RUTINAS_ARCHIVO", cls.rutinas_archivo).strip(),
        )


class AccesoRedPrivada:
    """Middleware ASGI: permite que una página HTTPS pública (GitHub Pages) llame a este servicio
    cuando corre en 127.0.0.1 durante las pruebas (Chrome «Private Network Access»).
    En EC2, detrás del proxy HTTPS, no hace falta pero no estorba."""

    def __init__(self, app):
        self.app = app

    async def __call__(self, scope, receive, send):
        if scope["type"] != "http" or scope["method"] != "OPTIONS":
            return await self.app(scope, receive, send)
        pide = any(k == b"access-control-request-private-network" for k, _ in scope.get("headers", []))

        async def enviar(mensaje):
            if pide and mensaje["type"] == "http.response.start":
                mensaje.setdefault("headers", []).append((b"access-control-allow-private-network", b"true"))
            await send(mensaje)

        await self.app(scope, receive, enviar)


class LimiteCuerpo:
    """Middleware ASGI: rechaza cuerpos enormes antes de leerlos (Content-Length)."""

    def __init__(self, app, maximo: int):
        self.app = app
        self.maximo = maximo

    async def __call__(self, scope, receive, send):
        if scope["type"] == "http":
            for clave, valor in scope.get("headers", []):
                if clave == b"content-length" and valor.isdigit() and int(valor) > self.maximo:
                    respuesta = JSONResponse({"detail": "La solicitud es demasiado grande", "tipo": "audio"}, status_code=413)
                    return await respuesta(scope, receive, send)
        await self.app(scope, receive, send)


def crear_app(config: Configuracion | None = None, *, registro: RegistroProveedores | None = None,
              api: ClienteApiIoT | None = None, rutinas: RepertorioRutinas | None = None) -> FastAPI:
    """Fábrica de la aplicación. Las pruebas inyectan proveedores, API y rutinas simulados."""
    config = config or Configuracion.desde_entorno()
    registro = registro or RegistroProveedores(
        ProveedorGemini(config.gemini_api_key, config.gemini_model, config.ia_timeout_s),
        ProveedorGroq(config.groq_api_key, config.groq_stt_model, config.groq_chat_model, config.ia_timeout_s),
    )
    validador_audio = ValidadorAudio(config.max_audio_bytes, config.max_audio_ms)
    limitador = LimitadorPeticiones(config.limite_por_minuto)
    clave = PalabraClave(config.palabra_clave) if config.palabra_clave else None
    rutinas = rutinas if rutinas is not None else RepertorioRutinas.cargar(config.rutinas_archivo or None)
    registro_log.info("Rutinas cargadas: %d", len(rutinas))
    interprete = InterpreteVoz(registro, ConstructorInstruccion(clave), config.ia_timeout_s, clave, rutinas)
    http_propio: list[httpx.AsyncClient] = []

    @asynccontextmanager
    async def ciclo(app: FastAPI):
        if api is None:
            cliente = httpx.AsyncClient(timeout=8)
            http_propio.append(cliente)
            app.state.api = ClienteApiIoT(config.api_base_url, cliente)
        else:
            app.state.api = api
        yield
        for cliente in http_propio:
            await cliente.aclose()

    app = FastAPI(
        title="Servicio auxiliar de voz · Excavadora IoT",
        version="1.0.0",
        description="Práctica 5.3. **Solo propone** un comando del catálogo real; no ejecuta movimientos. "
                    "El movimiento lo envía el navegador a `POST /vehiculos/{id}/movimientos` (21 APIs) tras confirmar.\n\n"
                    "Autenticación: el mismo `Authorization: Bearer <token>` de la API del vehículo.",
        lifespan=ciclo,
    )
    opciones_cors = dict(allow_origins=config.cors_origins, allow_methods=["GET", "POST"],
                         allow_headers=["Authorization"], allow_credentials=False, max_age=600)
    nativo = "allow_private_network" in inspect.signature(CORSMiddleware.__init__).parameters
    if nativo:  # Starlette reciente ya sabe responder «Private Network Access»
        opciones_cors["allow_private_network"] = True
    app.add_middleware(CORSMiddleware, **opciones_cors)
    app.add_middleware(LimiteCuerpo, maximo=config.max_audio_bytes + 64 * 1024)
    if not nativo:
        app.add_middleware(AccesoRedPrivada)

    @app.exception_handler(ErrorServicioVoz)
    async def _error_voz(_: Request, error: ErrorServicioVoz):
        return JSONResponse({"detail": error.mensaje, "tipo": error.tipo}, status_code=error.status)

    @app.exception_handler(RequestValidationError)
    async def _error_solicitud(_: Request, error: RequestValidationError):
        campos = ", ".join(str(e["loc"][-1]) for e in error.errors())
        return JSONResponse({"detail": f"Solicitud inválida: {campos}", "tipo": "solicitud"}, status_code=422)

    errores = {c: {"model": ErrorServicio} for c in (401, 403, 413, 415, 422, 429, 502, 503, 504)}

    @app.post("/voice/interpret", response_model=RespuestaInterpretacion, responses=errores,
              summary="Interpretar una instrucción de voz (propuesta, no ejecuta)", tags=["Voz"])
    async def interpretar(
        request: Request,
        proveedor: str = Form(pattern="^(gemini|groq)$", description="gemini o groq"),
        id_vehiculo: int = Form(ge=1, le=1_000_000),
        audio: UploadFile | None = File(default=None, description="Audio de máximo 8 s y 2 MB (WAV recomendado)"),
        texto: str | None = Form(default=None, min_length=1, max_length=200,
                                 description="Texto de PRUEBA cuando no hay micrófono (sin audio)"),
        duracion_audio_ms: int | None = Form(default=None, ge=0, le=60_000),
        authorization: str | None = Header(default=None),
    ) -> RespuestaInterpretacion:
        token = (authorization or "").removeprefix("Bearer ").strip()
        identidad = await request.app.state.api.identidad(token)
        if not limitador.permitir(str(identidad["id_usuario"])):
            raise ErrorServicioVoz(429, "limite", f"Máximo {config.limite_por_minuto} interpretaciones por minuto")
        if (audio is None) == (texto is None):
            raise ErrorServicioVoz(422, "solicitud", "Envía audio o texto de prueba, uno solo")

        audio_validado = None
        if audio is not None:
            datos = await audio.read(config.max_audio_bytes + 1)
            await audio.close()
            audio_validado = validador_audio.validar(datos, audio.content_type, duracion_audio_ms)
            del datos  # el audio no se guarda

        catalogo = await request.app.state.api.catalogo(token, id_vehiculo)
        respuesta = await interprete.interpretar(proveedor=proveedor, catalogo=catalogo, id_vehiculo=id_vehiculo,
                                                 audio=audio_validado, texto=texto)
        # Solo metadatos en el registro: ni audio ni transcripción
        registro_log.info("usuario=%s vehiculo=%s proveedor=%s valido=%s latencia=%sms",
                          identidad["id_usuario"], id_vehiculo, proveedor, respuesta.valido, respuesta.latencia_ms)
        return respuesta

    return app


app = crear_app()
