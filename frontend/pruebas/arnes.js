// Arnés funcional: la app REAL (index.html + js/app.js) con dobles de red y de micrófono.
//  - fetch: API (21 APIs) y servicio de voz simulados con el catálogo real del vehículo 1.
//  - WebSocket: emite estado_actual al abrir y un evento "movimiento" por cada POST aceptado.
//  - getUserMedia: un oscilador (o silencio) en lugar del micrófono; MediaRecorder es el real.
//  - SpeechRecognition: reconocedor falso; window.__arnes.decir("…") simula una frase oída.
// window.__arnes permite cambiar el comportamiento (429, timeout, JSON inválido, caída de WSS...).

const API = "https://quetzali-iot.duckdns.org";
const CATALOGO = [
  [1, 1, "AVANZAR"], [2, 2, "RETROCEDER"], [3, 3, "GIRAR_IZQUIERDA"], [4, 4, "GIRAR_DERECHA"], [5, 5, "SUBIR_BRAZO"],
  [6, 6, "BAJAR_BRAZO"], [7, 7, "CABINA_DERECHA"], [8, 8, "CABINA_IZQUIERDA"], [9, 9, "DETENER"], [17, 10, "ENCENDER_APAGAR"],
  [22, 12, "SONIDO"], [23, 13, "LUZ"], [19, 14, "AVANZAR_GIRO_IZQUIERDA"],
].map(([id_comando, codigo, nombre]) => ({ id_comando, codigo, nombre, descripcion: nombre, activo: true }));

const arnes = {
  modoIA: "normal",         // normal | cuota | timeout | json | caido
  modoApi: "normal",        // normal | rest_falla
  silencio: false,          // el "micrófono" entrega silencio
  peticiones: [],           // { metodo, url, cuerpo }
  formularios: [],          // lo que recibió el servicio de voz
  sockets: [],
  ultimoAudio: null,
};
window.__arnes = arnes;

const responder = (status, datos) => new Response(datos === undefined ? "" : JSON.stringify(datos), {
  status, headers: { "Content-Type": "application/json" },
});
const esperar = (ms) => new Promise((ok) => setTimeout(ok, ms));

// ------------------------------------------------------------ IA simulada (reglas mínimas)
function interpretarFalso(texto) {
  const t = texto.toLowerCase();
  const tabla = [["cuadrado", "RUTINA_CUADRADO"], ["baila", "RUTINA_BAILAR"], ["salúdame", "RUTINA_SALUDAR"], ["dime hola", "RUTINA_SALUDAR"], ["hola", "RUTINA_SALUDAR"], ["pala arriba", "SUBIR_BRAZO"], ["brazo", "SUBIR_BRAZO"], ["avanza", "AVANZAR"], ["adelante", "AVANZAR"], ["ven", "AVANZAR"], ["atrás", "RETROCEDER"], ["cabina", "CABINA_DERECHA"], ["detente", "DETENER"], ["sonido", "SONIDO"], ["prende", "ENCENDER_APAGAR"]];
  // Algo que no está tal cual: la IA arma una secuencia con comandos del catálogo
  if (t.includes("pentagono") || t.includes("pentágono")) {
    const pasos = Array.from({ length: 5 }, () => [{ comando: "AVANZAR", ms: 1500 }, { comando: "GIRAR_DERECHA", grados: 72 }]).flat();
    return { valido: true, transcripcion: texto, codigo: "SECUENCIA", duracion_ms: 700, titulo: "Pentágono", pasos, motivo: null };
  }
  if (t.includes("vuela")) return { valido: false, transcripcion: texto, codigo: null, duracion_ms: 500, motivo: "No puedo volar: solo avanzo, giro y muevo la pala." };
  const hallado = tabla.find(([clave]) => t.includes(clave));
  if (!hallado || /(^|carrito,? )no /.test(t)) return { valido: false, transcripcion: texto, codigo: null, duracion_ms: 500, motivo: "La IA no reconoció una orden válida del catálogo" };
  return { valido: true, transcripcion: texto, codigo: hallado[1], duracion_ms: 4000, motivo: null };
}

