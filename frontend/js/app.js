// Composición de la práctica 5.3: es la única clase que conoce a todas.
// Voz → AudioManager → (WAV) → ClienteServicioVoz (Gemini/Groq) → ValidadorPropuesta →
// confirmación → CommandController → AdaptadorComandosRest → 21 APIs → evento WSS.

import { CONFIG, nombreLegible } from "./config.js";
import { ApiClient, ErrorApi, TokenStore } from "./api-client.js";
import { WsClient } from "./ws-client.js";
import { AudioManager, ConvertidorWav, ErrorAudio, RevisorGrabacion } from "./audio-manager.js";
import { ClienteServicioVoz, ErrorIA, InterpreteLocal, SelectorInterprete } from "./ai-client.js";
import { AdaptadorComandosRest, CommandController, ESTADOS, PalabraClave } from "./command-controller.js";
import { EscuchaContinua, InterpreteDeEscucha } from "./escucha.js";
import { Calibracion, RepertorioRutinas } from "./rutinas.js";
import { Ui } from "./ui.js";

class Preferencias {
  static #LLAVE = "voz-iot:preferencias";

  static leer() {
    try {
      return JSON.parse(localStorage.getItem(Preferencias.#LLAVE)) || {};
    } catch {
      return {};
    }
  }

  static guardar(cambios) {
    try {
      localStorage.setItem(Preferencias.#LLAVE, JSON.stringify({ ...Preferencias.leer(), ...cambios }));
    } catch {
      // sin almacenamiento: solo dura esta carga
    }
  }
}

class App {
  #ui = new Ui();
  #api = new ApiClient();
  #ws;
  #audio;
  #voz;
  #selector;
  #control;
  #catalogo = [];
  #idVehiculo = CONFIG.VEHICLE_ID_POR_DEFECTO;
  #proveedor;
  #vozUrl;
  #abortIA = null;
  #pendienteWss = null;      // { codigo, id_comando, t0, temporizador }
  #wssEnLinea = false;
  #relojVigencia = null;
  #escucha;
  #decisor = new InterpreteDeEscucha();
  #local = new InterpreteLocal();
  #rutinas = new RepertorioRutinas();
  // Lo pidió la usuaria: el control por voz se prende solo al iniciar sesión y no se apaga
  // hasta que ella lo apague con el interruptor (ver #mantenerEncendido)
  #quiereVoz = true;
  #quiereEscucha = true;
  #reencendido = null;

  constructor() {
    const prefs = Preferencias.leer();
    this.#proveedor = CONFIG.PROVEEDORES.some((p) => p.valor === prefs.proveedor) ? prefs.proveedor : CONFIG.PROVEEDOR_POR_DEFECTO;
    this.#vozUrl = prefs.vozUrl || CONFIG.VOZ_URL_POR_DEFECTO;
    this.#quiereVoz = prefs.vozEncendida !== false;
    this.#quiereEscucha = prefs.escucha !== false;
    if (prefs.giro90 !== undefined) Calibracion.fijar(prefs.giro90);

    this.#ws = new WsClient({ onEstado: (e, d) => this.#alEstadoWs(e, d), onEvento: (e) => this.#alEventoWs(e) });
    this.#audio = new AudioManager({ onNivel: (onda) => this.#ui.onda(onda), onTiempo: (ms) => this.#ui.tiempo(ms) });
    this.#voz = new ClienteServicioVoz({ obtenerBase: () => this.#vozUrl, obtenerToken: () => this.#api.token });
    this.#selector = new SelectorInterprete({ remoto: this.#voz, local: this.#local });
    this.#escucha = new EscuchaContinua({
      onFrase: (texto) => this.#alOirFrase(texto),
      onIgnorada: (texto) => this.#ui.escuchaEstado(`Oído sin «${CONFIG.PALABRA_CLAVE}» (ignorado): «${texto}»`),
      onEstado: (estado, detalle) => this.#alEstadoEscucha(estado, detalle),
    });
    this.#control = new CommandController({
      real: new AdaptadorComandosRest(this.#api, () => this.#idVehiculo),
      onCambio: (s) => this.#pintar(s),
      onRegistro: (tipo, texto) => this.#ui.registro(tipo, texto),
    });
  }

