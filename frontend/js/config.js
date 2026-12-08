// Configuración pública de la práctica 5.3 (sin claves ni tokens).
//
// Los códigos numéricos NO se escriben aquí: se leen del catálogo real
// (GET /vehiculos/{id}/comandos). La IA propone un NOMBRE del catálogo y la app
// busca su código.

const ES_LOCAL = ["localhost", "127.0.0.1", "[::1]"].includes(globalThis.location?.hostname ?? "");

export const CONFIG = Object.freeze({
  // 21 APIs existentes (FastAPI en AWS EC2, MySQL en RDS)
  API_BASE_URL: "https://quetzali-iot.duckdns.org",
  WS_BASE_URL: "wss://quetzali-iot.duckdns.org",
  VEHICLE_ID_POR_DEFECTO: 1,
  ORIGEN: "WEB-VOZ",
  // Palabra de activación: solo cuenta lo dicho DESPUÉS de ella ("carrito, pala arriba").
  // Debe coincidir con PALABRA_CLAVE del servicio auxiliar. Vacía = sin palabra.
  PALABRA_CLAVE: "carrito",

  // Servicio auxiliar de IA (FastAPI aparte). En EC2 va detrás del proxy HTTPS del mismo dominio,
  // en la ruta /voice/. En la computadora corre en 127.0.0.1:8001. Se puede cambiar en «Ajustes».
  VOZ_URL_POR_DEFECTO: ES_LOCAL ? "http://127.0.0.1:8001" : "https://quetzali-iot.duckdns.org",
  VOZ_RUTA: "/voice/interpret",

  PROVEEDORES: Object.freeze([
    { valor: "gemini", etiqueta: "Gemini (audio directo)", audio: true },
    { valor: "groq", etiqueta: "Groq (Whisper + chat) · recomendado", audio: true },
    { valor: "local", etiqueta: "Reglas locales · sin IA (solo texto de prueba)", audio: false },
  ]),
  PROVEEDOR_POR_DEFECTO: "groq",  // Gemini queda como opción (su nivel gratuito no está disponible en todos los proyectos)

  // Audio
  GRABACION_MAX_MS: 8000,
  AUDIO_MAX_BYTES: 2 * 1024 * 1024,
  WAV_FRECUENCIA: 16000,           // se convierte a WAV mono 16 kHz (Gemini y Whisper lo aceptan)
  PICO_SILENCIO: 0.02,             // nivel máximo (0–1) por debajo del cual se considera silencio
  GRABACION_MIN_MS: 400,

  // Contrato de la propuesta
  // Cada orden dura 4 s (decisión de la usuaria, 07/12/2026; el carrito se para solo a los 4 s)
  DURACION_MIN_MS: 500,
  DURACION_MAX_MS: 4000,
  DURACION_POCO_MS: 1000,          // «un poco»
  DURACION_NORMAL_MS: 4000,        // sin decir cuánto
  PROPUESTA_VIGENCIA_MS: 15000,    // una propuesta sin confirmar caduca

  // Secuencias (rutinas fijas y las que arma la IA). Mismos límites que el backend (schemas.py).
  CODIGO_SECUENCIA: "SECUENCIA",
  PASO_MIN_MS: 300,
  PASO_MAX_MS: 3500,               // el carrito se para solo a los 4 s de un mismo movimiento
  PASOS_MAX: 40,
  GRADOS_MIN: 10,
  GRADOS_MAX: 360,
  SECUENCIA_MAX_MS: 60000,
  COMANDOS_GIRO: Object.freeze(["GIRAR_IZQUIERDA", "GIRAR_DERECHA"]),
  // Tiempo que tarda el carrito en girar 90° (se ajusta en «Ajustes»; los giros van en grados)
  GIRO_90_MS_POR_DEFECTO: 1600,
  GIRO_90_MS_MIN: 300,
  GIRO_90_MS_MAX: 6000,
  // Entre dos movimientos distintos: DETENER y esta pausa, para que cada esquina quede limpia
  PAUSA_ENTRE_MOVIMIENTOS_MS: 300,

  // La luz no funciona en el carrito (decisión de la usuaria, 07/12/2026): no se ofrece por voz
  COMANDOS_SIN_VOZ: Object.freeze(["LUZ"]),

  // Tipos de comando del catálogo real (para pulsos y para explicar en pantalla)
  TIPOS: Object.freeze({
    desplazamiento: ["AVANZAR", "RETROCEDER", "GIRAR_IZQUIERDA", "GIRAR_DERECHA",
      "AVANZAR_GIRO_IZQUIERDA", "RETROCEDER_GIRO_IZQ_PALA", "AVANZAR_GIRO_IZQ_PALA"],
    mecanismo: ["SUBIR_BRAZO", "BAJAR_BRAZO", "CABINA_DERECHA", "CABINA_IZQUIERDA"],
    parada: ["DETENER"],
    funcion: ["ENCENDER_APAGAR", "SONIDO"],
  }),
  COMANDO_DETENER: "DETENER",

  // Red
  HTTP_TIMEOUT_MS: 8000,
  IA_TIMEOUT_MS: 25000,
  WS_RECONEXION_BASE_MS: 1000,
  WS_RECONEXION_MAX_MS: 15000,
  WS_REINTENTOS_MAX: 6,
  CORRELACION_WS_MS: 5000,
  INDICADORES_CADA_MS: 30000,
  CONSOLA_MAX: 80,
});

/** Tipo de un comando del catálogo: desplazamiento, mecanismo, parada, funcion u otro. */
export function tipoDeComando(nombre) {
  for (const [tipo, nombres] of Object.entries(CONFIG.TIPOS)) {
    if (nombres.includes(nombre)) return tipo;
  }
  return "otro";
}

/** Nombre legible: "CABINA_DERECHA" → "Cabina derecha". */
export function nombreLegible(nombre) {
  if (!nombre) return "—";
  const texto = String(nombre).toLowerCase().replaceAll("_", " ");
  return texto.charAt(0).toUpperCase() + texto.slice(1);
}