const fetchReal = window.fetch.bind(window);
window.fetch = async (entrada, opciones = {}) => {
  const url = typeof entrada === "string" ? entrada : entrada.url;
  const metodo = (opciones.method || "GET").toUpperCase();
  if (!url.startsWith("http") || url.startsWith(location.origin)) return fetchReal(entrada, opciones);
  const ruta = new URL(url).pathname;
  let cuerpo = null;
  if (typeof opciones.body === "string") cuerpo = JSON.parse(opciones.body);
  arnes.peticiones.push({ metodo, url, ruta, cuerpo });
  await esperar(30);

  // ---- servicio de voz
  if (ruta === "/voice/interpret") {
    if (metodo === "GET") return responder(405, { detail: "Method Not Allowed" });
    if (arnes.modoIA === "caido") throw new TypeError("Failed to fetch");
    const f = opciones.body;
    const registro = { proveedor: f.get("proveedor"), id_vehiculo: f.get("id_vehiculo"), texto: f.get("texto"), duracion: f.get("duracion_audio_ms") };
    const audio = f.get("audio");
    if (audio) {
      registro.audio = { tipo: audio.type, nombre: audio.name, bytes: audio.size };
      arnes.ultimoAudio = audio;
    }
    registro.auth = (opciones.headers || {}).Authorization ? "Bearer ***" : "sin token";
    arnes.formularios.push(registro);
    if (arnes.modoIA === "cuota") return responder(429, { detail: "Cuota gratuita de Gemini agotada.", tipo: "cuota" });
    if (arnes.modoIA === "json") return responder(502, { detail: "La IA respondió algo que no es JSON", tipo: "json_invalido" });
    if (arnes.modoIA === "timeout") {
      await new Promise((_, falla) => opciones.signal?.addEventListener("abort", () => falla(new DOMException("abort", "AbortError"))));
    }
    const texto = registro.texto ?? "carrito, avanza un poco";
    return responder(200, { ...interpretarFalso(texto), proveedor: registro.proveedor, modelo: "simulado", id_vehiculo: 1, latencia_ms: 42 });
  }

  // ---- 21 APIs
  if (ruta === "/" && metodo === "GET") return responder(200, { api: "Vehículo IoT", estado: "Online" });
  if (ruta === "/salud") return responder(200, { mensaje: "Conexión con Amazon RDS correcta" });
  if (ruta === "/auth/login") return responder(200, { token: "token-arnes", usuario: { nombre: "Prueba" } });
  if (ruta === "/auth/logout") return responder(200, { mensaje: "ok" });
  if (ruta === "/auth/yo") return responder(200, { id_usuario: 3, nombre: "Segundo cliente", rol: "USUARIO", invitado: false });
  if (ruta === "/mis-vehiculos") return responder(200, [{ id_vehiculo: 1, nombre: "string", modelo: "Retroexcavadora IoT" }]);
  if (ruta === "/vehiculos/1/comandos") return responder(200, CATALOGO);
  if (ruta === "/vehiculos/1/movimientos" && metodo === "POST") {
    if (arnes.modoApi === "rest_falla" && cuerpo.codigo !== 9) return responder(503, { detail: "Base de datos no disponible" });
    const c = CATALOGO.find((x) => x.codigo === cuerpo.codigo);
    if (!c) return responder(404, { detail: "Comando no existe" });
    const evento = { evento: "movimiento", id_vehiculo: 1, comando: c.nombre, codigo: c.codigo, id_comando: c.id_comando, origen: "WEB-VOZ", conectado: false, timestamp: new Date().toISOString() };
    setTimeout(() => arnes.sockets.at(-1)?.emitir(evento), 80);
    return responder(201, { mensaje: "Movimiento registrado y notificado", ...evento });
  }
  return responder(404, { detail: `Sin doble para ${metodo} ${ruta}` });
};