  async iniciar() {
    this.#ui.enlazar({
      login: (c, p) => this.#login(c, p),
      salir: () => this.#salir(),
      vehiculo: (id) => this.#cargarVehiculo(id),
      proveedor: (p) => this.#cambiarProveedor(p),
      modo: (m) => {
        this.#control.cambiarModo(m);
        Preferencias.guardar({ modo: m });
        this.#mantenerEncendido();
      },
      habilitar: (on) => this.#habilitar(on),
      escucha: (on) => this.#alternarEscucha(on),
      grabar: () => this.#grabar(),
      finalizar: () => this.#audio.finalizar(),
      cancelar: () => this.#cancelar(),
      confirmar: () => this.#confirmar(),
      texto: (t) => this.#interpretarTexto(t),
      detener: (fuente) => this.#detener(fuente),
      vozUrl: (url) => this.#guardarVozUrl(url),
      giro90: (ms) => this.#guardarGiro90(ms),
      reconectar: () => this.#ws.reconectar(),
    });
    this.#ui.llenarProveedores(CONFIG.PROVEEDORES, this.#proveedor);
    this.#ui.vozUrl(this.#vozUrl);
    this.#ui.giro90(Calibracion.msPor90);
    this.#ui.onda(new Float32Array(0));
    if (["local", "real"].includes(Preferencias.leer().modo)) this.#control.cambiarModo(Preferencias.leer().modo);
    this.#pintar(this.#control.instantanea());
    await this.#cargarRutinas();

    if (!EscuchaContinua.disponible()) {
      this.#ui.escuchaEstado("Este navegador no tiene reconocimiento continuo (usa Chrome o Edge)", "aviso");
    }
    if (!AudioManager.disponible()) {
      const motivo = globalThis.isSecureContext ? "Este navegador no puede grabar" : "Sin HTTPS no hay micrófono";
      this.#ui.abrirTextoPrueba(`${motivo}: usa el texto de prueba`);
      this.#ui.registro("aviso", `${motivo}. Se ofrece la entrada de texto de PRUEBA.`);
    } else {
      this.#ui.registro("info", `Micrófono disponible · formato de grabación: ${AudioManager.mimeCompatible() || "predeterminado"} → WAV 16 kHz`);
    }

    document.addEventListener("visibilitychange", () => {
      if (document.hidden) this.#alOcultar();
      else this.#mantenerEncendido();
    });
    window.addEventListener("pagehide", () => this.#alOcultar());

    this.#revisarIndicadores();
    setInterval(() => this.#revisarIndicadores(), CONFIG.INDICADORES_CADA_MS);

    const token = TokenStore.leer();
    if (token) {
      this.#api.token = token;
      await this.#cargarSesion();
    } else {
      this.#ui.registro("info", "Inicia sesión con tu cuenta de la API para cargar tu vehículo y su catálogo real.");
    }
  }

  // ================================================================== sesión
  async #login(correo, contrasena) {
    if (!correo || !contrasena) return;
    this.#ui.ocupadoLogin(true);
    try {
      const datos = await this.#api.login(correo, contrasena);
      if (!datos?.token) throw new ErrorApi("La API no devolvió token");
      this.#api.token = datos.token;
      TokenStore.guardar(datos.token);
      this.#ui.registro("info", "Sesión iniciada");
      await this.#cargarSesion();
    } catch (error) {
      this.#ui.registro("error", `No se pudo iniciar sesión: ${error.message}`);
    } finally {
      this.#ui.ocupadoLogin(false);
    }
  }

  async #cargarSesion() {
    try {
      const yo = await this.#api.yo();
      this.#ui.mostrarSesion(yo);
      let vehiculos = await this.#api.misVehiculos().catch(() => []);
      if (!vehiculos.length && yo.id_vehiculo_invitado) vehiculos = [{ id_vehiculo: yo.id_vehiculo_invitado, nombre: "Prueba de invitado" }];
      if (!vehiculos.length) vehiculos = [{ id_vehiculo: CONFIG.VEHICLE_ID_POR_DEFECTO, nombre: "Vehículo de prueba" }];
      const guardado = Preferencias.leer().idVehiculo;
      const elegido = vehiculos.some((v) => v.id_vehiculo === guardado) ? guardado : vehiculos[0].id_vehiculo;
      this.#ui.llenarVehiculos(vehiculos, elegido);
      await this.#cargarVehiculo(elegido);
    } catch (error) {
      if (error.status === 401) {
        TokenStore.borrar();
        this.#api.token = "";
        this.#ui.mostrarSesion(null);
        this.#ui.registro("aviso", "La sesión venció: vuelve a iniciar sesión");
      } else {
        this.#ui.registro("error", `No se pudo cargar la sesión: ${error.message}`);
      }
    }
  }

  async #cargarVehiculo(id) {
    this.#control.desarmar("Cambio de vehículo");
    this.#idVehiculo = id;
    Preferencias.guardar({ idVehiculo: id });
    try {
      // La luz no funciona en el carrito: no se ofrece por voz (ni se muestra)
      this.#catalogo = (await this.#api.catalogo(id)).filter((c) => !CONFIG.COMANDOS_SIN_VOZ.includes(c.nombre));
      this.#control.catalogo = this.#catalogo;
      this.#ui.catalogo(this.#catalogo, `· vehículo ${id} · GET /vehiculos/${id}/comandos`);
      this.#mostrarRutinas();
      const detener = this.#catalogo.find((c) => c.nombre === CONFIG.COMANDO_DETENER);
      this.#ui.registro("info", `Catálogo real del vehículo ${id}: ${this.#catalogo.length} comandos · DETENER = ${detener?.codigo ?? "no existe"}`);
      this.#ws.conectar(id, this.#api.token);
      this.#mantenerEncendido();
    } catch (error) {
      this.#catalogo = [];
      this.#control.catalogo = [];
      this.#ui.catalogo([]);
      this.#mostrarRutinas();
      this.#ui.registro("error", `No se pudo leer el catálogo del vehículo ${id}: ${error.message}`);
    }
    this.#pintar(this.#control.instantanea());
  }

  async #salir() {
    if (this.#escucha.activa) this.#escucha.detener();
    await this.#detener("cierre de sesión");
    this.#ws.cerrar();
    try {
      await this.#api.logout();
    } catch {
      // aunque falle, el token se borra de la pestaña
    }
    TokenStore.borrar();
    this.#api.token = "";
    this.#catalogo = [];
    this.#control.catalogo = [];
    this.#ui.catalogo([]);
    this.#mostrarRutinas();
    this.#ui.mostrarSesion(null);
    this.#ui.registro("info", "Sesión cerrada");
    this.#pintar(this.#control.instantanea());
  }

  // ================================================================== voz
  #habilitar(encender) {
    this.#quiereVoz = encender;
    Preferencias.guardar({ vozEncendida: encender });
    if (encender) {
      const r = this.#control.habilitar({ sesion: this.#api.conSesion, wss: this.#ws.enLinea });
      if (!r.ok) this.#pintar(this.#control.instantanea());
    } else {
      this.#control.desarmar("Deshabilitado por la persona");
    }
  }

  #cambiarProveedor(proveedor) {
    this.#proveedor = proveedor;
    Preferencias.guardar({ proveedor });
    this.#abortIA?.abort();
    this.#abortIA = null;
    if (this.#audio.grabando) this.#audio.cancelar();
    this.#control.cancelar("Cambio de proveedor: propuesta cancelada");
    if (proveedor === "local") {
      this.#ui.abrirTextoPrueba("Reglas locales: solo texto de prueba");
      this.#ui.indicador("ia", "aviso", "Local (sin IA)");
    } else {
      this.#revisarIndicadores();
    }
    this.#pintar(this.#control.instantanea());
  }

  /** Grabar con el botón: si la escucha continua está prendida se pausa (el micrófono no se
   *  comparte bien) y vuelve sola al terminar. */
  async #grabar() {
    if (!this.#control.puedeGrabar()) return;
    const pausada = this.#escucha.activa;
    if (pausada) this.#escucha.detener();
    try {
      await this.#grabarConBoton();
    } finally {
      if (pausada) this.#mantenerEncendido();
    }
  }

  async #grabarConBoton() {
    if (!this.#control.iniciarGrabacion()) return;
    this.#ui.limpiarEtapas();
    let grabacion;
    try {
      grabacion = await this.#audio.iniciar();
    } catch (error) {
      const motivo = error instanceof ErrorAudio ? error.message : "No se pudo grabar";
      this.#control.cancelar(motivo);
      if (error?.tipo === "permiso" || error?.tipo === "sin_microfono" || error?.tipo === "no_soportado") {
        this.#ui.abrirTextoPrueba(`${motivo}: usa el texto de prueba`);
      }
      this.#ui.registro("aviso", `${motivo}`);
      return;
    }
    if (!grabacion || this.#control.estado !== ESTADOS.GRABANDO) return; // cancelado o DETENER

    let paraEnviar = grabacion;
    try {
      paraEnviar = await ConvertidorWav.convertir(grabacion.blob);
    } catch {
      this.#ui.registro("aviso", `No se pudo convertir a WAV; se envía ${grabacion.mime}`);
    }
    try {
      RevisorGrabacion.revisar(paraEnviar);
    } catch (error) {
      this.#ui.etapa("transcripcion", "rechazo", error.message);
      this.#control.cancelar(`${error.message} (no se gastó cuota)`);
      return;
    }
    if (!this.#control.iniciarInterpretacion()) return;
    this.#ui.registro("info", `Audio: ${(paraEnviar.duracionMs / 1000).toFixed(1)} s · ${Math.round(paraEnviar.blob.size / 1024)} KB · ${paraEnviar.mime} → ${this.#proveedor}`);
    await this.#interpretar({ grabacion: paraEnviar });
  }

  async #interpretarTexto(texto) {
    if (this.#control.estado !== ESTADOS.LISTO) return;
    this.#ui.limpiarEtapas();
    this.#control.iniciarInterpretacion();
    this.#ui.registro("info", `[TEXTO DE PRUEBA, no es voz] «${texto}» → ${this.#proveedor}`);
    await this.#interpretar({ texto, origen: "prueba" });
  }

  async #interpretar({ grabacion, texto, origen = grabacion ? "audio" : "prueba" }) {
    const etiqueta = { prueba: " (texto de prueba)", escucha: " (escucha continua)", audio: "" }[origen];
    this.#abortIA?.abort();
    const abortar = new AbortController();
    this.#abortIA = abortar;
    this.#ui.etapa("transcripcion", "espera", grabacion ? "Transcribiendo…" : `«${texto}»${etiqueta}`);
    this.#ui.etapa("propuesta", "espera", "Esperando a la IA…");
    const inicio = performance.now();
    let datos;
    try {
      datos = await this.#selector.para(this.#proveedor).interpretar({
        grabacion, texto, proveedor: this.#proveedor, idVehiculo: this.#idVehiculo, catalogo: this.#catalogo, signal: abortar.signal,
      });
    } catch (error) {
      if (abortar.signal.aborted || error?.tipo === "cancelado") return;
      this.#alFallarIA(error instanceof ErrorIA ? error : new ErrorIA("red", error?.message || "Error de IA"));
      return;
    } finally {
      if (this.#abortIA === abortar) this.#abortIA = null;
    }
    if (abortar.signal.aborted) return;
    const total = Math.round(performance.now() - inicio);

    this.#mostrarTranscripcion(datos?.transcripcion, etiqueta);
    this.#ui.json(datos);
    if (this.#proveedor !== "local") this.#ui.indicador("ia", "ok", "En línea");

    const r = this.#control.recibirPropuesta(datos);
    const latencias = `IA ${datos?.latencia_ms ?? "?"} ms · total ${total} ms · ${datos?.proveedor ?? this.#proveedor}${datos?.modelo ? ` (${datos.modelo})` : ""}`;
    if (r.ok) {
      const p = this.#control.propuesta;
      this.#ui.etapa("propuesta", "espera", p.rutina
        ? `${p.rutina.improvisada ? "La IA armó" : "Rutina"} «${p.rutina.titulo}» → ${p.rutina.describir()} · ${(p.duracionMs / 1000).toFixed(1)} s + DETENER · ${latencias}`
        : `${nombreLegible(p.comando.nombre)} → código real ${p.comando.codigo} (${p.comando.nombre}) · ${p.tipo} · ${p.duracionMs} ms · ${latencias}`);
      this.#ui.registro("info", `Latencia: ${latencias}`);
      this.#ui.enfocarConfirmar();
      this.#iniciarRelojVigencia();
    } else if (r.motivo !== "tardía") {
      this.#ui.etapa("propuesta", "rechazo", `Rechazada, sin movimiento: ${r.motivo} · ${latencias}`);
    }
  }

  /** Lo que se oyó y, aparte, la orden (lo dicho después de la palabra clave). */
  #mostrarTranscripcion(transcripcion, sufijo) {
    if (!transcripcion) {
      this.#ui.etapa("transcripcion", "rechazo", "Sin voz reconocida");
      return;
    }
    const { orden, motivo } = new PalabraClave().separar(transcripcion);
    if (orden === null) this.#ui.etapa("transcripcion", "rechazo", `«${transcripcion}»${sufijo} · ${motivo}`);
    else this.#ui.etapa("transcripcion", "ok", `«${transcripcion}»${sufijo} → orden: «${orden}»`);
  }

  #alFallarIA(error) {
    const etiquetas = {
      cuota: "Cuota gratuita agotada (429): no se activan pagos; espera o cambia de proveedor",
      limite: "Demasiadas interpretaciones por minuto (429)",
      timeout: "La IA no respondió a tiempo",
      json_invalido: "La IA respondió un JSON inválido",
      sesion: "Sesión vencida",
      no_desplegado: "El servicio de voz no está publicado en esa URL",
      red: "Sin conexión con el servicio de voz",
    };
    const texto = `${etiquetas[error.tipo] ?? "Error de IA"}: ${error.message}`;
    this.#ui.etapa("propuesta", "error", texto);
    if (["red", "no_desplegado"].includes(error.tipo)) this.#ui.indicador("ia", "error", "Sin conexión");
    else if (["cuota", "limite"].includes(error.tipo)) this.#ui.indicador("ia", "aviso", "Cuota agotada");
    if (error.desarma) this.#control.falla(texto);
    else this.#control.cancelar(texto);
  }

  #cancelar() {
    this.#abortIA?.abort();
    this.#abortIA = null;
    if (this.#audio.grabando) this.#audio.cancelar();
    this.#control.cancelar("Cancelado por la persona");
    this.#ui.etapa("propuesta", "rechazo", "Cancelada: no se envió nada");
  }

  // ================================================================== confirmar y enviar
  async #confirmar() {
    const propuesta = this.#control.propuesta;
    if (!propuesta) return;
    const real = this.#control.modo === "real";
    if (propuesta.rutina) return this.#confirmarRutina(propuesta, real);
    this.#ui.etapa("propuesta", "ok", `Confirmada: ${propuesta.comando.nombre} (${propuesta.comando.codigo})`);
    this.#ui.etapa("http", "espera", real ? `POST /vehiculos/${this.#idVehiculo}/movimientos { codigo: ${propuesta.comando.codigo} }…` : "Modo local: no se envía");
    this.#ui.etapa("wss", real ? "espera" : "vacio", real ? "Esperando el evento…" : "No aplica en modo local");
    const t0 = performance.now();
    const r = await this.#control.confirmar(propuesta.id);
    const ms = Math.round(performance.now() - t0);
    if (!r.ok) {
      if (r.motivo !== "superado") this.#ui.etapa("http", "error", `No enviado: ${r.error?.message ?? r.motivo}`);
      return;
    }
    if (!real) {
      this.#ui.etapa("http", "ok", `Simulado (modo local) · nada salió a la red · ${ms} ms`);
      return;
    }
    const d = r.datos ?? {};
    this.#ui.etapa("http", "ok", `HTTP ${r.status} · ${d.mensaje ?? "aceptado"} · ${d.comando ?? propuesta.comando.nombre} (${d.codigo ?? propuesta.comando.codigo}) · id_comando ${d.id_comando ?? "?"} · ${ms} ms`);
    this.#esperarWss({ codigo: propuesta.comando.codigo, idComando: d.id_comando, timestamp: d.timestamp, t0: performance.now() });
  }

  /** Una confirmación, varios pasos: el progreso sale en el registro y en la etapa HTTP. */
  async #confirmarRutina(propuesta, real) {
    const { rutina } = propuesta;
    this.#ui.etapa("propuesta", "ok", `Confirmado «${rutina.titulo}»: ${rutina.pasos.length} pasos (di «${CONFIG.PALABRA_CLAVE}, alto» para cortarla)`);
    this.#ui.etapa("http", "espera", real ? `POST /vehiculos/${this.#idVehiculo}/movimientos × ${rutina.pasos.length} pasos…` : "Modo local: no se envía");
    this.#ui.etapa("wss", real ? "espera" : "vacio", real ? "Un evento por paso (ver registro)" : "No aplica en modo local");
    const t0 = performance.now();
    const r = await this.#control.confirmar(propuesta.id);
    const ms = Math.round(performance.now() - t0);
    const hechos = r.pasos?.length ?? 0;
    if (!r.ok) {
      const estado = r.motivo === "detenida" || r.motivo === "superado" ? "rechazo" : "error";
      this.#ui.etapa("http", estado, `Rutina cortada en ${hechos}/${rutina.pasos.length} pasos: ${r.error?.message ?? r.motivo}`);
      if (real) this.#ui.etapa("wss", "vacio", "Rutina cortada");
      return;
    }
    this.#ui.etapa("http", "ok", `${real ? "Rutina enviada" : "Rutina simulada (nada salió a la red)"}: ${hechos} pasos + DETENER · ${ms} ms`);
    if (real) this.#ui.etapa("wss", "ok", "Eventos de cada paso en el registro");
  }

  async #cargarRutinas() {
    this.#rutinas = await RepertorioRutinas.cargar({ alAviso: (t) => this.#ui.registro("aviso", t) });
    this.#control.rutinas = this.#rutinas;
    this.#local.rutinas = this.#rutinas;
    this.#mostrarRutinas();
  }

  /** Solo las rutinas que el catálogo real permite (sin catálogo se listan todas como referencia). */
  #mostrarRutinas() {
    const disponibles = this.#catalogo.length ? this.#rutinas.para(this.#catalogo).lista : [];
    this.#ui.rutinas(this.#rutinas.lista, new Set(disponibles.map((r) => r.nombre)), this.#catalogo.length > 0);
  }

  #esperarWss(pendiente) {
    clearTimeout(this.#pendienteWss?.temporizador);
    pendiente.temporizador = setTimeout(() => {
      if (this.#pendienteWss !== pendiente) return;
      this.#pendienteWss = null;
      this.#ui.etapa("wss", "error", `No llegó el evento en ${CONFIG.CORRELACION_WS_MS / 1000} s (¿WSS desconectado?)`);
      this.#ui.registro("aviso", "Discrepancia: la API aceptó pero no llegó el evento WSS a tiempo");
    }, CONFIG.CORRELACION_WS_MS);
    this.#pendienteWss = pendiente;
  }

  async #detener(fuente) {
    this.#abortIA?.abort();
    this.#abortIA = null;
    if (this.#audio.grabando) this.#audio.cancelar();
    this.#detenerRelojVigencia();
    const conSesion = this.#api.conSesion && this.#catalogo.length > 0;
    this.#ui.etapa("http", "espera", conSesion ? "DETENER directo (sin IA)…" : "DETENER simulado (sin sesión)");
    const r = await this.#control.detener(fuente, { conSesion });
    if (conSesion) this.#ui.etapa("http", r.ok ? "ok" : "error", r.ok ? "DETENER aceptado por la API" : "DETENER falló (revisa la conexión)");
  }

  // ================================================================== WSS
  #alEstadoWs(estado, detalle) {
    const textos = { en_linea: ["ok", "En línea"], conectando: ["aviso", "Conectando"], reconectando: ["aviso", "Reconectando"], desconectado: ["error", "Desconectado"] };
    const [tipo, texto] = textos[estado] ?? ["sin_verificar", estado];
    this.#ui.indicador("wss", tipo, texto);
    const antes = this.#wssEnLinea;
    this.#wssEnLinea = estado === "en_linea";
    if (estado === "en_linea" && !antes) {
      this.#ui.registro("wss", `WSS abierto: /ws/vehiculos/${this.#idVehiculo}`);
      this.#mantenerEncendido();
    }
    if (antes && !this.#wssEnLinea) {
      this.#ui.registro("aviso", `WSS ${texto.toLowerCase()}${detalle ? `: ${detalle}` : ""}`);
      this.#control.perdidaWss();
    } else if (detalle) {
      this.#ui.registro("aviso", `WSS: ${detalle}`);
    }
  }

  #alEventoWs(e) {
    if (e.evento === "pong") return;
    const hora = e.timestamp ? new Date(e.timestamp).toLocaleTimeString("es-MX", { hour12: false }) : "—";
    const resumen = `${e.evento} · ${e.comando ?? "—"} (${e.codigo ?? "—"}) · vehículo ${e.id_vehiculo ?? "—"}${e.origen ? ` · origen ${e.origen}` : ""} · ${hora}`;
    this.#ui.registro("wss", `Evento WSS: ${resumen}`);
    if (e.evento === "estado_actual") return;

    const pendiente = this.#pendienteWss;
    if (e.evento === "movimiento" && pendiente && e.codigo === pendiente.codigo) {
      clearTimeout(pendiente.temporizador);
      this.#pendienteWss = null;
      const ms = Math.round(performance.now() - pendiente.t0);
      const diferencias = [];
      if (e.id_vehiculo !== this.#idVehiculo) diferencias.push("vehículo");
      if (pendiente.idComando !== undefined && e.id_comando !== undefined && e.id_comando !== pendiente.idComando) diferencias.push("id_comando");
      if (pendiente.timestamp && e.timestamp && pendiente.timestamp !== e.timestamp) diferencias.push("hora");
      this.#ui.etapa("wss", diferencias.length ? "rechazo" : "ok",
        `${e.comando} (${e.codigo}) · vehículo ${e.id_vehiculo} · id_comando ${e.id_comando ?? "—"} · ${hora} · +${ms} ms después del HTTP` +
        (diferencias.length ? ` · discrepancia en ${diferencias.join(", ")}` : " · coincide con la respuesta HTTP"));
      if (diferencias.length) this.#ui.registro("aviso", `Discrepancia HTTP↔WSS en: ${diferencias.join(", ")}`);
    }
  }

  // ================================================================== indicadores
  async #revisarIndicadores() {
    try {
      await this.#api.servicio();
      this.#ui.indicador("api", "ok", "En línea");
    } catch {
      this.#ui.indicador("api", "error", "Sin conexión");
    }
    try {
      const salud = await this.#api.salud();
      this.#ui.indicador("rds", "ok", typeof salud?.mensaje === "string" && /correcta/i.test(salud.mensaje) ? "Conectada" : "Responde");
    } catch (error) {
      if (error.status === 503) this.#ui.indicador("rds", "error", "Sin conexión");
      else this.#ui.indicador("rds", "sin_verificar", "Sin verificar");
    }
    if (this.#proveedor === "local") {
      this.#ui.indicador("ia", "aviso", "Local (sin IA)");
      return;
    }
    const ia = await this.#voz.comprobar();
    const textos = { en_linea: ["ok", "En línea"], no_desplegado: ["error", "No desplegado"], sin_conexion: ["error", "Sin conexión"] };
    this.#ui.indicador("ia", ...textos[ia]);
  }

  /** Calibración: cuánto tarda el carrito en girar 90°. Cambia cómo se convierten los grados a tiempo. */
  #guardarGiro90(ms) {
    if (!Calibracion.fijar(ms)) {
      this.#ui.registro("error", `El tiempo de giro debe estar entre ${CONFIG.GIRO_90_MS_MIN} y ${CONFIG.GIRO_90_MS_MAX} ms`);
      this.#ui.giro90(Calibracion.msPor90);
      return;
    }
    Preferencias.guardar({ giro90: Calibracion.msPor90 });
    this.#ui.registro("info", `Giro de 90° = ${Calibracion.msPor90} ms (cuadrado, triángulo y giros en grados usan este tiempo)`);
    this.#mostrarRutinas();
  }

  #guardarVozUrl(url) {
    try {
      const u = new URL(url);
      const local = ["127.0.0.1", "localhost"].includes(u.hostname);
      if (u.protocol !== "https:" && !local) {
        this.#ui.registro("error", "La URL del servicio de voz debe ser HTTPS (o 127.0.0.1 para pruebas)");
        return;
      }
      this.#vozUrl = u.origin;
      Preferencias.guardar({ vozUrl: this.#vozUrl });
      this.#ui.vozUrl(this.#vozUrl);
      this.#ui.registro("info", `Servicio de voz: ${this.#vozUrl}`);
      this.#revisarIndicadores();
    } catch {
      this.#ui.registro("error", "URL no válida");
    }
  }

  // ================================================================== varios
  // ================================================================== escucha continua
  #alternarEscucha(encender) {
    this.#quiereEscucha = encender;
    Preferencias.guardar({ escucha: encender });
    if (encender && !this.#escucha.activa) {
      if (!EscuchaContinua.disponible()) {
        this.#ui.registro("aviso", "Este navegador no tiene reconocimiento de voz continuo (usa Chrome o Edge)");
      } else if (this.#escucha.iniciar()) {
        this.#ui.registro("info", `Escucha continua encendida: solo se atiende lo dicho después de «${CONFIG.PALABRA_CLAVE}»`);
      }
    } else if (!encender && this.#escucha.activa) {
      this.#escucha.detener();
      this.#ui.registro("info", "Escucha continua apagada");
    }
    this.#pintar(this.#control.instantanea());
  }

  #alEstadoEscucha(estado, detalle) {
    if (estado === "escuchando") this.#ui.escuchaEstado(`Escuchando… di «${CONFIG.PALABRA_CLAVE}, …»`, "ok");
    else if (estado === "apagada") this.#ui.escuchaEstado("Escucha apagada");
    else {
      this.#quiereEscucha = false;  // sin permiso o sin micrófono: no se reintenta sola
      this.#ui.escuchaEstado(detalle || "Error de reconocimiento", "error");
      this.#ui.registro("error", `Escucha continua detenida: ${detalle}`);
    }
    this.#pintar(this.#control.instantanea());
  }

  /** Frase con la palabra clave: DETENER sin IA, confirmar/cancelar por voz o interpretar la orden. */
  async #alOirFrase(texto) {
    const d = this.#decisor.decidir(texto, this.#control.estado);
    this.#ui.registro("info", `[ESCUCHA] «${texto}» → ${d.accion}${d.orden ? ` («${d.orden}»)` : ""}`);
    switch (d.accion) {
      case "detener":
        this.#ui.escuchaEstado(`«${texto}» → DETENER directo (sin IA)`, "aviso");
        await this.#detener("voz «alto»");
        break;
      case "confirmar":
        this.#ui.escuchaEstado(`«${texto}» → confirmar`, "ok");
        await this.#confirmar();
        break;
      case "cancelar":
        this.#ui.escuchaEstado(`«${texto}» → cancelar`, "aviso");
        this.#cancelar();
        break;
      case "reemplazar":
        this.#control.cancelar("Otra orden: la propuesta anterior se descartó sin enviar nada");
      // falls through
      case "interpretar":
        this.#ui.escuchaEstado(`«${texto}» → orden «${d.orden}» a ${this.#proveedor}`, "ok");
        this.#ui.limpiarEtapas();
        if (!this.#control.iniciarInterpretacion()) return;
        await this.#interpretar({ texto: d.texto, origen: "escucha" });
        break;
      default:
        this.#ui.escuchaEstado(`«${texto}» · ${d.motivo}`, "aviso");
    }
  }

  #alOcultar() {
    if (this.#escucha.activa) {
      this.#escucha.detener();
      this.#ui.registro("aviso", "Pantalla oculta: escucha continua apagada");
    }
    this.#abortIA?.abort();
    this.#abortIA = null;
    if (this.#audio.grabando) this.#audio.cancelar();
    this.#control.paginaOculta();
  }

  /**
   * Deja el control por voz prendido (y la escucha continua, si la persona la quiere):
   * al iniciar sesión, al cambiar de carrito o de modo, al volver a la pestaña, al reabrirse el
   * WSS y poco después de un fallo pasajero. Solo vuelve a LISTO: nunca reenvía órdenes ni
   * confirma nada. Se queda apagado únicamente si la persona apaga el interruptor.
   */
  #mantenerEncendido() {
    clearTimeout(this.#reencendido);
    this.#reencendido = null;
    if (!this.#quiereVoz || document.hidden || !this.#api.conSesion || !this.#catalogo.length) return;
    const estado = this.#control.estado;
    if (estado === ESTADOS.DESARMADO || estado === ESTADOS.ERROR) {
      if (this.#control.modo === "real" && !this.#ws.enLinea) return;  // se intenta otra vez al abrir el WSS
      this.#control.habilitar({ sesion: this.#api.conSesion, wss: this.#ws.enLinea });
    }
    if (this.#quiereEscucha && EscuchaContinua.disponible() && !this.#escucha.activa && this.#control.habilitado) {
      if (this.#escucha.iniciar()) this.#ui.registro("info", `Escucha continua encendida: solo se atiende lo dicho después de «${CONFIG.PALABRA_CLAVE}»`);
    }
    this.#pintar(this.#control.instantanea());
  }

  #iniciarRelojVigencia() {
    this.#detenerRelojVigencia();
    const paso = () => {
      const p = this.#control.propuesta;
      if (!p || this.#control.estado !== ESTADOS.PROPUESTA) {
        this.#detenerRelojVigencia();
        return;
      }
      this.#ui.vigencia(Math.max(0, Math.ceil((p.vence - Date.now()) / 1000)));
    };
    paso();
    this.#relojVigencia = setInterval(paso, 250);
  }

  #detenerRelojVigencia() {
    clearInterval(this.#relojVigencia);
    this.#relojVigencia = null;
    this.#ui.vigencia(0);
  }

  #pintar(s) {
    const proveedor = CONFIG.PROVEEDORES.find((p) => p.valor === this.#proveedor);
    this.#ui.estado(s, {
      catalogo: this.#catalogo.length > 0,
      microfono: AudioManager.disponible(),
      audioProveedor: Boolean(proveedor?.audio),
      sesion: this.#api.conSesion,
      escucha: this.#escucha.activa,
      escuchaDisponible: EscuchaContinua.disponible(),
    });
    if (s.estado !== ESTADOS.PROPUESTA) this.#detenerRelojVigencia();
    if (this.#quiereVoz && !this.#reencendido && [ESTADOS.DESARMADO, ESTADOS.ERROR].includes(s.estado)) {
      this.#reencendido = setTimeout(() => this.#mantenerEncendido(), 1500);
    }
  }
}

const app = new App();
app.iniciar();
