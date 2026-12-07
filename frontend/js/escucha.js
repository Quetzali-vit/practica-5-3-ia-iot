// Escucha continua (manos libres) con palabra de activación.
//
// La persona puede platicar normal: el navegador transcribe todo el tiempo (Web Speech API)
// y SOLO las frases que contienen la palabra clave («carrito») salen de esta clase. Lo demás
// se descarta aquí mismo y nunca llega a la IA ni a la API.
//
// SRP: esta clase solo escucha y filtra. Qué hacer con la orden lo decide
// InterpreteDeEscucha (abajo) y la App la ejecuta con el mismo flujo de siempre
// (propuesta → confirmación → una sola orden).

import { FrasesDetener, PalabraClave, normalizar } from "./command-controller.js";

export class EscuchaContinua {
  static ERRORES_FATALES = new Set(["not-allowed", "service-not-allowed", "audio-capture", "language-not-supported"]);
  static REINTENTOS_RED_MAX = 5;

  #fabrica;
  #idioma;
  #clave;
  #onFrase;
  #onIgnorada;
  #onEstado;
  #programar;
  #reconocedor = null;
  #activa = false;
  #erroresRed = 0;
  #reinicio = null;

  /** ¿El navegador puede escuchar de forma continua? (Chrome, Edge y Safari sí; Firefox no). */
  static disponible() {
    return Boolean(globalThis.SpeechRecognition || globalThis.webkitSpeechRecognition);
  }

