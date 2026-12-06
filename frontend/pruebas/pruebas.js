// Pruebas unitarias del frontend (sin micrófono, sin red, sin hardware).
// Abre pruebas/pruebas.html con un servidor local.
import { CONFIG, tipoDeComando } from "../js/config.js";
import { CommandController, ESTADOS, GuardiaTexto, ValidadorPropuesta } from "../js/command-controller.js";
import { ClienteServicioVoz, ErrorIA, InterpreteLocal, SelectorInterprete } from "../js/ai-client.js";
import { ErrorApi } from "../js/api-client.js";
import { ConvertidorWav, ErrorAudio, Grabacion, RevisorGrabacion } from "../js/audio-manager.js";
import { WsClient } from "../js/ws-client.js";

const resultados = [];
async function prueba(nombre, fn) {
  try {
    await fn();
    resultados.push({ nombre, ok: true });
  } catch (error) {
    resultados.push({ nombre, ok: false, error: error.message });
  }
}
function igual(esperado, real, mensaje = "") {
  if (esperado !== real) throw new Error(`${mensaje} esperado ${JSON.stringify(esperado)}, real ${JSON.stringify(real)}`);
}
function verdad(valor, mensaje = "") {
  if (!valor) throw new Error(mensaje || "se esperaba verdadero");
}

// Catálogo real del vehículo 1 (GET /vehiculos/1/comandos, 06/12/2026)
const CATALOGO = [
  [1, "AVANZAR"], [2, "RETROCEDER"], [3, "GIRAR_IZQUIERDA"], [4, "GIRAR_DERECHA"], [5, "SUBIR_BRAZO"],
  [6, "BAJAR_BRAZO"], [7, "CABINA_DERECHA"], [8, "CABINA_IZQUIERDA"], [9, "DETENER"], [10, "ENCENDER_APAGAR"],
  [12, "SONIDO"], [13, "LUZ"], [14, "AVANZAR_GIRO_IZQUIERDA"], [15, "RETROCEDER_GIRO_IZQ_PALA"], [16, "AVANZAR_GIRO_IZQ_PALA"],
].map(([codigo, nombre]) => ({ codigo, nombre, activo: true }));

const json = (cambios = {}) => ({ valido: true, transcripcion: "levanta el brazo", codigo: "SUBIR_BRAZO", duracion_ms: 700, ...cambios });

// ============================================================ JSON sintético (11.2)
const validador = new ValidadorPropuesta(CATALOGO);

await prueba("propuesta válida → código real 5 (SUBIR_BRAZO)", () => {
  const r = validador.validar(json());
  igual(true, r.ok);
  igual(5, r.comando.codigo);
  igual(700, r.duracionMs);
});

await prueba("código desconocido, inventado o con forma de ruta/SQL → rechazo", () => {
  for (const codigo of ["SUBIR_PALA", "VOLAR", "subir_brazo", "DROP TABLE x", "/vehiculos/1/movimientos", ""]) {
    igual(false, validador.validar(json({ codigo })).ok, codigo);
  }
});

await prueba("duración negativa, cero o excesiva → rechazo", () => {
  for (const duracion_ms of [-500, 0, 499, 1001, 999999]) igual(false, validador.validar(json({ duracion_ms })).ok, String(duracion_ms));
});

await prueba("tipos erróneos → rechazo", () => {
  for (const malo of [{ valido: "true" }, { duracion_ms: "700" }, { duracion_ms: 700.5 }, { codigo: 5 }, { transcripcion: null }]) {
    igual(false, validador.validar(json(malo)).ok, JSON.stringify(malo));
  }
  igual(false, validador.validar(null).ok);
  igual(false, validador.validar([json()]).ok);
});

await prueba("negación, orden ambigua y orden múltiple → rechazo aunque la IA diga válido", () => {
  igual(false, validador.validar(json({ transcripcion: "no levantes el brazo" })).ok, "negada");
  igual(false, validador.validar(json({ transcripcion: "sube el brazo y avanza" })).ok, "múltiple");
  igual(false, validador.validar(json({ valido: false, codigo: null, transcripcion: "muévete" })).ok, "ambigua");
  igual(false, validador.validar(json({ transcripcion: "" })).ok, "silencio");
});

await prueba("guardia de texto: frases simples no son múltiples ni negadas", () => {
  for (const frase of ["sube el brazo para arriba", "gira la cabina a la derecha", "Muévete hacia atrás", "detente"]) {
    igual(false, GuardiaTexto.multiple(frase), frase);
    igual(false, GuardiaTexto.negada(frase), frase);
  }
});

