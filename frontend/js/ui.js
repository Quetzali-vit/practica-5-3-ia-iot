// Vista: solo muestra y reenvía acciones a la App. Todo texto remoto va con textContent.

import { CONFIG, nombreLegible, tipoDeComando } from "./config.js";
import { ESTADOS } from "./command-controller.js";

const $ = (selector) => document.querySelector(selector);

export class Ui {
  // Lo que va DESPUÉS de la palabra clave (se muestra como «carrito, …»)
  static EJEMPLOS = {
    AVANZAR: "avanza un poco", RETROCEDER: "muévete hacia atrás", GIRAR_IZQUIERDA: "gira a la izquierda",
    GIRAR_DERECHA: "da vuelta a la derecha", SUBIR_BRAZO: "pala arriba", BAJAR_BRAZO: "pala abajo",
    CABINA_DERECHA: "gira la cabina a la derecha", CABINA_IZQUIERDA: "cabina a la izquierda",
    DETENER: "alto", ENCENDER_APAGAR: "enciéndete", SONIDO: "toca la bocina",
    AVANZAR_GIRO_IZQUIERDA: "avanza girando a la izquierda",
  };

  static ejemplo(nombre) {
    const frase = Ui.EJEMPLOS[nombre];
    if (!frase) return "—";
    return CONFIG.PALABRA_CLAVE ? `«${CONFIG.PALABRA_CLAVE}, ${frase}»` : `«${frase}»`;
  }

  #lienzo = $("#onda");
  #ctx = this.#lienzo.getContext("2d");

  /** Conecta los controles con los manejadores de la App. */
  enlazar(h) {
    $("#form-login").addEventListener("submit", (e) => {
      e.preventDefault();
      h.login($("#correo").value.trim(), $("#contrasena").value);
    });
    $("#btn-salir").addEventListener("click", () => h.salir());
    $("#vehiculo").addEventListener("change", (e) => h.vehiculo(Number(e.target.value)));
    $("#proveedor").addEventListener("change", (e) => h.proveedor(e.target.value));
    document.querySelectorAll('input[name="modo"]').forEach((r) => r.addEventListener("change", (e) => h.modo(e.target.value)));
    $("#habilitar").addEventListener("change", (e) => h.habilitar(e.target.checked));
    $("#escucha").addEventListener("change", (e) => h.escucha(e.target.checked));
    $("#btn-grabar").addEventListener("click", () => h.grabar());
    $("#btn-finalizar").addEventListener("click", () => h.finalizar());
    $("#btn-cancelar").addEventListener("click", () => h.cancelar());
    $("#btn-confirmar").addEventListener("click", () => h.confirmar());
    $("#btn-rechazar").addEventListener("click", () => h.cancelar());
    $("#form-texto").addEventListener("submit", (e) => {
      e.preventDefault();
      const texto = $("#texto").value.trim();
      if (texto) h.texto(texto);
    });
    $("#btn-detener").addEventListener("click", () => h.detener("botón"));
    $("#btn-limpiar").addEventListener("click", () => $("#consola").replaceChildren());
    $("#form-ajustes").addEventListener("submit", (e) => {
      e.preventDefault();
      h.vozUrl($("#voz-url").value.trim());
    });
    $("#form-giro").addEventListener("submit", (e) => {
      e.preventDefault();
      h.giro90($("#giro-90").valueAsNumber);
    });
    $("#btn-reconectar").addEventListener("click", () => h.reconectar());
    document.addEventListener("keydown", (e) => {
      if (e.key === "Escape") {
        e.preventDefault();
        h.detener("tecla Esc");
      }
    });
  }

  // ------------------------------------------------------------------ sesión
  mostrarSesion(usuario) {
    $("#form-login").hidden = Boolean(usuario);
    $("#sesion-activa").hidden = !usuario;
    $("#sesion-nombre").textContent = usuario?.nombre ?? "—";
    $("#sesion-rol").textContent = usuario?.rol ? `(${usuario.rol})` : "";
    if (!usuario) $("#contrasena").value = "";
  }

  ocupadoLogin(ocupado) {
    $("#btn-entrar").disabled = ocupado;
  }

  llenarVehiculos(lista, seleccionado) {
    const select = $("#vehiculo");
    select.replaceChildren(...lista.map((v) => {
      const opcion = document.createElement("option");
      opcion.value = String(v.id_vehiculo);
      opcion.textContent = `${v.id_vehiculo} · ${v.nombre ?? "Vehículo"}${v.modelo ? ` · ${v.modelo}` : ""}`;
      opcion.selected = v.id_vehiculo === seleccionado;
      return opcion;
    }));
  }

