"""Rutinas fijas (bailar, saludar, cuadrado…) compartidas con el navegador.

La fuente es `frontend/rutinas.json` (la misma que usa la página), así no hay dos listas que
se desincronicen. La IA propone el NOMBRE de una rutina (sus pasos están fijos en el archivo)
o arma una SECUENCIA nueva con el mismo formato de pasos (schemas.Paso). Solo se ofrecen las
rutinas cuyos comandos existen en el catálogo real del vehículo. Aquí no se ejecuta nada: el
navegador ejecuta, con confirmación y DETENER.
"""

from __future__ import annotations

import json
import logging
import re
from dataclasses import dataclass
from pathlib import Path

from schemas import ComandoCatalogo, Paso, PasoInvalido, leer_pasos

RUTA_POR_DEFECTO = Path(__file__).resolve().parent.parent / "frontend" / "rutinas.json"
PATRON_RUTINA = re.compile(r"^RUTINA_[A-Z0-9_]{2,50}$")

registro = logging.getLogger("voz-iot")


class RutinaInvalida(ValueError):
    """El archivo de rutinas tiene una rutina mal formada (se ignora esa rutina)."""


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
        try:
            pasos = leer_pasos(datos.get("pasos"))
        except PasoInvalido as error:
            raise RutinaInvalida(f"{nombre}: {error}") from error
        return cls(nombre=nombre, titulo=str(datos.get("titulo", nombre)),
                   descripcion=str(datos.get("descripcion", "")),
                   frases=tuple(str(f) for f in datos.get("frases", [])), pasos=pasos)

    @property
    def duracion_ms(self) -> int:
        """Solo los pasos en ms (los giros en grados dependen de la calibración del navegador)."""
        return sum(p.ms or 0 for p in self.pasos)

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