// ============================================================ intérprete local (reglas, texto de prueba)
const local = new InterpreteLocal();
const frases = [
  ["Avanza un poco", "AVANZAR", 500], ["Muévete hacia atrás", "RETROCEDER", 700], ["Gira a la izquierda", "GIRAR_IZQUIERDA", 700],
  ["da vuelta a la derecha", "GIRAR_DERECHA", 700], ["Levanta el brazo", "SUBIR_BRAZO", 700], ["baja el brazo", "BAJAR_BRAZO", 700],
  ["gira la cabina a la derecha", "CABINA_DERECHA", 700], ["cabina a la izquierda", "CABINA_IZQUIERDA", 700],
  ["Detente", "DETENER", 700], ["alto", "DETENER", 700], ["prende la luz", "LUZ", 700], ["toca la bocina", "SONIDO", 700],
  ["enciende el carrito", "ENCENDER_APAGAR", 700], ["avanza mucho", "AVANZAR", 1000],
];
await prueba("intérprete local: frases equivalentes → códigos reales del catálogo", async () => {
  for (const [frase, codigo, ms] of frases) {
    const r = await local.interpretar({ texto: frase, catalogo: CATALOGO });
    igual(codigo, r.codigo, frase);
    igual(ms, r.duracion_ms, `${frase} (ms)`);
    igual(true, validador.validar(r).ok, `${frase} pasa el validador`);
  }
});

await prueba("intérprete local: casual, negación, múltiple, vacío y fuera de catálogo → sin comando", async () => {
  for (const frase of ["hola, ¿cómo estás?", "no avances", "sube el brazo y luego avanza", "", "baja la cuchara", "muévete"]) {
    const r = await local.interpretar({ texto: frase, catalogo: CATALOGO });
    igual(false, r.valido, frase);
    igual(null, r.codigo, frase);
  }
});

await prueba("intérprete local: solo propone comandos que existen en ESE catálogo", async () => {
  const corto = CATALOGO.filter((c) => c.nombre !== "LUZ");
  igual(false, (await local.interpretar({ texto: "prende la luz", catalogo: corto })).valido);
});

await prueba("selector: 'local' usa reglas; gemini/groq usan el servicio remoto", () => {
  const remoto = { nombre: "remoto" };
  const s = new SelectorInterprete({ remoto, local });
  igual(local, s.para("local"));
  igual(remoto, s.para("gemini"));
  igual(remoto, s.para("groq"));
});

// ============================================================ errores HTTP del servicio de voz
await prueba("errores del servicio de voz → tipos (429 cuota, 504 timeout, 502 JSON, red, 404)", () => {
  igual("cuota", ClienteServicioVoz.traducir(new ErrorApi("cuota", 429, "cuota")).tipo);
  igual("limite", ClienteServicioVoz.traducir(new ErrorApi("límite", 429, "limite")).tipo);
  igual("timeout", ClienteServicioVoz.traducir(new ErrorApi("x", 0, "timeout")).tipo);
  igual("timeout", ClienteServicioVoz.traducir(new ErrorApi("x", 504)).tipo);
  igual("json_invalido", ClienteServicioVoz.traducir(new ErrorApi("x", 502)).tipo);
  igual("red", ClienteServicioVoz.traducir(new ErrorApi("x", 0, "red")).tipo);
  igual("no_desplegado", ClienteServicioVoz.traducir(new ErrorApi("x", 404)).tipo);
  igual("sesion", ClienteServicioVoz.traducir(new ErrorApi("x", 401)).tipo);
  igual(true, new ErrorIA("cuota", "x").desarma);
  igual(false, new ErrorIA("silencio", "x").desarma);
});

// ============================================================ árbitro (CommandController)
function arbitro({ falla = null } = {}) {
  const enviados = [];
  const tareas = [];
  let ahora = 0;
  const real = {
    async enviar(comando) {
      enviados.push(comando.nombre);
      if (falla && comando.nombre !== "DETENER") throw falla;
      return { status: 201, datos: { comando: comando.nombre, codigo: comando.codigo } };
    },
  };
  const c = new CommandController({
    real,
    programar: (fn, ms) => { tareas.push({ fn, ms }); return tareas.length; },
    desprogramar: (id) => { if (id) tareas[id - 1] = null; },
    ahora: () => ahora,
  });
  c.catalogo = CATALOGO;
  return { c, enviados, tareas, avanzar: (ms) => { ahora += ms; }, correr: async () => {
    const pendientes = tareas.splice(0).filter(Boolean);
    for (const t of pendientes) await t.fn();
  } };
}
const hastaPropuesta = (c, datos = json()) => {
  c.iniciarGrabacion();
  c.iniciarInterpretacion();
  return c.recibirPropuesta(datos);
};

