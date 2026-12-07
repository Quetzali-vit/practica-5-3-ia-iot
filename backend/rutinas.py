"""Rutinas fijas (bailar, saludar, cuadrado…) compartidas con el navegador.

La fuente es `frontend/rutinas.json` (la misma que usa la página), así no hay dos listas que
se desincronicen. La IA solo puede proponer el NOMBRE de una rutina; los pasos están fijos en
el archivo y solo se ofrecen las rutinas cuyos comandos existen en el catálogo real del
vehículo. Aquí no se ejecuta nada: el navegador ejecuta, con confirmación y DETENER.
"""

from __future__ import annotations

import json
import logging
import re
from dataclasses import dataclass
from pathlib import Path

from schemas import ComandoCatalogo

RUTA_POR_DEFECTO = Path(__file__).resolve().parent.parent / "frontend" / "rutinas.json"
PATRON_RUTINA = re.compile(r"^RUTINA_[A-Z0-9_]{2,50}$")
PASO_MIN_MS, PASO_MAX_MS = 300, 1000
DURACION_TOTAL_MAX_MS = 15000
PASOS_MAX = 12

registro = logging.getLogger("voz-iot")


class RutinaInvalida(ValueError):
    """El archivo de rutinas tiene una rutina mal formada (se ignora esa rutina)."""


@dataclass(frozen=True)
class Paso:
    comando: str
    ms: int


@dataclass(frozen=True)
class Rutina:
    nombre: str
    titulo: str
    descripcion: str
    frases: tuple[str, ...]
    pasos: tuple[Paso, ...]

    @classmethod
    def desde_dict(cls, datos: dict) -> "Rutina":
        nombre = str(datos.get("nombre", ""))
        if not PATRON_RUTINA.fullmatch(nombre):
            raise RutinaInvalida(f"Nombre de rutina no permitido: {nombre!r}")
        pasos = []
        for crudo in datos.get("pasos", []):
            if not (isinstance(crudo, list) and len(crudo) == 2 and isinstance(crudo[0], str) and isinstance(crudo[1], int)):
                raise RutinaInvalida(f"{nombre}: paso mal formado {crudo!r}")
            if not PASO_MIN_MS <= crudo[1] <= PASO_MAX_MS:
                raise RutinaInvalida(f"{nombre}: {crudo[1]} ms fuera de {PASO_MIN_MS}-{PASO_MAX_MS}")
            pasos.append(Paso(crudo[0], crudo[1]))
        if not 1 <= len(pasos) <= PASOS_MAX:
            raise RutinaInvalida(f"{nombre}: debe tener entre 1 y {PASOS_MAX} pasos")
        rutina = cls(nombre=nombre, titulo=str(datos.get("titulo", nombre)),
                     descripcion=str(datos.get("descripcion", "")),
                     frases=tuple(str(f) for f in datos.get("frases", [])), pasos=tuple(pasos))
        if rutina.duracion_ms > DURACION_TOTAL_MAX_MS:
            raise RutinaInvalida(f"{nombre}: dura más de {DURACION_TOTAL_MAX_MS} ms")
        if any(p.comando == "DETENER" for p in rutina.pasos):
            raise RutinaInvalida(f"{nombre}: DETENER no va dentro de la rutina (se envía al final siempre)")
        return rutina

    @property
    def duracion_ms(self) -> int:
        return sum(p.ms for p in self.pasos)

    @property
    def requiere(self) -> set[str]:
        return {p.comando for p in self.pasos}


class RepertorioRutinas:
    """Lista de rutinas; `para(catalogo)` deja solo las que el vehículo puede hacer."""

    def __init__(self, rutinas: list[Rutina] | tuple[Rutina, ...] = ()):
        self._rutinas = {r.nombre: r for r in rutinas}

    @classmethod
    def cargar(cls, ruta: Path | str | None = None) -> "RepertorioRutinas":
        ruta = Path(ruta) if ruta else RUTA_POR_DEFECTO
        try:
            datos = json.loads(ruta.read_text(encoding="utf-8"))
        except (OSError, json.JSONDecodeError) as error:
            registro.warning("Sin rutinas (%s): %s", ruta, error)
            return cls()
        rutinas = []
        for crudo in datos.get("rutinas", []):
            try:
                rutinas.append(Rutina.desde_dict(crudo))
            except RutinaInvalida as error:
                registro.warning("Rutina ignorada: %s", error)
        return cls(rutinas)

    def para(self, catalogo: list[ComandoCatalogo]) -> "RepertorioRutinas":
        nombres = {c.nombre for c in catalogo if c.activo}
        return RepertorioRutinas([r for r in self._rutinas.values() if r.requiere <= nombres])

    def contiene(self, nombre: str | None) -> bool:
        return nombre in self._rutinas

    def buscar(self, nombre: str) -> Rutina | None:
        return self._rutinas.get(nombre)

    def __iter__(self):
        return iter(self._rutinas.values())

    def __len__(self) -> int:
        return len(self._rutinas)