// ------------------------------------------------------------ WebSocket simulado
class SocketFalso extends EventTarget {
  static CONNECTING = 0; static OPEN = 1; static CLOSED = 3;
  readyState = 0;
  constructor(url) {
    super();
    this.url = url;
    arnes.sockets.push(this);
    setTimeout(() => {
      this.readyState = 1;
      this.dispatchEvent(new Event("open"));
      this.emitir({ evento: "estado_actual", id_vehiculo: 1, comando: "DETENER", codigo: 9, conectado: false, timestamp: new Date().toISOString() });
    }, 40);
  }
  emitir(datos) {
    if (this.readyState !== 1) return;
    this.dispatchEvent(Object.assign(new Event("message"), { data: JSON.stringify(datos) }));
  }
  close(code = 1000) {
    if (this.readyState === 3) return;
    this.readyState = 3;
    this.dispatchEvent(Object.assign(new Event("close"), { code }));
  }
  /** Simula una caída del servidor (código 1006). */
  caer() {
    this.readyState = 3;
    this.dispatchEvent(Object.assign(new Event("close"), { code: 1006 }));
  }
}
window.WebSocket = SocketFalso;

// ------------------------------------------------------------ micrófono simulado
navigator.mediaDevices.getUserMedia = async () => {
  const contexto = new AudioContext();
  await contexto.resume();
  const destino = contexto.createMediaStreamDestination();
  const oscilador = contexto.createOscillator();
  const ganancia = contexto.createGain();
  ganancia.gain.value = arnes.silencio ? 0 : 0.4;
  oscilador.frequency.value = 220;
  oscilador.connect(ganancia).connect(destino);
  oscilador.start();
  const stream = destino.stream;
  stream.getTracks().forEach((pista) => pista.addEventListener("ended", () => contexto.close()));
  const detenerOriginal = MediaStreamTrack.prototype.stop;
  stream.getTracks().forEach((pista) => {
    pista.stop = function () { detenerOriginal.call(this); oscilador.stop(); contexto.close().catch(() => {}); };
  });
  return stream;
};

// ------------------------------------------------------------ reconocimiento continuo simulado
class ReconocedorFalso {
  lang = "";
  continuous = false;
  interimResults = true;
  constructor() { arnes.reconocedores.push(this); }
  start() { this.activo = true; setTimeout(() => this.onstart?.(), 10); }
  abort() { this.activo = false; setTimeout(() => this.onend?.(), 10); }
  stop() { this.abort(); }
}
window.SpeechRecognition = ReconocedorFalso;
window.webkitSpeechRecognition = ReconocedorFalso;
arnes.reconocedores = [];
arnes.decir = (texto) => {
  const r = arnes.reconocedores.filter((x) => x.activo).at(-1);
  if (!r) return false;
  const resultado = Object.assign([{ transcript: texto, confidence: 0.9 }], { isFinal: true });
  r.onresult?.({ resultIndex: 0, results: [resultado] });
  return true;
};
arnes.cortarEscucha = () => {             // el navegador corta la escucha (silencio largo): debe reanudarse
  const r = arnes.reconocedores.filter((x) => x.activo).at(-1);
  if (r) { r.activo = false; r.onend?.(); }
};

// ------------------------------------------------------------ cargar la app real
const html = await (await fetchReal("../index.html", { cache: "no-store" })).text();
const doc = new DOMParser().parseFromString(html, "text/html");
doc.querySelectorAll("script").forEach((s) => s.remove());
document.body.innerHTML = doc.body.innerHTML;
document.querySelector("header h1").textContent += " · ARNÉS (todo simulado)";
for (const img of document.querySelectorAll("img[src='favicon.svg']")) img.src = "../favicon.svg";
await import("../js/app.js");
document.title = "ARNÉS LISTO";