await prueba("inicia DESARMADO y no graba sin habilitación explícita", () => {
  const { c } = arbitro();
  igual(ESTADOS.DESARMADO, c.estado);
  igual(false, c.iniciarGrabacion());
});

await prueba("modo real exige sesión y WSS en línea para habilitar", () => {
  const { c } = arbitro();
  c.cambiarModo("real");
  igual(false, c.habilitar({ sesion: false, wss: true }).ok);
  igual(false, c.habilitar({ sesion: true, wss: false }).ok);
  igual(true, c.habilitar({ sesion: true, wss: true }).ok);
});

await prueba("flujo completo modo real: propuesta → confirmar → UNA orden → pulso → DETENER", async () => {
  const { c, enviados, correr } = arbitro();
  c.cambiarModo("real");
  c.habilitar({ sesion: true, wss: true });
  igual(true, hastaPropuesta(c).ok);
  igual(ESTADOS.PROPUESTA, c.estado);
  const id = c.propuesta.id;
  const r = await c.confirmar(id);
  igual(true, r.ok);
  igual("SUBIR_BRAZO", enviados.join());
  igual(ESTADOS.CONFIRMADO, c.estado);
  igual(false, (await c.confirmar(id)).ok, "la misma propuesta no se envía dos veces");
  await correr(); // fin del pulso
  igual("SUBIR_BRAZO,DETENER", enviados.join());
  igual(ESTADOS.LISTO, c.estado);
});

await prueba("modo local (predeterminado): confirmar NO llama a la API", async () => {
  const { c, enviados, correr } = arbitro();
  c.habilitar({ sesion: false, wss: false });
  hastaPropuesta(c);
  igual(true, (await c.confirmar(c.propuesta.id)).ok);
  await correr();
  igual(0, enviados.length);
});

await prueba("propuesta rechazada no deja nada por confirmar", async () => {
  const { c, enviados } = arbitro();
  c.habilitar({});
  igual(false, hastaPropuesta(c, json({ codigo: "VOLAR" })).ok);
  igual(ESTADOS.LISTO, c.estado);
  igual(null, c.propuesta);
  igual(0, enviados.length);
});

await prueba("la propuesta caduca sin confirmar", async () => {
  const { c, avanzar, enviados } = arbitro();
  c.cambiarModo("real");
  c.habilitar({ sesion: true, wss: true });
  hastaPropuesta(c);
  const id = c.propuesta.id;
  avanzar(CONFIG.PROPUESTA_VIGENCIA_MS + 1);
  igual(false, (await c.confirmar(id)).ok);
  igual(0, enviados.length);
});

await prueba("respuesta de IA tardía (después de cancelar) se ignora", () => {
  const { c } = arbitro();
  c.habilitar({});
  c.iniciarGrabacion();
  c.iniciarInterpretacion();
  c.cancelar();
  igual(false, c.recibirPropuesta(json()).ok);
  igual(ESTADOS.LISTO, c.estado);
});

await prueba("error de IA (429, timeout, JSON inválido) → ERROR y desarmado, sin reintento", () => {
  const { c, enviados } = arbitro();
  c.habilitar({});
  c.iniciarGrabacion();
  c.iniciarInterpretacion();
  c.falla("Cuota gratuita agotada");
  igual(ESTADOS.ERROR, c.estado);
  igual(false, c.habilitado);
  igual(false, c.iniciarGrabacion());
  igual(0, enviados.length);
  igual(true, c.habilitar({}).ok, "recuperación manual");
});

await prueba("DETENER directo sin IA: cancela la propuesta, desarma y envía DETENER", async () => {
  const { c, enviados } = arbitro();
  c.cambiarModo("real");
  c.habilitar({ sesion: true, wss: true });
  hastaPropuesta(c);
  const id = c.propuesta.id;
  await c.detener("botón", { conSesion: true });
  igual("DETENER", enviados.join());
  igual(ESTADOS.DESARMADO, c.estado);
  igual(false, (await c.confirmar(id)).ok);
});