  llenarProveedores(lista, valor) {
    $("#proveedor").replaceChildren(...lista.map((p) => {
      const opcion = document.createElement("option");
      opcion.value = p.valor;
      opcion.textContent = p.etiqueta;
      opcion.selected = p.valor === valor;
      return opcion;
    }));
  }

  vozUrl(url) {
    $("#voz-url").value = url;
  }

  giro90(ms) {
    $("#giro-90").value = String(ms);
  }

  // ------------------------------------------------------------------ indicadores
  /** @param {"api"|"rds"|"wss"|"ia"} nombre @param {"ok"|"aviso"|"error"|"sin_verificar"} estado */
  indicador(nombre, estado, texto) {
    const li = $(`#ind-${nombre}`);
    li.dataset.estado = estado;
    li.querySelector("b").textContent = texto;
    li.title = `${nombre.toUpperCase()}: ${texto}`;
  }

  // ------------------------------------------------------------------ estado y botones
  /**
   * @param {object} s instantánea del CommandController
   * @param {{grabando: boolean, catalogo: boolean, audioProveedor: boolean, microfono: boolean, sesion: boolean,
   *          escucha: boolean, escuchaDisponible: boolean}} c
   */
  estado(s, c) {
    const chip = $("#estado");
    chip.dataset.estado = s.estado;
    chip.textContent = s.estado === ESTADOS.CONFIRMADO ? "CONFIRMADO" : s.estado;
    $("#estado-motivo").textContent = s.motivo;
    $("#habilitar").checked = s.habilitado;
    $("#habilitar").disabled = !c.catalogo;
    document.querySelector(`input[name="modo"][value="${s.modo}"]`).checked = true;

    const listo = s.estado === ESTADOS.LISTO;
    $("#btn-grabar").disabled = !(listo && c.microfono && c.audioProveedor);
    $("#escucha").checked = c.escucha;
    $("#escucha").disabled = !c.escuchaDisponible;
    $("#btn-finalizar").disabled = s.estado !== ESTADOS.GRABANDO;
    $("#btn-cancelar").disabled = ![ESTADOS.GRABANDO, ESTADOS.INTERPRETANDO, ESTADOS.PROPUESTA].includes(s.estado);
    $("#btn-texto").disabled = !listo;
    $("#btn-detener").disabled = false;

    const conPropuesta = s.estado === ESTADOS.PROPUESTA && s.propuesta;
    $("#caja-confirmar").hidden = !conPropuesta;
    const simulado = s.modo === "local" ? " · simulado" : "";
    $("#btn-confirmar").textContent = !conPropuesta ? "Confirmar"
      : s.propuesta.rutina ? `Confirmar ${s.propuesta.rutina.improvisada ? "" : "rutina "}${s.propuesta.rutina.titulo} (${s.propuesta.rutina.base.length} pasos)${simulado}`
        : `Confirmar ${nombreLegible(s.propuesta.comando.nombre)} (${s.propuesta.comando.codigo})${simulado}`;
    $("#grabacion-estado").textContent = s.estado === ESTADOS.GRABANDO ? "● Grabando (máx. 8 s)"
      : c.escucha ? `Escucha continua: di «${CONFIG.PALABRA_CLAVE || "…"}, …»` : "Micrófono apagado";
  }

  /** Línea de estado de la escucha continua (lo último que se oyó y qué se hizo). */
  escuchaEstado(texto, tipo = "info") {
    const linea = $("#escucha-estado");
    linea.textContent = texto;
    linea.dataset.tipo = tipo;
  }

  enfocarConfirmar() {
    $("#btn-confirmar").focus();
  }

  vigencia(segundos) {
    $("#vigencia").textContent = segundos > 0 ? `La propuesta vence en ${segundos} s` : "";
  }

  // ------------------------------------------------------------------ audio
  onda(muestras) {
    const { width: ancho, height: alto } = this.#lienzo;
    const ctx = this.#ctx;
    ctx.clearRect(0, 0, ancho, alto);
    ctx.strokeStyle = getComputedStyle(document.documentElement).getPropertyValue("--acento") || "#22d3ee";
    ctx.lineWidth = 2;
    ctx.beginPath();
    if (!muestras.length) {
      ctx.moveTo(0, alto / 2);
      ctx.lineTo(ancho, alto / 2);
    } else {
      const paso = ancho / muestras.length;
      muestras.forEach((v, i) => {
        const y = alto / 2 - v * (alto / 2) * 0.9;
        if (i === 0) ctx.moveTo(0, y);
        else ctx.lineTo(i * paso, y);
      });
    }
    ctx.stroke();
  }