  /**
   * @param {{onFrase: (texto: string) => void, onIgnorada?: (texto: string) => void,
   *          onEstado?: (estado: "escuchando"|"apagada"|"error", detalle?: string) => void,
   *          fabrica?: () => object, idioma?: string, clave?: PalabraClave, programar?: Function}} deps
   */
  constructor({ onFrase, onIgnorada = () => {}, onEstado = () => {}, fabrica, idioma = "es-MX",
    clave = new PalabraClave(), programar = (fn, ms) => setTimeout(fn, ms) }) {
    this.#onFrase = onFrase;
    this.#onIgnorada = onIgnorada;
    this.#onEstado = onEstado;
    this.#idioma = idioma;
    this.#clave = clave;
    this.#programar = programar;
    this.#fabrica = fabrica ?? (() => {
      const Reconocedor = globalThis.SpeechRecognition || globalThis.webkitSpeechRecognition;
      return new Reconocedor();
    });
  }

  get activa() {
    return this.#activa;
  }

  iniciar() {
    if (this.#activa) return true;
    if (!this.#fabrica) return false;
    this.#activa = true;
    this.#erroresRed = 0;
    this.#arrancar();
    return true;
  }

  detener() {
    this.#activa = false;
    clearTimeout(this.#reinicio);
    const r = this.#reconocedor;
    this.#reconocedor = null;
    try {
      r?.abort();
    } catch {
      // ya estaba detenido
    }
    this.#onEstado("apagada");
  }

  /** Clasifica una frase ya transcrita (también lo usan las pruebas). */
  procesar(texto) {
    const limpio = String(texto ?? "").trim();
    if (!limpio) return;
    if (this.#clave.segmentos(limpio) === null) this.#onIgnorada(limpio);
    else this.#onFrase(limpio);
  }

  #arrancar() {
    if (!this.#activa) return;
    let r;
    try {
      r = this.#fabrica();
    } catch (error) {
      this.#activa = false;
      this.#onEstado("error", error?.message || "No se pudo iniciar el reconocimiento de voz");
      return;
    }
    this.#reconocedor = r;
    r.lang = this.#idioma;
    r.continuous = true;
    r.interimResults = false;
    r.maxAlternatives = 1;
    r.onstart = () => this.#onEstado("escuchando");
    r.onresult = (evento) => {
      this.#erroresRed = 0;
      for (let i = evento.resultIndex; i < evento.results.length; i += 1) {
        const resultado = evento.results[i];
        if (resultado.isFinal) this.procesar(resultado[0]?.transcript);
      }
    };
    r.onerror = (evento) => {
      if (EscuchaContinua.ERRORES_FATALES.has(evento.error)) {
        this.#activa = false;
        const textos = {
          "not-allowed": "Permiso de micrófono denegado",
          "service-not-allowed": "El navegador no permite el reconocimiento de voz aquí",
          "audio-capture": "No hay micrófono disponible",
          "language-not-supported": "El navegador no reconoce español",
        };
        this.#onEstado("error", textos[evento.error]);
      } else if (evento.error === "network" && ++this.#erroresRed > EscuchaContinua.REINTENTOS_RED_MAX) {
        this.#activa = false;
        this.#onEstado("error", "Sin conexión con el reconocimiento de voz del navegador");
      }
      // "no-speech" y "aborted": onend lo vuelve a arrancar
    };
    r.onend = () => {
      if (this.#reconocedor !== r) return;
      if (this.#activa) this.#reinicio = this.#programar(() => this.#arrancar(), 250);
      else this.#onEstado("apagada");
    };
    try {
      r.start();
    } catch (error) {
      this.#activa = false;
      this.#onEstado("error", error?.message || "No se pudo iniciar el reconocimiento de voz");
    }
  }
}

/**
 * Decide qué significa una frase con la palabra clave según el estado del control:
 * - «carrito alto / para / quédate quieto / no te muevas / espera…» → DETENER directo (sin IA, siempre).
 *   («carrito, para adelante» NO es detener: «para» solo cuenta sola).
 * - con propuesta pendiente: «carrito confirma / sí / dale» → confirmar; «carrito cancela / no» → cancelar.
 * - en LISTO: cualquier otra orden → se manda a interpretar (solo «carrito + orden», no lo platicado antes).
 */
export class InterpreteDeEscucha {
  static DETENER = FrasesDetener.PATRON;
  static CONFIRMAR = /^(confirma|confirmo|confirmar|confirmado|confirmalo|si|dale|hazlo|hazle|hagale|adelante con eso|ok|okey|okay|va|sale|orale|andale|simon|claro|ejecuta|ejecutalo|esta bien|de acuerdo)\b/;
  static CANCELAR = /^(cancela|cancelar|cancelado|cancelalo|no|nel|olvidalo|olvida|mejor no|dejalo|deja eso|nada)\b/;

  #clave;

  constructor(clave = new PalabraClave()) {
    this.#clave = clave;
  }

  /**
   * @param {string} texto lo que se oyó (ya trae la palabra clave)
   * @param {string} estado estado del CommandController
   * @returns {{accion: "detener"|"confirmar"|"cancelar"|"interpretar"|"ignorar", orden?: string, texto?: string, motivo?: string}}
   */
  decidir(texto, estado) {
    const { orden, motivo } = this.#clave.separar(texto);
    if (orden === null) return { accion: "ignorar", motivo };
    const o = normalizar(orden);
    if (InterpreteDeEscucha.DETENER.test(o)) return { accion: "detener", orden: o };
    if (estado === "PROPUESTA") {
      if (InterpreteDeEscucha.CONFIRMAR.test(o)) return { accion: "confirmar", orden: o };
      if (InterpreteDeEscucha.CANCELAR.test(o)) return { accion: "cancelar", orden: o };
      // Otra orden: cambió de idea → se descarta la pendiente (sin enviar nada) y se interpreta la nueva
      return { accion: "reemplazar", orden: o, texto: `${this.#clave.palabra} ${o}`.slice(0, 200) };
    }
    if (InterpreteDeEscucha.CONFIRMAR.test(o)) return { accion: "ignorar", motivo: "No hay ninguna propuesta que confirmar" };
    if (estado === "LISTO") return { accion: "interpretar", orden: o, texto: `${this.#clave.palabra} ${o}`.slice(0, 200) };
    const motivos = {
      DESARMADO: "El control por voz está deshabilitado (actívalo con el interruptor)",
      ERROR: "El control está en ERROR: vuelve a habilitarlo",
      GRABANDO: "Se está grabando",
      INTERPRETANDO: "La IA aún interpreta la orden anterior",
      CONFIRMADO: "Hay una orden en curso",
    };
    return { accion: "ignorar", motivo: motivos[estado] ?? `Estado ${estado}` };
  }
}