await prueba("DETENER durante el pulso cancela el pulso (no hay DETENER doble ni reanudación)", async () => {
  const { c, enviados, correr } = arbitro();
  c.cambiarModo("real");
  c.habilitar({ sesion: true, wss: true });
  hastaPropuesta(c, json({ codigo: "AVANZAR", transcripcion: "avanza" }));
  await c.confirmar(c.propuesta.id);
  await c.detener("botón", { conSesion: true });
  await correr();
  igual("AVANZAR,DETENER", enviados.join());
  igual(ESTADOS.DESARMADO, c.estado);
});

await prueba("respuesta HTTP tardía después de DETENER: se ignora y se reafirma DETENER", async () => {
  let liberar;
  const enviados = [];
  const c = new CommandController({
    real: {
      enviar(comando) {
        enviados.push(comando.nombre);
        if (comando.nombre === "DETENER") return Promise.resolve({ status: 201, datos: {} });
        return new Promise((ok) => { liberar = () => ok({ status: 201, datos: {} }); });
      },
    },
    programar: () => 0, desprogramar: () => {},
  });
  c.catalogo = CATALOGO;
  c.cambiarModo("real");
  c.habilitar({ sesion: true, wss: true });
  hastaPropuesta(c, json({ codigo: "AVANZAR", transcripcion: "avanza" }));
  const envio = c.confirmar(c.propuesta.id);
  await c.detener("botón", { conSesion: true });
  liberar();
  const r = await envio;
  igual("superado", r.motivo);
  igual("AVANZAR,DETENER,DETENER", enviados.join());
  igual(ESTADOS.DESARMADO, c.estado, "no se reanuda");
});

await prueba("fallo REST al enviar → ERROR, desarma e intenta STOP solo si la API respondió", async () => {
  const conRespuesta = arbitro({ falla: new ErrorApi("Conflicto", 409) });
  conRespuesta.c.cambiarModo("real");
  conRespuesta.c.habilitar({ sesion: true, wss: true });
  hastaPropuesta(conRespuesta.c);
  await conRespuesta.c.confirmar(conRespuesta.c.propuesta.id);
  igual(ESTADOS.ERROR, conRespuesta.c.estado);
  igual("SUBIR_BRAZO,DETENER", conRespuesta.enviados.join());

  const sinRed = arbitro({ falla: new ErrorApi("Sin conexión", 0) });
  sinRed.c.cambiarModo("real");
  sinRed.c.habilitar({ sesion: true, wss: true });
  hastaPropuesta(sinRed.c);
  await sinRed.c.confirmar(sinRed.c.propuesta.id);
  igual("SUBIR_BRAZO", sinRed.enviados.join(), "sin red no se insiste");
});

await prueba("pérdida de WSS en modo real → desarma; al volver no reenvía nada", async () => {
  const { c, enviados } = arbitro();
  c.cambiarModo("real");
  c.habilitar({ sesion: true, wss: true });
  hastaPropuesta(c);
  c.perdidaWss();
  igual(ESTADOS.ERROR, c.estado);
  igual(null, c.propuesta);
  igual(0, enviados.length);
});

await prueba("pantalla oculta o cambio de modo → cancela la propuesta y desarma", () => {
  const a = arbitro();
  a.c.habilitar({});
  hastaPropuesta(a.c);
  a.c.paginaOculta();
  igual(ESTADOS.DESARMADO, a.c.estado);
  const b = arbitro();
  b.c.habilitar({});
  hastaPropuesta(b.c);
  b.c.cambiarModo("real");
  igual(ESTADOS.DESARMADO, b.c.estado);
  igual(null, b.c.propuesta);
});

await prueba("comandos de función (LUZ) no generan pulso ni DETENER automático", async () => {
  const { c, enviados, correr } = arbitro();
  c.cambiarModo("real");
  c.habilitar({ sesion: true, wss: true });
  hastaPropuesta(c, json({ codigo: "LUZ", transcripcion: "prende la luz" }));
  await c.confirmar(c.propuesta.id);
  await correr();
  igual("LUZ", enviados.join());
  igual(ESTADOS.LISTO, c.estado);
});

await prueba("tipos del catálogo: desplazamiento, mecanismo, parada y función", () => {
  igual("desplazamiento", tipoDeComando("AVANZAR"));
  igual("mecanismo", tipoDeComando("CABINA_DERECHA"));
  igual("parada", tipoDeComando("DETENER"));
  igual("funcion", tipoDeComando("SONIDO"));
});

