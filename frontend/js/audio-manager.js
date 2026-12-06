// Captura de audio: getUserMedia + MediaRecorder, onda en vivo, corte a los 8 s,
// liberación de pistas y conversión a WAV mono 16 kHz.
// No conoce el DOM ni la IA: entrega una Grabacion y avisa el nivel por callbacks.

import { CONFIG } from "./config.js";

export class ErrorAudio extends Error {
  /** @param {"permiso"|"sin_microfono"|"no_soportado"|"inseguro"|"ocupado"|"silencio"|"corto"|"grande"|"formato"} tipo */
  constructor(tipo, mensaje) {
    super(mensaje);
    this.name = "ErrorAudio";
    this.tipo = tipo;
  }
}

/** Resultado de una grabación. El audio vive solo en memoria. */
export class Grabacion {
  constructor({ blob, mime, duracionMs, pico }) {
    this.blob = blob;
    this.mime = mime;
    this.duracionMs = duracionMs;
    this.pico = pico;
  }
}

export class AudioManager {
  static MIMES = ["audio/webm;codecs=opus", "audio/webm", "audio/ogg;codecs=opus", "audio/mp4", "audio/mpeg"];

  #onNivel;
  #onTiempo;
  #maxMs;
  #obtenerStream;
  #stream = null;
  #grabador = null;
  #trozos = [];
  #contexto = null;
  #analizador = null;
  #cuadro = 0;
  #corte = null;
  #inicio = 0;
  #pico = 0;
  #cancelado = false;
  #resolver = null;

