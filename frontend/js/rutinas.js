// Rutinas fijas: bailar, saludar, hacer un cuadrado… (sin DOM ni red, salvo cargar el JSON).
//
// La fuente es ../rutinas.json, el MISMO archivo que usa el servicio auxiliar (backend/rutinas.py).
// La IA solo puede proponer el NOMBRE de una rutina; los pasos están fijos aquí y solo se
// ofrecen las rutinas cuyos comandos existen en el catálogo real del vehículo. Quien ejecuta
// es el CommandController: con confirmación, un paso a la vez y DETENER al final o al cortar.

import { normalizar } from "./command-controller.js";

export class Rutina {
  static PATRON = /^RUTINA_[A-Z0-9_]{2,50}$/;
  static PASO_MIN_MS = 300;
  static PASO_MAX_MS = 1000;
  static PASOS_MAX = 12;
  static DURACION_MAX_MS = 15000;

  /** @param {{nombre: string, titulo: string, descripcion?: string, frases?: string[], pasos: [string, number][]}} datos */
  constructor({ nombre, titulo, descripcion = "", frases = [], pasos }) {
    if (!Rutina.PATRON.test(String(nombre))) throw new Error(`Nombre de rutina no permitido: ${nombre}`);
    if (!Array.isArray(pasos) || pasos.length < 1 || pasos.length > Rutina.PASOS_MAX) throw new Error(`${nombre}: número de pasos inválido`);
    this.pasos = Object.freeze(pasos.map((p) => {
      const [comando, ms] = Array.isArray(p) ? p : [];
      if (typeof comando !== "string" || !Number.isInteger(ms) || ms < Rutina.PASO_MIN_MS || ms > Rutina.PASO_MAX_MS) {
        throw new Error(`${nombre}: paso mal formado ${JSON.stringify(p)}`);
      }
      if (comando === "DETENER") throw new Error(`${nombre}: DETENER no va dentro de la rutina`);
      return Object.freeze({ comando, ms });
    }));
    this.nombre = nombre;
    this.titulo = String(titulo ?? nombre);
    this.descripcion = String(descripcion);
    this.frases = Object.freeze(frases.map(String));
    if (this.duracionMs > Rutina.DURACION_MAX_MS) throw new Error(`${nombre}: dura más de ${Rutina.DURACION_MAX_MS} ms`);
    Object.freeze(this);
  }

  get duracionMs() {
    return this.pasos.reduce((total, p) => total + p.ms, 0);
  }

  get requiere() {
    return new Set(this.pasos.map((p) => p.comando));
  }

  /** ¿La frase (ya sin la palabra clave) pide esta rutina? Coincidencia exacta de una frase de ejemplo. */
  coincide(orden) {
    const o = normalizar(orden);
    return this.frases.some((f) => {
      const frase = normalizar(f);
      return o === frase || o.startsWith(`${frase} `) || o.endsWith(` ${frase}`);
    });
  }
}

export class RepertorioRutinas {
  #rutinas;

  /** @param {Rutina[]} rutinas */
  constructor(rutinas = []) {
    this.#rutinas = new Map(rutinas.map((r) => [r.nombre, r]));
  }

  /** Lee ../rutinas.json. Una rutina mal formada se omite (y se informa), no rompe la app. */
  static async cargar({ url = new URL("../rutinas.json", import.meta.url), fetcher = fetch, alAviso = () => {} } = {}) {
    try {
      const respuesta = await fetcher(String(url), { cache: "no-store" });
      if (!respuesta.ok) throw new Error(`HTTP ${respuesta.status}`);
      return RepertorioRutinas.desdeDatos(await respuesta.json(), alAviso);
    } catch (error) {
      alAviso(`No se pudieron cargar las rutinas: ${error.message}`);
      return new RepertorioRutinas();
    }
  }

  static desdeDatos(datos, alAviso = () => {}) {
    const rutinas = [];
    for (const crudo of datos?.rutinas ?? []) {
      try {
        rutinas.push(new Rutina(crudo));
      } catch (error) {
        alAviso(`Rutina ignorada: ${error.message}`);
      }
    }
    return new RepertorioRutinas(rutinas);
  }

  /** Solo las rutinas cuyos comandos existen (activos) en el catálogo real del vehículo. */
  para(catalogo) {
    const nombres = new Set(catalogo.filter((c) => c.activo !== false).map((c) => c.nombre));
    return new RepertorioRutinas([...this.#rutinas.values()].filter((r) => [...r.requiere].every((c) => nombres.has(c))));
  }

  buscar(nombre) {
    return this.#rutinas.get(nombre) ?? null;
  }

  contiene(nombre) {
    return this.#rutinas.has(nombre);
  }

  /** Rutina pedida por la frase (para el intérprete local, sin IA). */
  porFrase(orden) {
    return [...this.#rutinas.values()].find((r) => r.coincide(orden)) ?? null;
  }

  get lista() {
    return [...this.#rutinas.values()];
  }

  get tamano() {
    return this.#rutinas.size;
  }
}
