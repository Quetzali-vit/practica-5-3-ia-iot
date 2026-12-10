"""Servicios del backend auxiliar: audio, sesión, catálogo, límite de peticiones e intérprete.

Cada clase tiene una sola responsabilidad (SRP) y recibe sus dependencias por el
constructor (DIP), así las pruebas las sustituyen por dobles sin red.
"""

from __future__ import annotations

import asyncio
import hashlib
import io
import json
import logging
import math
import re
import time
import wave
from array import array
from collections import deque

import httpx
from pydantic import ValidationError

from providers import Audio, ConstructorInstruccion, ErrorProveedor, RegistroProveedores, TiempoAgotado
from rutinas import RepertorioRutinas
from schemas import (CODIGO_SECUENCIA, COMANDOS_GIRO, COMANDOS_SIN_VOZ, GRADOS_MAX, GRADOS_MIN, DURACION_MAX_MS, DURACION_MIN_MS, PASO_MAX_MS, PASO_MIN_MS,
                     SECUENCIA_MS_MAX, ComandoCatalogo, PalabraClave, normalizar, PropuestaIA, RespuestaInterpretacion,
                     ValidadorPropuesta)

registro_log = logging.getLogger("voz-iot")
# Comandos sin pulso: su duración no significa nada (se acota en vez de rechazar)
COMANDOS_SIN_PULSO = frozenset({"DETENER", "ENCENDER_APAGAR", "SONIDO", "LUZ"})


class ErrorServicioVoz(Exception):
    """Error que se devuelve al navegador como {detail, tipo} con su código HTTP."""

    def __init__(self, status: int, tipo: str, mensaje: str):
        super().__init__(mensaje)
        self.status = status
        self.tipo = tipo
        self.mensaje = mensaje


# ============================================================================ audio
class ValidadorAudio:
    """Tamaño, MIME y duración. En WAV mide la duración real y detecta silencio."""

    MIMES = {"audio/wav", "audio/x-wav", "audio/wave", "audio/webm", "audio/ogg", "audio/mp4", "audio/mpeg",
             "audio/aac", "audio/flac"}
    EXTENSIONES = {"audio/wav": "wav", "audio/x-wav": "wav", "audio/wave": "wav", "audio/webm": "webm",
                   "audio/ogg": "ogg", "audio/mp4": "m4a", "audio/mpeg": "mp3", "audio/aac": "aac", "audio/flac": "flac"}

    def __init__(self, max_bytes: int, max_ms: int, pico_silencio: int = 600):
        self.max_bytes = max_bytes
        self.max_ms = max_ms
        self.pico_silencio = pico_silencio  # de 32768 (16 bits): por debajo se considera silencio

    def validar(self, datos: bytes, mime_declarado: str | None, duracion_cliente_ms: int | None) -> Audio:
        mime = (mime_declarado or "").split(";")[0].strip().lower()
        if not datos:
            raise ErrorServicioVoz(400, "audio", "El audio llegó vacío")
        if len(datos) > self.max_bytes:
            raise ErrorServicioVoz(413, "audio", f"El audio supera {self.max_bytes // (1024 * 1024)} MB")
        if mime not in self.MIMES:
            raise ErrorServicioVoz(415, "audio", f"Formato de audio no permitido ({mime or 'sin tipo'})")

        if self.EXTENSIONES[mime] == "wav":
            duracion, pico = self._medir_wav(datos)
            if pico < self.pico_silencio:
                raise ErrorServicioVoz(422, "silencio", "Solo se oyó silencio: no se envía a la IA")
            mime = "audio/wav"
        else:
            # Sin decodificador en el servidor: se confía en la duración que midió el navegador, acotada
            if duracion_cliente_ms is None:
                raise ErrorServicioVoz(400, "audio", "Falta la duración del audio")
            duracion = duracion_cliente_ms
        if duracion > self.max_ms + 500:  # margen por el redondeo del grabador
            raise ErrorServicioVoz(413, "audio", f"El audio dura más de {self.max_ms // 1000} s")
        if duracion < 250:
            raise ErrorServicioVoz(422, "silencio", "Audio incompleto (muy corto)")
        return Audio(datos=datos, mime=mime, nombre=f"voz.{self.EXTENSIONES[mime]}", duracion_ms=int(duracion))

    @staticmethod
    def _medir_wav(datos: bytes) -> tuple[int, int]:
        try:
            with wave.open(io.BytesIO(datos)) as wav:
                canales, ancho, frecuencia, cuadros = wav.getnchannels(), wav.getsampwidth(), wav.getframerate(), wav.getnframes()
                if ancho != 2 or frecuencia <= 0:
                    raise ErrorServicioVoz(415, "audio", "WAV no soportado (se espera PCM de 16 bits)")
                muestras = array("h", wav.readframes(cuadros))
        except (wave.Error, EOFError) as error:
            raise ErrorServicioVoz(415, "audio", "El WAV está dañado") from error
        duracion = int(cuadros * 1000 / frecuencia)
        pico = max((abs(m) for m in muestras), default=0) if canales else 0
        return duracion, pico