  /**
   * @param {{onNivel?: (onda: Float32Array, nivel: number) => void,
   *          onTiempo?: (ms: number) => void,
   *          maxMs?: number,
   *          obtenerStream?: () => Promise<MediaStream>}} opciones
   */
  constructor({ onNivel = () => {}, onTiempo = () => {}, maxMs = CONFIG.GRABACION_MAX_MS, obtenerStream } = {}) {
    this.#onNivel = onNivel;
    this.#onTiempo = onTiempo;
    this.#maxMs = maxMs;
    this.#obtenerStream = obtenerStream ?? (() => navigator.mediaDevices.getUserMedia({
      audio: { echoCancellation: true, noiseSuppression: true, channelCount: 1 },
    }));
  }

  /** ¿Puede grabar este navegador? (HTTPS o localhost, getUserMedia y MediaRecorder) */
  static disponible() {
    return Boolean(globalThis.isSecureContext && navigator.mediaDevices?.getUserMedia && globalThis.MediaRecorder);
  }

  /** Primer MIME que el navegador realmente soporta (isTypeSupported). */
  static mimeCompatible() {
    if (!globalThis.MediaRecorder?.isTypeSupported) return "";
    return AudioManager.MIMES.find((m) => MediaRecorder.isTypeSupported(m)) ?? "";
  }

  get grabando() {
    return this.#grabador?.state === "recording";
  }

  /**
   * Empieza a grabar. La promesa se resuelve cuando la grabación termina:
   * con una Grabacion (Finalizar o corte a los 8 s) o con null (Cancelar).
   * @returns {Promise<Grabacion|null>}
   */
  async iniciar() {
    if (this.grabando) throw new ErrorAudio("ocupado", "Ya se está grabando");
    if (!globalThis.isSecureContext) throw new ErrorAudio("inseguro", "El micrófono solo funciona con HTTPS");
    if (!AudioManager.disponible()) throw new ErrorAudio("no_soportado", "Este navegador no puede grabar audio");

    try {
      this.#stream = await this.#obtenerStream();
    } catch (error) {
      this.#liberar();
      if (error?.name === "NotAllowedError" || error?.name === "SecurityError") {
        throw new ErrorAudio("permiso", "Permiso de micrófono denegado");
      }
      if (error?.name === "NotFoundError" || error?.name === "OverconstrainedError") {
        throw new ErrorAudio("sin_microfono", "No se encontró un micrófono");
      }
      throw new ErrorAudio("sin_microfono", "No se pudo abrir el micrófono");
    }

    const mime = AudioManager.mimeCompatible();
    try {
      this.#grabador = new MediaRecorder(this.#stream, mime ? { mimeType: mime } : undefined);
    } catch {
      this.#liberar();
      throw new ErrorAudio("formato", "El navegador no tiene un formato de audio compatible");
    }

    this.#trozos = [];
    this.#pico = 0;
    this.#cancelado = false;
    this.#medirNivel();

    const terminado = new Promise((resolver) => {
      this.#resolver = resolver;
    });
    this.#grabador.addEventListener("dataavailable", (e) => {
      if (e.data?.size) this.#trozos.push(e.data);
    });
    this.#grabador.addEventListener("stop", () => this.#alDetener());
    this.#grabador.start(250);
    this.#inicio = performance.now();
    this.#corte = setTimeout(() => this.finalizar(), this.#maxMs);
    return terminado;
  }

  /** Detiene y entrega lo grabado. */
  finalizar() {
    if (this.grabando) this.#grabador.stop();
  }

  /** Detiene y descarta lo grabado. */
  cancelar() {
    this.#cancelado = true;
    if (this.grabando) this.#grabador.stop();
    else this.#liberar();
  }

  #alDetener() {
    const duracionMs = Math.min(Math.round(performance.now() - this.#inicio), this.#maxMs);
    const mime = (this.#grabador?.mimeType || AudioManager.mimeCompatible() || "audio/webm").split(";")[0];
    const blob = new Blob(this.#trozos, { type: mime });
    const pico = this.#pico;
    const cancelado = this.#cancelado;
    this.#trozos = [];
    this.#liberar();
    const resolver = this.#resolver;
    this.#resolver = null;
    resolver?.(cancelado ? null : new Grabacion({ blob, mime, duracionMs, pico }));
  }

  #medirNivel() {
    try {
      const Contexto = globalThis.AudioContext || globalThis.webkitAudioContext;
      this.#contexto = new Contexto();
      const fuente = this.#contexto.createMediaStreamSource(this.#stream);
      this.#analizador = this.#contexto.createAnalyser();
      this.#analizador.fftSize = 1024;
      fuente.connect(this.#analizador);
    } catch {
      this.#analizador = null; // sin onda, pero la grabación sigue
      return;
    }
    const onda = new Float32Array(this.#analizador.fftSize);
    const paso = () => {
      if (!this.#analizador) return;
      this.#analizador.getFloatTimeDomainData(onda);
      let maximo = 0;
      for (const v of onda) maximo = Math.max(maximo, Math.abs(v));
      this.#pico = Math.max(this.#pico, maximo);
      this.#onNivel(onda, maximo);
      this.#onTiempo(Math.min(performance.now() - this.#inicio, this.#maxMs));
      this.#cuadro = requestAnimationFrame(paso);
    };
    this.#cuadro = requestAnimationFrame(paso);
  }

  /** Libera micrófono, temporizadores y el contexto de audio (el indicador del navegador se apaga). */
  #liberar() {
    clearTimeout(this.#corte);
    cancelAnimationFrame(this.#cuadro);
    this.#analizador = null;
    this.#stream?.getTracks().forEach((pista) => pista.stop());
    this.#stream = null;
    this.#contexto?.close().catch(() => {});
    this.#contexto = null;
    this.#grabador = null;
    this.#onNivel(new Float32Array(0), 0);
  }
}

/** Convierte cualquier audio que el navegador decodifique a WAV PCM 16 bits mono. */
export class ConvertidorWav {
  /**
   * @param {Blob} blob audio grabado (webm/ogg/mp4)
   * @returns {Promise<Grabacion>} WAV con duración y pico medidos sobre las muestras
   */
  static async convertir(blob, frecuencia = CONFIG.WAV_FRECUENCIA) {
    const Contexto = globalThis.AudioContext || globalThis.webkitAudioContext;
    const contexto = new Contexto();
    let decodificado;
    try {
      decodificado = await contexto.decodeAudioData(await blob.arrayBuffer());
    } finally {
      contexto.close().catch(() => {});
    }
    const cuadros = Math.max(1, Math.ceil(decodificado.duration * frecuencia));
    const offline = new OfflineAudioContext(1, cuadros, frecuencia);
    const fuente = offline.createBufferSource();
    fuente.buffer = decodificado;
    fuente.connect(offline.destination);
    fuente.start();
    const muestras = (await offline.startRendering()).getChannelData(0);
    return new Grabacion({
      blob: ConvertidorWav.codificar(muestras, frecuencia),
      mime: "audio/wav",
      duracionMs: Math.round((muestras.length / frecuencia) * 1000),
      pico: ConvertidorWav.pico(muestras),
    });
  }

  /** Muestras Float32 (−1..1) → Blob WAV PCM 16 bits mono. Función pura (se prueba sin micrófono). */
  static codificar(muestras, frecuencia) {
    const datos = muestras.length * 2;
    const vista = new DataView(new ArrayBuffer(44 + datos));
    const texto = (pos, s) => [...s].forEach((c, i) => vista.setUint8(pos + i, c.charCodeAt(0)));
    texto(0, "RIFF");
    vista.setUint32(4, 36 + datos, true);
    texto(8, "WAVE");
    texto(12, "fmt ");
    vista.setUint32(16, 16, true);       // tamaño del bloque fmt
    vista.setUint16(20, 1, true);        // PCM
    vista.setUint16(22, 1, true);        // mono
    vista.setUint32(24, frecuencia, true);
    vista.setUint32(28, frecuencia * 2, true);
    vista.setUint16(32, 2, true);
    vista.setUint16(34, 16, true);
    texto(36, "data");
    vista.setUint32(40, datos, true);
    for (let i = 0; i < muestras.length; i++) {
      const v = Math.max(-1, Math.min(1, muestras[i]));
      vista.setInt16(44 + i * 2, v < 0 ? v * 0x8000 : v * 0x7fff, true);
    }
    return new Blob([vista], { type: "audio/wav" });
  }

  static pico(muestras) {
    let maximo = 0;
    for (const v of muestras) maximo = Math.max(maximo, Math.abs(v));
    return maximo;
  }
}

/** Revisa la grabación antes de mandarla a la IA (evita gastar cuota en silencio). */
export class RevisorGrabacion {
  static revisar(grabacion) {
    if (!grabacion || !grabacion.blob?.size) throw new ErrorAudio("corto", "No se grabó audio");
    if (grabacion.duracionMs < CONFIG.GRABACION_MIN_MS) throw new ErrorAudio("corto", "Audio incompleto: habla al menos medio segundo");
    if (grabacion.pico < CONFIG.PICO_SILENCIO) throw new ErrorAudio("silencio", "Solo se oyó silencio; no se envía a la IA");
    if (grabacion.blob.size > CONFIG.AUDIO_MAX_BYTES) throw new ErrorAudio("grande", "El audio supera 2 MB");
    return grabacion;
  }
}
