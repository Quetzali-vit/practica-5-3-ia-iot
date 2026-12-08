// Cliente de interpretación (estrategias intercambiables, mismo contrato):
//  - ClienteServicioVoz: POST /voice/interpret del servicio auxiliar (Gemini o Groq). Las claves
//    de IA viven SOLO en el servidor; aquí no hay ninguna.
//  - InterpreteLocal: reglas en el navegador, sin IA, solo para el texto de prueba.
// Todos devuelven el mismo JSON: { valido, transcripcion, codigo, duracion_ms, ... }.

import { CONFIG } from "./config.js";
import { ErrorApi, Http } from "./api-client.js";
import { FrasesDetener, GuardiaTexto, PalabraClave, normalizar } from "./command-controller.js";

export class ErrorIA extends Error {
  /**
   * @param {string} tipo cuota | timeout | json_invalido | sesion | permiso | audio | silencio | limite |
   *                      red | proveedor | solicitud | cancelado | no_desplegado
   */
  constructor(tipo, mensaje, status = 0) {
    super(mensaje);
    this.name = "ErrorIA";
    this.tipo = tipo;
    this.status = status;
  }

  /** Errores que obligan a desarmar (fallo del canal o de la IA), frente a rechazos normales. */
  get desarma() {
    return !["silencio", "cancelado", "audio"].includes(this.tipo);
  }
}

export class ClienteServicioVoz {
  #obtenerBase;
  #obtenerToken;

  /** @param {{obtenerBase: () => string, obtenerToken: () => string}} deps */
  constructor({ obtenerBase, obtenerToken }) {
    this.#obtenerBase = obtenerBase;
    this.#obtenerToken = obtenerToken;
  }

  get url() {
    return `${this.#obtenerBase().replace(/\/+$/, "")}${CONFIG.VOZ_RUTA}`;
  }

  /**
   * @param {{grabacion?: {blob: Blob, mime: string, duracionMs: number}, texto?: string,
   *          proveedor: string, idVehiculo: number, signal?: AbortSignal}} solicitud
   */
  async interpretar({ grabacion, texto, proveedor, idVehiculo, signal }) {
    const formulario = new FormData();
    formulario.append("proveedor", proveedor);
    formulario.append("id_vehiculo", String(idVehiculo));
    if (grabacion) {
      const extension = grabacion.mime === "audio/wav" ? "wav" : (grabacion.mime.split("/")[1] || "webm");
      formulario.append("audio", grabacion.blob, `voz.${extension}`);
      formulario.append("duracion_audio_ms", String(Math.round(grabacion.duracionMs)));
    } else {
      formulario.append("texto", String(texto ?? "").slice(0, 200));
    }
    try {
      const { datos } = await Http.solicitar(this.url, {
        metodo: "POST", formData: formulario, token: this.#obtenerToken(), timeoutMs: CONFIG.IA_TIMEOUT_MS, signal,
      });
      return datos;
    } catch (error) {
      throw ClienteServicioVoz.traducir(error);
    }
  }

  /**
   * Indicador IA: GET a la ruta (que solo acepta POST). 405 = servicio desplegado;
   * 404 = el servidor existe pero el servicio de voz no está publicado ahí.
   * @returns {Promise<"en_linea"|"no_desplegado"|"sin_conexion">}
   */
  async comprobar() {
    try {
      await Http.solicitar(this.url, { timeoutMs: 5000 });
      return "en_linea";
    } catch (error) {
      if (error.status === 405) return "en_linea";
      if (error.status === 404) return "no_desplegado";
      return "sin_conexion";
    }
  }

  /** ErrorApi (HTTP) → ErrorIA con un tipo que la app sabe tratar. */
  static traducir(error) {
    if (!(error instanceof ErrorApi)) return new ErrorIA("red", "No se pudo contactar el servicio de voz");
    if (error.tipo === "cancelado") return new ErrorIA("cancelado", "Interpretación cancelada");
    if (error.tipo === "timeout") return new ErrorIA("timeout", "La IA no respondió a tiempo", 0);
    if (error.status === 0) return new ErrorIA("red", "Sin conexión con el servicio de voz (¿está encendido y con HTTPS?)");
    if (error.status === 404) return new ErrorIA("no_desplegado", "El servicio de voz no está publicado en esa URL", 404);
    const tipos = { 401: "sesion", 403: "permiso", 413: "audio", 415: "audio", 429: "cuota", 502: "json_invalido", 504: "timeout" };
    const tipo = error.tipo || tipos[error.status] || "proveedor";
    return new ErrorIA(tipo, error.message, error.status);
  }
}

/** Intérprete por reglas, sin IA y sin red. Solo para el texto de prueba (claramente identificado). */
export class InterpreteLocal {
  // Objetos que el catálogo NO maneja: si la frase los nombra, no se adivina otro comando
  // ("pala" solo cuenta como el brazo con arriba/abajo/sube/baja: "pala arriba")
  // La luz no funciona en el carrito: se trata como algo que no tiene
  static AJENOS = /\b(cuchara|volumen|musica|puerta|radio|luz|luces|foco|focos|faros|lampara)\b|\b(abre|abrir|cierra|cerrar)\b.*\bpala\b/;
  static OTRO_OBJETO = /\b(luz|luces|foco|faros|sonido|bocina|claxon)\b/;

