// Cliente WSS (solo lectura) de la sesión del vehículo.
// open/message/error/close, reconexión limitada con espera creciente y filtro por vehículo.
// Un evento WSS confirma que el servidor publicó el movimiento; NO confirma movimiento físico.

import { CONFIG } from "./config.js";

export class WsClient {
  #onEstado;
  #onEvento;
  #fabrica;
  #socket = null;
  #url = "";
  #idVehiculo = 0;
  #intentos = 0;
  #detenido = true;
  #temporizador = null;

  /**
   * @param {{onEstado: (estado: string, detalle?: string) => void,
   *          onEvento: (evento: object) => void,
   *          fabrica?: (url: string) => WebSocket}} opciones
   */
  constructor({ onEstado, onEvento, fabrica = (url) => new WebSocket(url) }) {
    this.#onEstado = onEstado;
    this.#onEvento = onEvento;
    this.#fabrica = fabrica;
  }

  get enLinea() {
    return this.#socket?.readyState === 1;
  }

  conectar(idVehiculo, token) {
    this.cerrar();
    this.#idVehiculo = idVehiculo;
    this.#url = `${CONFIG.WS_BASE_URL}/ws/vehiculos/${idVehiculo}?token=${encodeURIComponent(token)}`;
    this.#detenido = false;
    this.#intentos = 0;
    this.#abrir();
  }

  /** Reintento manual (después de agotar los automáticos). */
  reconectar() {
    if (!this.#url) return;
    this.#detenido = false;
    this.#intentos = 0;
    clearTimeout(this.#temporizador);
    this.#abrir();
  }

  cerrar() {
    this.#detenido = true;
    clearTimeout(this.#temporizador);
    const socket = this.#socket;
    this.#socket = null;
    try {
      socket?.close(1000, "Cierre de la página");
    } catch {
      // ya estaba cerrado
    }
    this.#onEstado("desconectado");
  }

  #abrir() {
    this.#onEstado(this.#intentos === 0 ? "conectando" : "reconectando");
    let socket;
    try {
      socket = this.#fabrica(this.#url);
    } catch {
      this.#programarReintento();
      return;
    }
    this.#socket = socket;

    socket.addEventListener("open", () => {
      if (this.#socket !== socket) return;
      this.#intentos = 0;
      this.#onEstado("en_linea");
    });
    socket.addEventListener("message", (mensaje) => {
      if (this.#socket !== socket) return;
      let evento;
      try {
        evento = JSON.parse(mensaje.data);
      } catch {
        return; // mensaje no JSON: se ignora
      }
      if (!evento || typeof evento !== "object") return;
      if (evento.id_vehiculo !== undefined && evento.id_vehiculo !== this.#idVehiculo) return;
      this.#onEvento(evento);
    });
    socket.addEventListener("error", () => {
      // El cierre llega después y decide si se reintenta
    });
    socket.addEventListener("close", (cierre) => {
      if (this.#socket !== socket) return; // cierre de un socket viejo
      this.#socket = null;
      if (this.#detenido) return;
      if ([4401, 4403, 4404].includes(cierre.code)) {
        this.#detenido = true;
        this.#onEstado("desconectado", "Sin permiso para esta unidad o sesión vencida");
        return;
      }
      this.#programarReintento();
    });
  }

  #programarReintento() {
    this.#intentos += 1;
    if (this.#intentos > CONFIG.WS_REINTENTOS_MAX) {
      this.#detenido = true;
      this.#onEstado("desconectado", "Se agotaron los reintentos; usa «Reconectar»");
      return;
    }
    const espera = Math.min(CONFIG.WS_RECONEXION_BASE_MS * 2 ** (this.#intentos - 1), CONFIG.WS_RECONEXION_MAX_MS);
    this.#onEstado("reconectando", `Reintento ${this.#intentos} en ${Math.round(espera / 1000)} s`);
    clearTimeout(this.#temporizador);
    this.#temporizador = setTimeout(() => this.#abrir(), espera);
  }
}
