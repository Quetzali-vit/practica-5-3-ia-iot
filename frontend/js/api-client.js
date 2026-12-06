// Cliente REST de las 21 APIs existentes (mismo contrato que CONTROL 4.x y 5.2).
// GET solo consulta; el comando se envía con POST /vehiculos/{id}/movimientos y JSON.

import { CONFIG } from "./config.js";

export class ErrorApi extends Error {
  /** @param {string} mensaje @param {number} status 0 = sin conexión o timeout */
  constructor(mensaje, status = 0, tipo = "") {
    super(mensaje);
    this.name = "ErrorApi";
    this.status = status;
    this.tipo = tipo;
  }

  /** true si el servidor respondió (la API sigue accesible aunque haya rechazado). */
  get hayRespuesta() {
    return this.status > 0;
  }
}

/** Token de la sesión solo en la pestaña (sessionStorage). La contraseña nunca se guarda. */
export class TokenStore {
  static #LLAVE = "voz-iot:token";

  static leer() {
    try {
      return sessionStorage.getItem(TokenStore.#LLAVE) || "";
    } catch {
      return "";
    }
  }

  static guardar(token) {
    try {
      sessionStorage.setItem(TokenStore.#LLAVE, token);
    } catch {
      // sin almacenamiento la sesión dura solo esta carga
    }
  }

  static borrar() {
    try {
      sessionStorage.removeItem(TokenStore.#LLAVE);
    } catch {
      // nada que borrar
    }
  }
}

/** Fetch con timeout y errores uniformes. Lo comparten la API y el servicio de voz. */
export class Http {
  /**
   * @returns {Promise<{status: number, datos: any}>}
   */
  static async solicitar(url, { metodo = "GET", json, formData, token = "", timeoutMs = CONFIG.HTTP_TIMEOUT_MS, signal } = {}) {
    const encabezados = { Accept: "application/json" };
    if (json !== undefined) encabezados["Content-Type"] = "application/json";
    // Con FormData NO se pone Content-Type: el navegador agrega el boundary
    if (token) encabezados.Authorization = `Bearer ${token}`;

    const control = new AbortController();
    const temporizador = setTimeout(() => control.abort("timeout"), timeoutMs);
    const alCancelar = () => control.abort("cancelado");
    signal?.addEventListener("abort", alCancelar, { once: true });

    let respuesta;
    try {
      respuesta = await fetch(url, {
        method: metodo,
        headers: encabezados,
        body: formData ?? (json === undefined ? undefined : JSON.stringify(json)),
        signal: control.signal,
        cache: "no-store",
      });
    } catch {
      if (control.signal.reason === "cancelado") throw new ErrorApi("Solicitud cancelada", 0, "cancelado");
      if (control.signal.reason === "timeout") throw new ErrorApi("No respondió a tiempo", 0, "timeout");
      throw new ErrorApi("Sin conexión", 0, "red");
    } finally {
      clearTimeout(temporizador);
      signal?.removeEventListener("abort", alCancelar);
    }

    const texto = await respuesta.text();
    let datos = null;
    if (texto) {
      try {
        datos = JSON.parse(texto);
      } catch {
        throw new ErrorApi("La respuesta no es JSON", respuesta.status, "json_invalido");
      }
    }
    if (!respuesta.ok) {
      const detalle = typeof datos?.detail === "string" ? datos.detail : `HTTP ${respuesta.status}`;
      throw new ErrorApi(detalle, respuesta.status, typeof datos?.tipo === "string" ? datos.tipo : "");
    }
    return { status: respuesta.status, datos };
  }
}

export class ApiClient {
  #base;
  #token = "";

  constructor({ baseUrl = CONFIG.API_BASE_URL } = {}) {
    this.#base = baseUrl;
  }

  set token(valor) {
    this.#token = valor || "";
  }

  get token() {
    return this.#token;
  }

  get conSesion() {
    return this.#token !== "";
  }

  async #pedir(ruta, opciones = {}) {
    const { sinSesion, ...resto } = opciones;
    return Http.solicitar(`${this.#base}${ruta}`, { ...resto, token: sinSesion ? "" : this.#token });
  }

  /** POST /auth/login → { token, usuario }. Las credenciales las escribe la persona. */
  async login(correo, contrasena) {
    return (await this.#pedir("/auth/login", { metodo: "POST", json: { correo, contrasena }, sinSesion: true })).datos;
  }

  async logout() {
    return (await this.#pedir("/auth/logout", { metodo: "POST" })).datos;
  }

  /** GET /auth/yo → { id_usuario, nombre, rol, ... } */
  async yo() {
    return (await this.#pedir("/auth/yo")).datos;
  }

  /** GET /mis-vehiculos → unidades de la persona. */
  async misVehiculos() {
    const { datos } = await this.#pedir("/mis-vehiculos");
    return Array.isArray(datos) ? datos : [];
  }

  /** GET /vehiculos/{id}/comandos → catálogo real (código y nombre). */
  async catalogo(idVehiculo) {
    const { datos } = await this.#pedir(`/vehiculos/${idVehiculo}/comandos`);
    if (!Array.isArray(datos)) throw new ErrorApi("El catálogo no es una lista");
    return datos.filter((c) => c && Number.isInteger(c.codigo) && typeof c.nombre === "string");
  }

  /** GET / → la API está en línea. */
  async servicio() {
    return (await this.#pedir("/", { sinSesion: true, timeoutMs: 5000 })).datos;
  }

  /** GET /salud → diagnóstico de Amazon RDS (503 si la base no responde). */
  async salud() {
    return (await this.#pedir("/salud", { sinSesion: true, timeoutMs: 5000 })).datos;
  }

  /**
   * POST /vehiculos/{id}/movimientos con { codigo, origen }.
   * 201 = la API aceptó y registró la SOLICITUD; no confirma movimiento físico.
   * @returns {Promise<{status: number, datos: object}>}
   */
  enviarComando(idVehiculo, codigo, signal) {
    return this.#pedir(`/vehiculos/${idVehiculo}/movimientos`, {
      metodo: "POST", json: { codigo, origen: CONFIG.ORIGEN }, signal,
    });
  }
}