// ============================================================ audio
await prueba("WAV: cabecera RIFF/WAVE, PCM 16 bits mono, tamaño correcto", async () => {
  const muestras = new Float32Array(16000).map((_, i) => Math.sin((2 * Math.PI * 440 * i) / 16000) * 0.5);
  const blob = ConvertidorWav.codificar(muestras, 16000);
  igual("audio/wav", blob.type);
  igual(44 + 32000, blob.size);
  const vista = new DataView(await blob.arrayBuffer());
  const texto = (p) => String.fromCharCode(...[0, 1, 2, 3].map((i) => vista.getUint8(p + i)));
  igual("RIFF", texto(0));
  igual("WAVE", texto(8));
  igual(1, vista.getUint16(22, true), "mono");
  igual(16000, vista.getUint32(24, true));
  igual(16, vista.getUint16(34, true), "bits");
  verdad(Math.abs(ConvertidorWav.pico(muestras) - 0.5) < 0.001);
});

await prueba("revisor: silencio, audio corto y más de 2 MB no se envían a la IA", () => {
  const blob = new Blob([new Uint8Array(1000)], { type: "audio/wav" });
  const casos = [
    [new Grabacion({ blob, mime: "audio/wav", duracionMs: 2000, pico: 0.001 }), "silencio"],
    [new Grabacion({ blob, mime: "audio/wav", duracionMs: 100, pico: 0.5 }), "corto"],
    [new Grabacion({ blob: new Blob([new Uint8Array(CONFIG.AUDIO_MAX_BYTES + 1)]), mime: "audio/wav", duracionMs: 2000, pico: 0.5 }), "grande"],
  ];
  for (const [g, tipo] of casos) {
    try {
      RevisorGrabacion.revisar(g);
      throw new Error(`no rechazó ${tipo}`);
    } catch (error) {
      verdad(error instanceof ErrorAudio, error.message);
      igual(tipo, error.tipo);
    }
  }
  igual(true, Boolean(RevisorGrabacion.revisar(new Grabacion({ blob, mime: "audio/wav", duracionMs: 2000, pico: 0.4 }))));
});

// ============================================================ WSS
await prueba("WSS: filtra por vehículo, ignora no-JSON y reintenta con límite", async () => {
  const sockets = [];
  class SocketFalso extends EventTarget {
    readyState = 0;
    constructor(url) { super(); this.url = url; sockets.push(this); }
    close() { this.readyState = 3; }
    emitir(tipo, extra = {}) { this.dispatchEvent(Object.assign(new Event(tipo), extra)); }
  }
  const estados = [];
  const eventos = [];
  const ws = new WsClient({ onEstado: (e) => estados.push(e), onEvento: (e) => eventos.push(e), fabrica: (u) => new SocketFalso(u) });
  ws.conectar(1, "t");
  verdad(sockets[0].url.endsWith("/ws/vehiculos/1?token=t"));
  sockets[0].readyState = 1;
  sockets[0].emitir("open");
  sockets[0].emitir("message", { data: JSON.stringify({ evento: "movimiento", id_vehiculo: 1, codigo: 5 }) });
  sockets[0].emitir("message", { data: JSON.stringify({ evento: "movimiento", id_vehiculo: 2, codigo: 5 }) });
  sockets[0].emitir("message", { data: "no es json" });
  igual(1, eventos.length);
  igual(true, ws.enLinea);
  sockets[0].emitir("close", { code: 4403 });
  igual("desconectado", estados.at(-1), "sin permiso no reintenta");
  ws.cerrar();
});

// ============================================================ pintado
const salida = document.getElementById("resultados");
const total = resultados.length;
const fallos = resultados.filter((r) => !r.ok);
const resumen = document.getElementById("resumen");
resumen.textContent = fallos.length === 0 ? `Todas las pruebas pasaron: ${total} de ${total}.` : `Fallaron ${fallos.length} de ${total} pruebas.`;
resumen.dataset.tono = fallos.length === 0 ? "ok" : "error";
for (const r of resultados) {
  const li = document.createElement("li");
  li.textContent = `${r.ok ? "✔" : "✘"} ${r.nombre}${r.ok ? "" : ` — ${r.error}`}`;
  li.dataset.tono = r.ok ? "ok" : "error";
  salida.append(li);
}
document.title = fallos.length === 0 ? "PRUEBAS OK" : "PRUEBAS FALLAN";
