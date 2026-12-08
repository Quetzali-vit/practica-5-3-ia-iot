// Rutinas fijas: bailar, saludar, hacer un cuadrado… (sin DOM ni red, salvo cargar el JSON).
//
// La fuente es ../rutinas.json, el MISMO archivo que usa el servicio auxiliar (backend/rutinas.py).
// La IA propone el NOMBRE de una rutina (pasos fijos aquí) o arma una SECUENCIA nueva con el
// mismo formato de pasos; en ambos casos solo valen comandos del catálogo real del vehículo. Quien ejecuta
// es el CommandController: con confirmación, un paso a la vez y DETENER al final o al cortar.

import { CONFIG, nombreLegible } from "./config.js";
import { normalizar } from "./command-controller.js";

/**
 * Cuánto tarda el carrito en girar 90° (ms). Depende del carrito real y de la batería, por eso
 * se ajusta en la página (Ajustes) y los giros se escriben en GRADOS: el cuadrado siempre pide
 * 90° y aquí se convierte a tiempo.
 */
export const Calibracion = {
  msPor90: CONFIG.GIRO_90_MS_POR_DEFECTO,
  fijar(ms) {
    const n = Math.round(Number(ms));
    if (!Number.isFinite(n) || n < CONFIG.GIRO_90_MS_MIN || n > CONFIG.GIRO_90_MS_MAX) return false;
    this.msPor90 = n;
    return true;
  },
};

/** Un paso: ["AVANZAR", 1500], ["GIRAR_DERECHA", {grados: 90}] o {comando, ms|grados}. Misma regla que schemas.Paso. */
export class Paso {
  static PATRON = /^[A-Z][A-Z0-9_]{1,59}$/;

  static leer(crudo) {
    let comando, ms = null, grados = null;
    if (Array.isArray(crudo) && crudo.length === 2) {
      [comando] = crudo;
      if (crudo[1] && typeof crudo[1] === "object") grados = crudo[1].grados ?? null;
      else ms = crudo[1];
    } else if (crudo && typeof crudo === "object" && Object.keys(crudo).every((k) => ["comando", "ms", "grados"].includes(k))) {
      ({ comando, ms = null, grados = null } = crudo);
    } else {
      throw new Error("paso mal formado");
    }
    if (typeof comando !== "string" || !Paso.PATRON.test(comando)) throw new Error("paso sin comando válido");
    if (comando === CONFIG.COMANDO_DETENER) throw new Error("DETENER no va dentro de la rutina");
    if ((ms === null) === (grados === null)) throw new Error(`${comando}: lleva ms o grados (uno de los dos)`);
    const numero = (v, campo) => {
      if (typeof v !== "number" || !Number.isFinite(v)) throw new Error(`${comando}: «${campo}» no es un número`);
      return Math.round(v);
    };
    if (grados !== null) {
      if (!CONFIG.COMANDOS_GIRO.includes(comando)) throw new Error(`${comando}: solo los giros llevan grados`);
      grados = numero(grados, "grados");
      if (grados < CONFIG.GRADOS_MIN || grados > CONFIG.GRADOS_MAX) throw new Error(`${comando}: ${grados}° fuera de rango`);
      return Object.freeze({ comando, ms: null, grados });
    }
    ms = numero(ms, "ms");
    if (ms < CONFIG.PASO_MIN_MS || ms > CONFIG.PASO_MAX_MS) throw new Error(`${comando}: ${ms} ms fuera de ${CONFIG.PASO_MIN_MS}-${CONFIG.PASO_MAX_MS}`);
    return Object.freeze({ comando, ms, grados: null });
  }

  static texto(p) {
    return p.grados !== null ? `${nombreLegible(p.comando)} ${p.grados}°` : `${nombreLegible(p.comando)} ${(p.ms / 1000).toFixed(1)} s`;
  }
}

export class Rutina {
  static PATRON = /^RUTINA_[A-Z0-9_]{2,50}$/;
  static NOMBRE_IA = "RUTINA_IA";

  /** @param {{nombre: string, titulo: string, descripcion?: string, frases?: string[], pasos: any[]}} datos */
  constructor({ nombre, titulo, descripcion = "", frases = [], pasos }) {
    if (!Rutina.PATRON.test(String(nombre))) throw new Error(`Nombre de rutina no permitido: ${nombre}`);
    if (!Array.isArray(pasos) || pasos.length < 1 || pasos.length > CONFIG.PASOS_MAX) throw new Error(`${nombre}: debe tener entre 1 y ${CONFIG.PASOS_MAX} pasos`);
    try {
      this.base = Object.freeze(pasos.map((p) => Paso.leer(p)));
    } catch (error) {
      throw new Error(`${nombre}: ${error.message}`);
    }
    this.nombre = nombre;
    this.titulo = String(titulo ?? nombre);
    this.descripcion = String(descripcion);
    this.frases = Object.freeze(frases.map(String));
    if (this.duracionMs > CONFIG.SECUENCIA_MAX_MS) throw new Error(`${nombre}: dura más de ${CONFIG.SECUENCIA_MAX_MS / 1000} s`);
    Object.freeze(this);
  }

  /** Lo que armó la IA para una petición que no es un comando ni una rutina fija. */
  static desdeIA({ titulo, pasos }) {
    return new Rutina({ nombre: Rutina.NOMBRE_IA, titulo: String(titulo || "Secuencia de la IA").slice(0, 60), pasos });
  }

  get improvisada() {
    return this.nombre === Rutina.NOMBRE_IA;
  }

  /**
   * Pasos listos para enviar: los grados se convierten a ms con la calibración actual y un
   * paso más largo que PASO_MAX_MS se parte en pasos iguales seguidos (el carrito se para
   * solo a los 4 s de un mismo movimiento).
   */
  get pasos() {
    return this.base.flatMap((p) => {
      const total = p.grados !== null ? Math.round((p.grados / 90) * Calibracion.msPor90) : p.ms;
      const partes = Math.max(1, Math.ceil(total / CONFIG.PASO_MAX_MS));
      const ms = Math.max(CONFIG.PASO_MIN_MS, Math.round(total / partes));
      return Array.from({ length: partes }, () => Object.freeze({ comando: p.comando, ms }));
    });
  }

  get duracionMs() {
    return this.pasos.reduce((total, p) => total + p.ms, 0);
  }

  get requiere() {
    return new Set(this.base.map((p) => p.comando));
  }

  /** "Avanzar 1.5 s → Girar derecha 90° → …" */
  describir() {
    return this.base.map(Paso.texto).join(" → ");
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

  /**
   * Secuencia armada por la IA, revisada con las mismas reglas que una rutina fija y solo con
   * comandos de este catálogo. Lanza Error con el motivo si no sirve.
   */
  improvisada(datos, catalogo) {
    const rutina = Rutina.desdeIA(datos ?? {});
    const nombres = new Set(catalogo.filter((c) => c.activo !== false).map((c) => c.nombre));
    const ajenos = [...rutina.requiere].filter((c) => !nombres.has(c));
    if (ajenos.length) throw new Error(`usa ${ajenos.join(", ")}, que no está en el catálogo del vehículo`);
    return rutina;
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
