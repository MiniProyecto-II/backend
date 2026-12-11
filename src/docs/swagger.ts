import { profilePaths } from "./profile";
import swaggerJsdoc from "swagger-jsdoc";
import path from "path";
import { collaborationPaths, collaborationSchemas, realtimeContract } from "./collaboration";

// Se resuelven tanto rutas TS de desarrollo como JS compilado en Docker/Render.
const routesGlob = path.join(__dirname, "..", "routes", "*.{ts,js}").replace(/\\/g, "/");

export const swaggerSpec = swaggerJsdoc({
  definition: {
    openapi: "3.0.3",
    info: {
      title: "Salón de Estudio Colaborativo - API",
      version: "1.6.0",
      description: [
        "Identidad, salas, mensajes persistidos, compartir audio, video y pantalla.",
        "**Tiempo real:** [https://miniproyecto-realtime.onrender.com](https://miniproyecto-realtime.onrender.com). Estado: [/health](https://miniproyecto-realtime.onrender.com/health).",
        "Socket.IO v4 exige un ID token Firebase en `auth.token`; no usa la cabecera HTTP Authorization ni parámetros de URL. Eventos cliente: `join-room` (alias `room:join`), `send-message` (alias `message:send`), `room:leave`. Eventos servidor: `new-message`, `participant-joined`, `participant-left`, `presence:update`, `realtime:error`, `room-updated`, `room-deleted`. Detalle de cada evento (datos, ejemplo, quién lo recibe, cuándo y errores): [docs/EVENTOS_SOCKETIO.md](https://github.com/MiniProyecto-II/backend/blob/main/docs/EVENTOS_SOCKETIO.md) y la extensión `x-socketio` de esta especificación.",
        "**Historial (US-11):** `GET /api/v1/rooms/{roomId}/messages?limit=&before=` devuelve páginas de hasta 100 mensajes (50 por defecto) en orden cronológico ascendente; con `before` se pide la página anterior a un mensaje. `participant-joined` `{ roomId, userId, userName }` y `participant-left` `{ roomId, userId, userName }` avisan a la sala cuando alguien entra o se va.",
        "**Mensajería (US-10, SCRUM-261):** `send-message` `{ roomId, text }` valida en orden sesión, sala existente (`ROOM_NOT_FOUND`), socket unido a esa sala (`NOT_IN_ROOM`) y texto de 1 a 4000 caracteres tras trim (`INVALID_MESSAGE`); responde por ack `{ ok: true, data }` o `{ ok: false, error: { code, message } }`. El servidor guarda el mensaje (userId del token, userName del perfil, createdAt de Firestore) y solo entonces emite `new-message` `{ id, roomId, userId, userName, text, createdAt }` (createdAt ISO 8601) a los sockets de esa sala, nunca a otras. `join-room` `{ roomId, lastMessageId? }` une al socket a la sala y devuelve en el ack `missed`: los mensajes posteriores a lastMessageId (máx. 200, orden ascendente) o, si no viene o no es de esa sala, los últimos 50. Sirve para reconectar con un ID token renovado sin duplicar presencia. Otros códigos: `INVALID_ROOM`, `UNAUTHORIZED`, `BUSY` (más de 32 solicitudes en cola) y `SERVICE_UNAVAILABLE`.",
        "**Ciclo de vida de salas (SCRUM-258):** `room-updated` `{ roomId, name }` se emite a los sockets de la sala cuando el anfitrión la renombra. `room-deleted` `{ roomId, roomName }` se emite a los sockets de la sala cuando el anfitrión la elimina; después el servidor los saca de la sala y el cliente debe volver al dashboard. Ambos los produce backend-realtime escuchando la colección `rooms` de Firestore, sin endpoints internos.",
        "**Usuarios conectados (US-09):** `room-users` `{ roomId, users: [{ userId, userName, connections, joinedAt }], count }` se emite a toda la sala (incluido quien entra) cuando entra un usuario nuevo o se va la última conexión de un usuario. `users` va ordenado por hora de entrada y agrupa las pestañas de un mismo usuario en `connections`. El ack de `join-room` trae el mismo listado en `participants`, y `get-room-users` `{ roomId }` lo devuelve a pedido.",
        "**WebRTC (T-03):** señalización en malla P2P sobre Socket.IO. Cliente: `webrtc-offer` `{ roomId, to, sdp }`, `webrtc-answer` `{ roomId, to, sdp }`, `webrtc-ice-candidate` `{ roomId, to, candidate }` y `webrtc-ice-servers`. El servidor reenvía cada mensaje solo al socket `to`, si los dos están en la misma sala, agregando `from`, `fromUserId` y `fromUserName`. El ack de `join-room` trae `peers` (los demás sockets de la sala) e `iceServers`; quien entra crea la oferta para cada peer y los que ya estaban reciben `peer-joined`. Al salir con `room:leave` se emite `peer-left`. Los servidores STUN/TURN se configuran con `ICE_STUN_URLS`, `ICE_TURN_URLS`, `ICE_TURN_USERNAME` e `ICE_TURN_CREDENTIAL` y también se consultan en `GET /api/v1/rtc/ice-servers`.",
        "**Liberación de recursos P2P (US-12):** cuando el servidor detecta que un socket se desconectó (cierre, caída de red, latido sin respuesta o sesión expirada), lo quita de la malla de todas sus salas, deja de reenviarle señales y emite `peer-left` `{ roomId, socketId, userId, userName, reason: \"disconnected\", detail }` para que los demás cierren su RTCPeerConnection. El latido se configura con `SOCKET_PING_INTERVAL_MS` y `SOCKET_PING_TIMEOUT_MS` (10000 y 5000 ms por defecto). Al reconectar, `join-room` acepta `previousSocketId`: si ese socket sigue abierto y es del mismo usuario, se libera con `reason: \"replaced\"` y se cierra.",
        "**Los eventos Socket.IO no son endpoints REST y no se ejecutan con Try it out. Los endpoints HTTP de salas y mensajes se documentan según sus validaciones y seguridad actuales.",
        "**Control de medios y pantalla compartida (US-13, US-14):** `webrtc:media-state` `{ roomId, audio, video, screen }` sincroniza en tiempo real el estado de micrófono, cámara y pantalla compartida entre todos los participantes de la sala. El servidor almacena el último estado de cada socket en `PeerMesh` y lo entrega en `peers` dentro del `ack` de `join-room` a quienes entren después. Al iniciar pantalla compartida (`screen: true`), se garantiza exclusividad en la sala apagando `screen` en cualquier otro presentador activo.",
      ].join("\n\n"),
    },
    servers: [
      { url: "/", description: "API que está sirviendo este Swagger" },
      { url: "https://backend-1-s7a1.onrender.com", description: "API en Render" },
    ],
    tags: [{ name: "Salas", description: "CRUD HTTP de salas BE-01" }, { name: "Mensajes", description: "Historial y CRUD HTTP de mensajes BE-01" }, { name: "WebRTC", description: "Configuración ICE (STUN/TURN) para las videollamadas P2P" }],
    components: {
      schemas: collaborationSchemas,
      securitySchemes: {
        bearerAuth: { type: "http", scheme: "bearer", bearerFormat: "JWT", description: "ID token de Firebase Authentication para las rutas HTTP que requieren sesión" },
      },
    },
    paths: { ...collaborationPaths, ...profilePaths },
    "x-socketio": realtimeContract,
  },
  apis: [routesGlob],
});