  tiempo(ms) {
    const segundos = Math.min(ms, CONFIG.GRABACION_MAX_MS) / 1000;
    $("#grabacion-tiempo").textContent = segundos.toFixed(1);
    const barra = $("#grabacion-barra");
    barra.setAttribute("aria-valuenow", segundos.toFixed(1));
    barra.firstElementChild.style.width = `${(segundos / (CONFIG.GRABACION_MAX_MS / 1000)) * 100}%`;
  }

  abrirTextoPrueba(motivo) {
    $("#texto-prueba").open = true;
    if (motivo) $("#grabacion-estado").textContent = motivo;
  }

  // ------------------------------------------------------------------ catálogo
  catalogo(lista, origen = "") {
    const cuerpo = $("#catalogo");
    $("#catalogo-origen").textContent = origen;
    if (!lista.length) {
      const fila = document.createElement("tr");
      const celda = document.createElement("td");
      celda.colSpan = 4;
      celda.className = "text-secondary";
      celda.textContent = "Sin catálogo.";
      fila.append(celda);
      cuerpo.replaceChildren(fila);
      return;
    }
    cuerpo.replaceChildren(...[...lista].sort((a, b) => a.codigo - b.codigo).map((c) => {
      const fila = document.createElement("tr");
      for (const texto of [String(c.codigo), c.nombre, tipoDeComando(c.nombre), Ui.ejemplo(c.nombre)]) {
        const celda = document.createElement("td");
        celda.textContent = texto;
        fila.append(celda);
      }
      if (c.activo === false) fila.classList.add("text-decoration-line-through");
      return fila;
    }));
  }

  /**
   * Tabla de rutinas. Con catálogo, las que el vehículo no puede hacer salen tachadas.
   * @param {{nombre: string, titulo: string, frases: string[], pasos: {comando: string, ms: number}[], duracionMs: number}[]} lista
   */
  rutinas(lista, disponibles = new Set(), conCatalogo = false) {
    const cuerpo = $("#rutinas");
    $("#rutinas-origen").textContent = !lista.length ? ""
      : conCatalogo ? `· ${disponibles.size} de ${lista.length} posibles con este catálogo` : `· ${lista.length} (falta el catálogo para saber cuáles aplican)`;
    if (!lista.length) {
      const fila = document.createElement("tr");
      const celda = document.createElement("td");
      celda.colSpan = 4;
      celda.className = "text-secondary";
      celda.textContent = "No se cargaron rutinas.";
      fila.append(celda);
      cuerpo.replaceChildren(fila);
      return;
    }
    cuerpo.replaceChildren(...lista.map((r) => {
      const fila = document.createElement("tr");
      const frase = r.frases[0] ? (CONFIG.PALABRA_CLAVE ? `«${CONFIG.PALABRA_CLAVE}, ${r.frases[0]}»` : `«${r.frases[0]}»`) : "—";
      for (const texto of [r.titulo, frase, `${r.base.length}: ${r.describir()}`, `${(r.duracionMs / 1000).toFixed(1)} s`]) {
        const celda = document.createElement("td");
        celda.textContent = texto;
        fila.append(celda);
      }
      fila.title = r.descripcion || r.nombre;
      if (conCatalogo && !disponibles.has(r.nombre)) fila.classList.add("text-decoration-line-through");
      return fila;
    }));
  }

  // ------------------------------------------------------------------ etapas
  /** @param {"transcripcion"|"propuesta"|"http"|"wss"} nombre @param {"vacio"|"espera"|"ok"|"rechazo"|"error"} estado */
  etapa(nombre, estado, texto) {
    $(`#etapa-${nombre}`).dataset.estado = estado;
    $(`#r-${nombre}`).textContent = texto;
  }

  json(objeto) {
    const pre = $("#r-json");
    pre.hidden = !objeto;
    pre.textContent = objeto ? JSON.stringify(objeto, null, 2) : "";
  }

  limpiarEtapas() {
    for (const etapa of ["transcripcion", "propuesta", "http", "wss"]) this.etapa(etapa, "vacio", "—");
    this.json(null);
  }

  // ------------------------------------------------------------------ consola
  registro(tipo, texto) {
    const consola = $("#consola");
    const li = document.createElement("li");
    li.dataset.tipo = tipo;
    const hora = document.createElement("time");
    const ahora = new Date();
    hora.dateTime = ahora.toISOString();
    hora.textContent = ahora.toLocaleTimeString("es-MX", { hour12: false }) + `.${String(ahora.getMilliseconds()).padStart(3, "0")}`;
    li.append(hora, document.createTextNode(texto));
    consola.append(li);
    while (consola.children.length > CONFIG.CONSOLA_MAX) consola.firstElementChild.remove();
    consola.scrollTop = consola.scrollHeight;
  }
}
