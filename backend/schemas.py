"""Contratos del servicio auxiliar de voz (Pydantic estricto).

La IA solo PROPONE. Lo que devuelve el modelo pasa por `PropuestaIA` (tipos estrictos,
sin campos extra) y después por `ValidadorPropuesta`, que revisa catálogo, rango de
duración y frases peligrosas sin confiar en el modelo.
"""

from __future__ import annotations

import re
import unicodedata

from pydantic import BaseModel, ConfigDict, Field, StrictBool, StrictInt, StrictStr

DURACION_MIN_MS = 500
DURACION_MAX_MS = 1000
PATRON_CODIGO = re.compile(r"^[A-Z][A-Z0-9_]{1,59}$")


class PropuestaIA(BaseModel):
    """JSON crudo que devuelve el proveedor. Si no cumple, la respuesta se descarta."""

    model_config = ConfigDict(extra="forbid", strict=True)

    valido: StrictBool
    transcripcion: StrictStr = Field(max_length=500)
    codigo: StrictStr | None
    duracion_ms: StrictInt


class RespuestaInterpretacion(BaseModel):
    """Respuesta de POST /voice/interpret. Nunca ejecuta movimientos: es una propuesta."""

    valido: bool
    transcripcion: str
    codigo: str | None = Field(description="Nombre del comando del catálogo real (p. ej. SUBIR_BRAZO) o null")
    duracion_ms: int
    motivo: str | None = Field(default=None, description="Por qué se rechazó, si valido es false")
    proveedor: str
    modelo: str
    id_vehiculo: int
    latencia_ms: int


class ErrorServicio(BaseModel):
    detail: str
    tipo: str = Field(description="sesion | permiso | audio | cuota | timeout | json_invalido | proveedor | limite")


class ComandoCatalogo(BaseModel):
    """Lo que el servicio usa del catálogo real (GET /vehiculos/{id}/comandos)."""

    model_config = ConfigDict(extra="ignore")

    codigo: int
    nombre: str
    descripcion: str | None = None
    activo: bool = True


def normalizar(texto: str) -> str:
    """Minúsculas, sin acentos y con espacios simples (para las reglas de texto)."""
    sin_acentos = unicodedata.normalize("NFD", texto.lower())
    sin_acentos = "".join(c for c in sin_acentos if unicodedata.category(c) != "Mn")
    return " ".join(re.sub(r"[^a-z0-9ñ ]", " ", sin_acentos).split())


class GuardiaTexto:
    """Reglas que no dependen del modelo: negación y varias órdenes en una frase.

    Se aplican a la transcripción aunque la IA diga que es válida.
    """

    NEGACIONES = ("no", "nunca", "jamas", "tampoco", "ni")
    # Raíces de verbos de movimiento (español de México, formas comunes)
    VERBOS = {
        "AVANZAR": ("avanz", "adelant", "sigue", "camina", "ve hacia adelante", "muevete hacia adelante", "arranca"),
        "RETROCEDER": ("retroced", "atras", "reversa", "regresa", "recula"),
        "GIRAR_IZQUIERDA": ("izquierda",),
        "GIRAR_DERECHA": ("derecha",),
        "SUBIR_BRAZO": ("sube", "subir", "levanta", "eleva", "alza"),
        "BAJAR_BRAZO": ("baja", "bajar", "desciende", "descender"),
        # "para" no se usa: también es preposición ("sube el brazo para arriba")
        "DETENER": ("deten", "parate", "alto", "frena", "stop", "quieto"),
        "SONIDO": ("sonido", "bocina", "claxon", "pita", "suena"),
        "LUZ": ("luz", "luces", "foco"),
        "ENCENDER_APAGAR": ("enciende", "prende", "apaga"),
    }
    CONECTORES = (" y luego ", " y despues ", " despues ", " luego ", " entonces ", " mientras ", " y tambien ")

    def negada(self, texto: str) -> bool:
        palabras = normalizar(texto).split()
        return any(p in self.NEGACIONES for p in palabras)

    def multiple(self, texto: str) -> bool:
        norma = f" {normalizar(texto)} "
        if any(c in norma for c in self.CONECTORES):
            return True
        # Dos verbos de familias distintas en la misma frase ("sube el brazo y avanza")
        familias = set()
        for nombre, raices in self.VERBOS.items():
            if any(self._contiene(norma, r) for r in raices):
                familias.add(self._familia(nombre))
        return len(familias) >= 2 and " y " in norma

    @staticmethod
    def _contiene(norma: str, raiz: str) -> bool:
        return re.search(rf"\b{re.escape(raiz)}", norma) is not None

    @staticmethod
    def _familia(nombre: str) -> str:
        # Girar a la izquierda/derecha y la cabina comparten las palabras "izquierda"/"derecha"
        if nombre in ("GIRAR_IZQUIERDA", "GIRAR_DERECHA"):
            return "lado"
        return nombre


class ValidadorPropuesta:
    """Valida la propuesta contra el catálogo real y el contrato, sin confiar en la IA."""

    def __init__(self, catalogo: list[ComandoCatalogo], guardia: GuardiaTexto | None = None):
        self._nombres = {c.nombre for c in catalogo if c.activo}
        self._guardia = guardia or GuardiaTexto()

    def validar(self, propuesta: PropuestaIA) -> tuple[bool, str | None, str | None, int]:
        """Devuelve (valido, codigo, motivo, duracion_ms)."""
        texto = propuesta.transcripcion.strip()
        duracion = propuesta.duracion_ms

        if not propuesta.valido:
            return False, None, "La IA no reconoció una orden válida del catálogo", self._acotar(duracion)
        if not texto:
            return False, None, "Sin transcripción (silencio o audio incompleto)", self._acotar(duracion)
        if propuesta.codigo is None:
            return False, None, "La IA marcó válido pero no propuso código", self._acotar(duracion)
        if not PATRON_CODIGO.fullmatch(propuesta.codigo):
            return False, None, "Código con formato no permitido", self._acotar(duracion)
        if propuesta.codigo not in self._nombres:
            return False, None, f"El código {propuesta.codigo} no está en el catálogo del vehículo", self._acotar(duracion)
        if not DURACION_MIN_MS <= duracion <= DURACION_MAX_MS:
            return False, None, f"Duración fuera de rango ({DURACION_MIN_MS}–{DURACION_MAX_MS} ms)", self._acotar(duracion)
        if self._guardia.negada(texto):
            return False, None, "La frase tiene una negación: no se propone movimiento", duracion
        if self._guardia.multiple(texto):
            return False, None, "La frase tiene varias órdenes: di una sola", duracion
        return True, propuesta.codigo, None, duracion

    @staticmethod
    def _acotar(duracion: int) -> int:
        return min(max(duracion, DURACION_MIN_MS), DURACION_MAX_MS)