# ============================================================================ sesión y catálogo
class ClienteApiIoT:
    """Consulta las 21 APIs existentes (solo GET). No crea ni modifica contratos."""

    def __init__(self, base_url: str, http: httpx.AsyncClient, ttl_s: float = 60):
        self._base = base_url.rstrip("/")
        self._http = http
        self._ttl = ttl_s
        self._cache_sesiones: dict[str, tuple[float, dict]] = {}

    async def _get(self, ruta: str, token: str):
        try:
            respuesta = await self._http.get(f"{self._base}{ruta}", headers={"Authorization": f"Bearer {token}"})
        except httpx.HTTPError as error:
            raise ErrorServicioVoz(503, "api", "No se pudo consultar la API del vehículo") from error
        if respuesta.status_code == 401:
            raise ErrorServicioVoz(401, "sesion", "Sesión vencida o inválida: vuelve a iniciar sesión")
        if respuesta.status_code in (403, 404):
            raise ErrorServicioVoz(respuesta.status_code, "permiso", "No tienes acceso a ese vehículo")
        if respuesta.status_code >= 400:
            raise ErrorServicioVoz(503, "api", f"La API del vehículo respondió {respuesta.status_code}")
        try:
            return respuesta.json()
        except ValueError as error:
            raise ErrorServicioVoz(503, "api", "La API del vehículo no respondió JSON") from error

    async def identidad(self, token: str) -> dict:
        """GET /auth/yo con caché corta (la llave es un hash: el token no se guarda)."""
        if not token:
            raise ErrorServicioVoz(401, "sesion", "Inicia sesión para usar la voz")
        llave = hashlib.sha256(token.encode()).hexdigest()
        ahora = time.monotonic()
        guardado = self._cache_sesiones.get(llave)
        if guardado and ahora - guardado[0] < self._ttl:
            return guardado[1]
        datos = await self._get("/auth/yo", token)
        if not isinstance(datos, dict) or "id_usuario" not in datos:
            raise ErrorServicioVoz(401, "sesion", "No se pudo identificar la sesión")
        self._cache_sesiones[llave] = (ahora, datos)
        if len(self._cache_sesiones) > 500:  # evita crecer sin límite
            self._cache_sesiones.pop(next(iter(self._cache_sesiones)))
        return datos

    async def catalogo(self, token: str, id_vehiculo: int) -> list[ComandoCatalogo]:
        """GET /vehiculos/{id}/comandos: también comprueba que la persona tenga acceso a ese vehículo."""
        datos = await self._get(f"/vehiculos/{id_vehiculo}/comandos", token)
        if not isinstance(datos, list):
            raise ErrorServicioVoz(503, "api", "El catálogo no es una lista")
        comandos = []
        for fila in datos:
            try:
                comandos.append(ComandoCatalogo.model_validate(fila))
            except ValidationError:
                continue
        if not comandos:
            raise ErrorServicioVoz(503, "api", "El vehículo no tiene catálogo de comandos")
        return comandos