  // Orden: lo más específico primero. `si`: todos deben coincidir; `no`: ninguno.
  static REGLAS = [
    { codigo: "CABINA_DERECHA", si: [/\bcabina\b/, /\bderecha\b/] },
    { codigo: "CABINA_IZQUIERDA", si: [/\bcabina\b/, /\bizquierda\b/] },
    { codigo: "AVANZAR_GIRO_IZQUIERDA", si: [/\b(avanz|adelant)/, /\bizquierda\b/] },
    { codigo: "SUBIR_BRAZO", si: [/\b(sube|subir|levanta|eleva|alza|arriba)/, /\b(brazo|pala)\b|^\S+$/] },
    { codigo: "BAJAR_BRAZO", si: [/\b(baja|bajar|desciende|descender|abajo)/, /\b(brazo|pala)\b|^\S+$/] },
    { codigo: "GIRAR_IZQUIERDA", si: [/\bizquierda\b/] },
    { codigo: "GIRAR_DERECHA", si: [/\bderecha\b/] },
    { codigo: "AVANZAR", si: [/\b(avanz|adelant|sigue|camina|arranca)|\b(ven|vente|acercate|arrimate)\b/] },
    { codigo: "RETROCEDER", si: [/\b(retroced|atras|reversa|regresa|recula|alejate|hazte para atras)/] },
    { codigo: "DETENER", si: [/(\bdeten|\balto\b|^para\b|\bparate\b|\bfrena|\bstop\b|\bquieto)/] },
    { codigo: "SONIDO", si: [/\b(sonido|bocina|claxon|pita|suena)/] },
    { codigo: "ENCENDER_APAGAR", si: [/\b(enciende|prende|apaga)/], no: [InterpreteLocal.OTRO_OBJETO] },
  ];

  #clave;
  #rutinas = null;

  /** @param {PalabraClave} [clave]  @param {{para: Function}|null} [rutinas] RepertorioRutinas */
  constructor(clave = new PalabraClave(), rutinas = null) {
    this.#clave = clave;
    this.rutinas = rutinas;
  }

  set rutinas(repertorio) {
    this.#rutinas = repertorio && typeof repertorio.para === "function" ? repertorio : null;
  }

  /**
   * @param {{texto: string, catalogo: {nombre: string}[]}} solicitud
   */
  async interpretar({ texto, catalogo }) {
    const inicio = performance.now();
    const transcripcion = String(texto ?? "").trim().slice(0, 200);
    const base = { transcripcion, proveedor: "local", modelo: "reglas", duracion_ms: InterpreteLocal.duracion(transcripcion) };
    const responder = (extra) => ({ ...base, ...extra, latencia_ms: Math.round(performance.now() - inicio) });
    if (!normalizar(transcripcion)) return responder({ valido: false, codigo: null, motivo: "Texto vacío" });
    const { orden: norma, motivo } = this.#clave.separar(transcripcion);
    if (norma === null) return responder({ valido: false, codigo: null, motivo });
    if (GuardiaTexto.manipulacion(transcripcion)) return responder({ valido: false, codigo: null, motivo: "La frase intenta cambiar las reglas" });
    // Parar siempre vale, aunque lleve "no" («no te muevas»)
    if (FrasesDetener.es(norma) && catalogo.some((c) => c.nombre === "DETENER")) {
      return responder({ valido: true, codigo: "DETENER", motivo: null, orden: norma });
    }
    if (GuardiaTexto.negada(norma)) return responder({ valido: false, codigo: null, motivo: "La frase tiene una negación" });
    if (GuardiaTexto.multiple(norma)) return responder({ valido: false, codigo: null, motivo: "La frase tiene varias órdenes" });

    // Rutina pedida con una de sus frases ("baila", "haz un cuadrado"), solo si el vehículo puede hacerla
    const rutina = this.#rutinas?.para(catalogo).porFrase(norma);
    if (rutina) return responder({ valido: true, codigo: rutina.nombre, motivo: null, orden: norma, duracion_ms: 700 });

    if (InterpreteLocal.AJENOS.test(norma)) {
      return responder({ valido: false, codigo: null, motivo: "Nombra algo que el catálogo no tiene" });
    }
    const nombres = new Set(catalogo.map((c) => c.nombre));
    const coincide = (r) => r.si.every((p) => p.test(norma)) && !(r.no ?? []).some((p) => p.test(norma));
    const regla = InterpreteLocal.REGLAS.find(coincide);
    if (regla && !nombres.has(regla.codigo)) {
      return responder({ valido: false, codigo: null, motivo: `${regla.codigo} no está en el catálogo de este vehículo` });
    }
    if (!regla) {
      return responder({ valido: false, codigo: null, motivo: "No coincide con ninguna orden del catálogo (ambigua o ajena)" });
    }
    return responder({ valido: true, codigo: regla.codigo, motivo: null, orden: norma, duracion_ms: InterpreteLocal.duracion(norma) });
  }

  /** "un poco" → 500 ms, "mucho"/"más" → 1000 ms, si no → 700 ms. */
  static duracion(texto) {
    const norma = normalizar(texto);
    if (/\b(poco|poquito|tantito)\b/.test(norma)) return CONFIG.DURACION_MIN_MS;
    if (/\b(mucho|mas|bastante)\b/.test(norma)) return CONFIG.DURACION_MAX_MS;
    return 700;
  }
}

/** Elige la estrategia según el proveedor (OCP: agregar otro no cambia a quien lo usa). */
export class SelectorInterprete {
  #remoto;
  #local;

  constructor({ remoto, local = new InterpreteLocal() }) {
    this.#remoto = remoto;
    this.#local = local;
  }

  para(proveedor) {
    return proveedor === "local" ? this.#local : this.#remoto;
  }
}