class LimitadorPeticiones:
    """Ventana deslizante por persona: protege la cuota gratuita de la IA."""

    def __init__(self, maximo: int, ventana_s: float = 60):
        self._maximo = maximo
        self._ventana = ventana_s
        self._registro: dict[str, deque[float]] = {}

    def permitir(self, clave: str, ahora: float | None = None) -> bool:
        ahora = time.monotonic() if ahora is None else ahora
        cola = self._registro.setdefault(clave, deque())
        while cola and ahora - cola[0] >= self._ventana:
            cola.popleft()
        if len(cola) >= self._maximo:
            return False
        cola.append(ahora)
        return True


# ============================================================================ intérprete
class InterpreteVoz:
    """Orquesta: proveedor → JSON estricto → validación con el catálogo real → respuesta."""

    def __init__(self, registro: RegistroProveedores, constructor: ConstructorInstruccion, timeout_s: float,
                 palabra_clave: PalabraClave | None = None, rutinas: RepertorioRutinas | None = None):
        self._registro = registro
        self._constructor = constructor
        self._timeout = timeout_s
        self._clave = palabra_clave
        self._rutinas = rutinas

    async def interpretar(self, *, proveedor: str, catalogo: list[ComandoCatalogo], id_vehiculo: int,
                          audio: Audio | None = None, texto: str | None = None) -> RespuestaInterpretacion:
        adaptador = self._registro.obtener(proveedor)
        # La luz no funciona en el carrito: no se ofrece por voz (ni sola ni dentro de rutinas)
        catalogo = [c for c in catalogo if c.nombre not in COMANDOS_SIN_VOZ]
        # Solo las rutinas cuyos comandos existen en el catálogo REAL de este vehículo
        rutinas = self._rutinas.para(catalogo) if self._rutinas is not None else None
        instruccion = self._constructor.construir(catalogo, rutinas)
        inicio = time.perf_counter()
        try:
            if audio is not None:
                llamada = asyncio.to_thread(adaptador.interpretar_audio, audio, instruccion)
            else:
                llamada = asyncio.to_thread(adaptador.interpretar_texto, texto or "", instruccion)
            resultado = await asyncio.wait_for(llamada, timeout=self._timeout)
        except asyncio.TimeoutError as error:
            raise ErrorServicioVoz(504, "timeout", f"La IA no respondió en {self._timeout:.0f} s") from error
        except TiempoAgotado as error:
            raise ErrorServicioVoz(504, "timeout", error.mensaje) from error
        except ErrorProveedor as error:
            raise ErrorServicioVoz(error.status, error.tipo, error.mensaje) from error
        latencia = int((time.perf_counter() - inicio) * 1000)

        propuesta = self.leer_json(resultado.texto_json)
        if resultado.transcripcion_stt is not None:
            # Con Groq la transcripción verdadera es la de Whisper, no la que repite el chat
            propuesta = propuesta.model_copy(update={"transcripcion": resultado.transcripcion_stt[:500]})
        nombres = {c.nombre for c in catalogo if c.activo}
        orden = self._clave.separar(propuesta.transcripcion)[0] if self._clave else propuesta.transcripcion
        propuesta = self.partir_pasos(self.alargar(self.girar_en_grados(propuesta, orden or ""), nombres))

        validador = ValidadorPropuesta(catalogo, palabra_clave=self._clave, rutinas=rutinas)
        valido, codigo, motivo, duracion = validador.validar(propuesta)
        secuencia = valido and codigo == CODIGO_SECUENCIA
        return RespuestaInterpretacion(valido=valido, transcripcion=propuesta.transcripcion, codigo=codigo,
                                       duracion_ms=duracion, motivo=motivo, orden=validador.orden_de(propuesta.transcripcion),
                                       titulo=((propuesta.titulo or "").strip()[:60] or "Secuencia de la IA") if secuencia else None,
                                       pasos=validador.pasos_de(propuesta) if secuencia else None,
                                       proveedor=adaptador.nombre,
                                       modelo=adaptador.modelo, id_vehiculo=id_vehiculo, latencia_ms=latencia)

    @staticmethod
    def alargar(propuesta: PropuestaIA, nombres: set[str]) -> PropuestaIA:
        """Un comando con más tiempo del de un pulso («avanza 3 segundos») se vuelve una SECUENCIA del mismo
        comando partida en pasos de ≤ 3.5 s, en vez de rechazarse. En el sonido o el encendido el tiempo no
        importa: se acota."""
        codigo, duracion = propuesta.codigo, propuesta.duracion_ms
        if not propuesta.valido or not codigo or codigo == CODIGO_SECUENCIA or DURACION_MIN_MS <= duracion <= DURACION_MAX_MS:
            return propuesta
        # Rutinas fijas (sus pasos ya traen su tiempo) y comandos sin pulso: el tiempo de la IA no importa
        if codigo not in nombres or codigo in COMANDOS_SIN_PULSO:
            return propuesta.model_copy(update={"duracion_ms": min(max(duracion, DURACION_MIN_MS), DURACION_MAX_MS)})
        if not DURACION_MAX_MS < duracion <= SECUENCIA_MS_MAX:
            return propuesta  # fuera de todo rango: el validador la rechaza
        partes = math.ceil(duracion / PASO_MAX_MS)
        ms = max(PASO_MIN_MS, round(duracion / partes))
        titulo = f"{codigo.replace('_', ' ').capitalize()} {duracion / 1000:g} s"
        return propuesta.model_copy(update={"codigo": CODIGO_SECUENCIA, "titulo": titulo, "duracion_ms": 700,
                                            "pasos": [{"comando": codigo, "ms": ms}] * partes})

    @staticmethod
    def partir_pasos(propuesta: PropuestaIA) -> PropuestaIA:
        """Arregla lo que la IA a veces manda de más en una SECUENCIA, en vez de rechazar toda la orden:
        · un paso más largo de lo que aguanta el carrito («avanza 6 s» → un paso de 6000 ms) se parte en
          pasos iguales seguidos del mismo comando, de máximo 3.5 s cada uno;
        · un DETENER dentro de los pasos se quita (el DETENER se manda siempre solo al final);
        · un paso de 0 ms se quita y uno de menos de 300 ms se sube a 300 ms."""
        if propuesta.codigo != CODIGO_SECUENCIA or not isinstance(propuesta.pasos, list):
            return propuesta
        pasos, cambio = [], False
        for paso in propuesta.pasos:
            comando = paso.get("comando") if isinstance(paso, dict) else (paso[0] if isinstance(paso, list) and paso else None)
            if comando == "DETENER":
                cambio = True
                continue
            ms = paso.get("ms") if isinstance(paso, dict) else None
            numero = isinstance(ms, (int, float)) and not isinstance(ms, bool)
            if numero and ms <= 0 and paso.get("grados") is None:   # un paso de 0 s no hace nada: se quita
                cambio = True
                continue
            if numero and ms < PASO_MIN_MS:                          # muy corto para que el carrito lo note
                pasos.append({**paso, "ms": PASO_MIN_MS})
                cambio = True
            elif numero and PASO_MAX_MS < ms <= SECUENCIA_MS_MAX:
                partes = math.ceil(ms / PASO_MAX_MS)
                pasos += [{**paso, "ms": round(ms / partes)} for _ in range(partes)]
                cambio = True
            else:
                pasos.append(paso)
        return propuesta.model_copy(update={"pasos": pasos}) if cambio else propuesta

    NUMEROS = {"treinta": 30, "cuarenta y cinco": 45, "sesenta": 60, "noventa": 90, "ciento veinte": 120,
               "ciento treinta y cinco": 135, "ciento ochenta": 180, "doscientos setenta": 270, "trescientos sesenta": 360}
    VUELTAS = {"media vuelta": 180, "vuelta completa": 360, "una vuelta": 360, "un cuarto de vuelta": 90}

    @classmethod
    def girar_en_grados(cls, propuesta: PropuestaIA, orden: str) -> PropuestaIA:
        """«Gira 90 grados a la derecha» con un solo GIRAR_*: se vuelve SECUENCIA en grados para que la
        página lo convierta con su calibración (si no, sería un pulso corto que no llega a 90°)."""
        if not propuesta.valido or propuesta.codigo not in COMANDOS_GIRO:
            return propuesta
        norma = normalizar(orden)
        grados = None
        if (hallado := re.search(r"\b(\d{1,3})\s*(grados|°)", orden.lower()) or re.search(r"\b(\d{1,3}) grados", norma)):
            grados = int(hallado.group(1))
        else:
            for palabras, valor in {**cls.NUMEROS, **cls.VUELTAS}.items():
                if re.search(rf"\b{palabras}( grados)?\b", norma) and (palabras in cls.VUELTAS or "grados" in norma):
                    grados = valor
                    break
        if grados is None or not GRADOS_MIN <= grados <= GRADOS_MAX:
            return propuesta
        lado = "derecha" if propuesta.codigo.endswith("DERECHA") else "izquierda"
        return propuesta.model_copy(update={"codigo": CODIGO_SECUENCIA, "duracion_ms": 700,
                                            "titulo": f"Girar {grados}° a la {lado}",
                                            "pasos": [{"comando": propuesta.codigo, "grados": grados}]})

    # Lo que el modelo a veces manda distinto y no cambia el sentido: se ajusta en vez de fallar
    CAMPOS = ("valido", "transcripcion", "codigo", "duracion_ms", "titulo", "pasos", "motivo")

    @classmethod
    def ajustar(cls, datos: dict) -> dict:
        sobrantes = sorted(set(datos) - set(cls.CAMPOS))
        if sobrantes:
            registro_log.info("La IA mandó campos de más (se ignoran): %s", ", ".join(sobrantes)[:200])
        datos = {k: v for k, v in datos.items() if k in cls.CAMPOS}
        duracion = datos.get("duracion_ms")
        if duracion is None:
            datos["duracion_ms"] = 700
        elif isinstance(duracion, float) and math.isfinite(duracion):
            datos["duracion_ms"] = round(duracion)
        for campo in ("titulo", "motivo"):
            if campo in datos and not isinstance(datos[campo], str):
                datos[campo] = None
        if "pasos" in datos and not isinstance(datos["pasos"], list):
            datos["pasos"] = None
        if datos.get("codigo") is not None and not isinstance(datos["codigo"], str):
            datos["codigo"] = None
        return datos

    @staticmethod
    def leer_json(texto: str) -> PropuestaIA:
        """JSON del modelo → PropuestaIA estricta. Cualquier desviación es un error, no una orden."""
        limpio = texto.strip()
        if limpio.startswith("```"):  # algunos modelos envuelven el JSON en un bloque de código
            limpio = limpio.strip("`")
            limpio = limpio[4:] if limpio.lower().startswith("json") else limpio
        try:
            datos = json.loads(limpio)
        except (json.JSONDecodeError, TypeError) as error:
            raise ErrorServicioVoz(502, "json_invalido", "La IA respondió algo que no es JSON") from error
        if not isinstance(datos, dict):
            raise ErrorServicioVoz(502, "json_invalido", "La IA no respondió un objeto JSON")
        try:
            return PropuestaIA.model_validate(InterpreteVoz.ajustar(datos))
        except ValidationError as error:
            registro_log.warning("JSON de la IA fuera de contrato: %s", limpio[:300])
            raise ErrorServicioVoz(502, "json_invalido", "El JSON de la IA no cumple el contrato") from error
