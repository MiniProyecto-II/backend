# Backend de tiempo real: salas, presencia, chat y señalización WebRTC

Servicio independiente Node.js/TypeScript + Socket.IO. La API HTTP existente continúa con su propio proceso. Se reutilizan directamente los repositorios BE-01 de salas y mensajes mediante el workspace npm; no se duplica su lógica ni se permite acceso del navegador a Firestore.

## Ejecutar desde la raíz backend

```sh
npm ci
npm run build --workspace backend-realtime
# Configurar las variables en el entorno del proceso o en backend-realtime/.env
npm run dev --workspace backend-realtime
# Producción después del build
npm start --workspace backend-realtime
```

Variables: PORT (3001 por defecto), CORS_ORIGINS (lista exacta separada por comas, por ejemplo https://uv-stream.vercel.app,http://localhost:5173) y credenciales Firebase Admin. Elegir GOOGLE_APPLICATION_CREDENTIALS con una ruta absoluta a un archivo fuera del repositorio o FIREBASE_PROJECT_ID, FIREBASE_CLIENT_EMAIL y FIREBASE_PRIVATE_KEY. La plantilla .env.example no contiene secretos. No enviar credenciales Admin al frontend.

El cliente conecta con `io(URL_REALTIME, { auth: { token: firebaseIdToken } })`. El token debe corresponder a un perfil existente con username. Se verifica revocación y se desconecta al expirar; renovar el token y reconectar desde el cliente. No se aceptan autores suministrados por el navegador. Las conexiones sin Origin (clientes nativos) siguen requiriendo autenticación; todos los Origin presentes se validan tanto en polling como WebSocket.

## Eventos

> Documento completo de eventos (datos, ejemplos, quién los recibe, cuándo y errores): [docs/EVENTOS_SOCKETIO.md](../docs/EVENTOS_SOCKETIO.md).

| Evento | Emisor | Datos |
| --- | --- | --- |
| join-room (alias room:join) | Cliente | {roomId,lastMessageId?}; ack con usuarios presentes y `missed` (ver «Mensajería»). La primera vez que un socket entra, guarda al usuario del token como miembro de la sala (`memberUids`, «Mis salas») con `update` + `arrayUnion`: no crea la sala y, si falla, no impide la entrada |
| room:leave | Cliente | {roomId}; ack de salida idempotente |
| send-message (alias message:send) | Cliente | {roomId,text}; ver «Mensajería» |
| participant-joined | Servidor a la sala | {roomId,userId,userName}; un usuario que no estaba entra (no se repite al reentrar ni con otra pestaña) |
| participant-left | Servidor a la sala | {roomId,userId,userName}; se va la última conexión del usuario (room:leave o desconexión) |
| new-message | Servidor a la sala | {id,roomId,userId,userName,text,createdAt}; createdAt ISO 8601 de Firestore; incluye al emisor; solo después de guardar |
| room-users | Servidor a la sala | {roomId,users:[{userId,userName,connections,joinedAt}],count}; listado de usuarios conectados al entrar o salir alguien (ver «Usuarios conectados») |
| get-room-users | Cliente | {roomId}; ack con el listado actual (room-users) |
| presence:update | Servidor a la sala | {roomId,users:[{uid,username,connections}],count}; count cuenta usuarios únicos |
| realtime:error | Servidor al cliente | Resultado de error cuando no se proporciona callback de ack |
| connect_error | Socket.IO al cliente | Error de autenticación; data.code UNAUTHORIZED |
| room-updated | Servidor a la sala | {roomId,name}; el anfitrión cambió el nombre de la sala |
| room-deleted | Servidor a la sala | {roomId,roomName}; el anfitrión eliminó la sala; después el servidor saca a los sockets de la sala |
| webrtc-offer / webrtc-answer / webrtc-ice-candidate | Cliente → servidor → un socket | Señalización WebRTC; ver «Videollamada WebRTC» |
| webrtc-ice-servers | Cliente | Ack con {iceServers} |
| peer-joined | Servidor a la sala (menos quien entra) | {roomId,socketId,userId,userName,media}; un socket entra a la malla P2P |
| webrtc:media-state | Cliente → servidor → resto de la sala | {roomId,audio,video,screen}; estado de micrófono, cámara y pantalla. El servidor guarda el último y lo reenvía con socketId y userId |
| peer-left | Servidor a la sala | {roomId,socketId,userId,userName,reason,detail?}; un socket sale de la malla P2P (left, disconnected o replaced; ver «Liberación de recursos P2P») |

Los acknowledgements usan `{ok:true,data}` o `{ok:false,error:{code,message}}`. Códigos: INVALID_ROOM, ROOM_NOT_FOUND, NOT_IN_ROOM, INVALID_MESSAGE, PEER_NOT_FOUND, INVALID_SIGNAL, UNAUTHORIZED, DISCONNECTED, BUSY, SERVICE_UNAVAILABLE. Una falla de escritura no emite new-message. Las operaciones de cada socket se serializan; se limita la cola a 32 y los paquetes a 32 KiB. La presencia agrupa pestañas de un mismo usuario y se limpia en desconexión.

## Mensajería (US-10 · BE-05, BE-06 y BE-09)

Los nombres oficiales son `join-room`, `send-message` y `new-message`. Los eventos anteriores `room:join` y `message:send` siguen aceptándose como alias de entrada (mismo handler). Hacia el cliente solo se emite `new-message`; `message:new` ya no existe.

| Evento | Quién lo envía / recibe | Datos | Ack | Errores |
| --- | --- | --- | --- | --- |
| `send-message` | Cliente → servidor | `{ roomId, text }` | `{ ok: true, data: <new-message> }` | `INVALID_ROOM`, `ROOM_NOT_FOUND`, `NOT_IN_ROOM`, `INVALID_MESSAGE`, `UNAUTHORIZED`, `BUSY`, `SERVICE_UNAVAILABLE` |
| `new-message` | Servidor → sockets de esa sala (canal `study-room:<roomId>`), incluido el emisor | `{ id, roomId, userId, userName, text, createdAt }` | — | — |
| `join-room` | Cliente → servidor | `{ roomId, lastMessageId? }` | `{ ok: true, data: { roomId, users, count, missed: [<new-message>…] } }` | `INVALID_ROOM`, `ROOM_NOT_FOUND`, `DISCONNECTED`, `UNAUTHORIZED`, `BUSY`, `SERVICE_UNAVAILABLE` |

**send-message:**
- **Orden de validación:** sesión del handshake → sala existente (`ROOM_NOT_FOUND`) → el socket ya entró a esa sala (`NOT_IN_ROOM`; también si el `roomId` es de otra sala) → texto con trim, no vacío y de máximo 4000 caracteres (`INVALID_MESSAGE`).
- **Persistencia:** el mensaje se guarda en Firestore desde el servidor, en `rooms/{roomId}/messages`, con `roomId`, `userId` (uid del token), `userName` (username del perfil, nunca del cliente), `text` recortado y `createdAt` = `FieldValue.serverTimestamp()`.
- **Emisión:** solo si el guardado fue exitoso se emite `new-message` con el `id` del documento y el `createdAt` real leído tras guardar. Si Firestore falla, no se emite nada y el ack devuelve `SERVICE_UNAVAILABLE`.
- **Mensajes antiguos:** los guardados antes de US-10 con `uid`/`username` se devuelven en el mismo formato.

**join-room y reconexión:**
- Al volver tras perder la conexión, el cliente se reconecta con un `auth.token` renovado y vuelve a emitir `join-room { roomId, lastMessageId }` con el id del último mensaje que recibió.
- El servidor lo une de nuevo al canal y devuelve `missed`:
  - **Con `lastMessageId` de esa sala:** los mensajes posteriores, en orden ascendente por `createdAt`, como mucho 200.
  - **Sin él, o si no existe o es de otra sala:** los últimos 50, en orden ascendente. Nunca falla solo por eso.
- Volver a entrar a una sala en la que ya estaba no duplica la presencia.
- Un mensaje que llegue justo durante el `join-room` puede venir en `missed` y también como `new-message`: el cliente descarta duplicados por `id`.

Ejemplo de cliente:

```js
const socket = io(URL_REALTIME, { auth: async cb => cb({ token: await user.getIdToken() }) }); // token renovado en cada reconexión
let lastMessageId;
socket.on("connect", async () => {
  const { ok, data } = await socket.emitWithAck("join-room", { roomId, lastMessageId });
  if (ok) data.missed.forEach(pintarSiNoExiste);
});
socket.on("new-message", m => { lastMessageId = m.id; pintarSiNoExiste(m); });
const r = await socket.emitWithAck("send-message", { roomId, text });
if (!r.ok) mostrarError(r.error.message);
```

## Ciclo de vida de salas (SCRUM-258 · BE-02)

La API REST y este servicio son procesos separados: la API no emite eventos. `src/roomWatcher.ts` escucha la colección `rooms` de Firestore con `onSnapshot` y avisa a los sockets de la sala afectada (canal `study-room:<roomId>`). No hay endpoints internos ni secretos compartidos.

| Evento | Datos | Quién lo recibe | Cuándo |
| --- | --- | --- | --- |
| `room-updated` | `{ roomId: string, name: string }` | Los sockets unidos a esa sala | El anfitrión renombra la sala (`PUT` o `PATCH /api/v1/rooms/:roomId`). Si cambia otro campo, como `updatedAt`, no se emite. |
| `room-deleted` | `{ roomId: string, roomName: string }` | Los sockets unidos a esa sala | El anfitrión elimina la sala (`DELETE /api/v1/rooms/:roomId`). `roomName` es el último nombre conocido. |

Comportamiento:

- **Al arrancar** se cargan en memoria los nombres actuales, sin emitir nada (el snapshot inicial se ignora).
- **Tras `room-deleted`**, el servidor borra la presencia de la sala y saca a sus sockets del canal (`socketsLeave`). La conexión **no** se cierra, para que el cliente pueda volver al dashboard y seguir usando otras salas. Un `message:send` posterior a esa sala responde `NOT_IN_ROOM`.
- **El cliente** debe escuchar `room-deleted`, avisar a la persona («La sala <roomName> fue eliminada por su anfitrión») y volver a `/salas`. Con `room-updated` solo actualiza el nombre en pantalla.
- **Si la sala no tiene sockets**, no se emite nada y no falla.
- **Si el listener se cae**, se reintenta con espera creciente (1 s, 2 s, 4 s… hasta 30 s). Cada caída deja un log `[room-watcher]` con el código del error y el número de reintento, nunca datos de las salas ni credenciales. Al recuperarse, compara el estado completo con lo conocido y emite los renombres o eliminaciones ocurridos durante la caída.

## Usuarios conectados (US-09 · BE-04)

| Evento | Quién lo envía / recibe | Datos |
| --- | --- | --- |
| `room-users` | Servidor → todos los sockets de la sala, incluido quien entra | `{ roomId, users: [{ userId, userName, connections, joinedAt }], count }` |
| `get-room-users` | Cliente → servidor | `{ roomId }`; ack `{ ok: true, data: <room-users> }`; errores `INVALID_ROOM`, `NOT_IN_ROOM`, `UNAUTHORIZED`, `BUSY` |

- **Cuándo se emite:** cuando entra un usuario que no estaba en la sala y cuando se va la última conexión de un usuario (con `room:leave` o al desconectarse). Abrir otra pestaña o repetir `join-room` no lo emite, porque el listado no cambia.
- **Contenido:** un elemento por usuario, ordenados por hora de entrada. `connections` cuenta sus pestañas; `joinedAt` (ISO 8601) es la entrada de su conexión más antigua que sigue en la sala. `count` = usuarios únicos.
- **Al entrar:** el ack de `join-room` trae el mismo listado en `participants`, así el cliente lo pinta sin esperar el evento.
- **El cliente** reemplaza su lista completa con cada `room-users` (no hace falta sumar ni restar). `participant-joined` y `participant-left` siguen existiendo para mostrar avisos; `presence:update` se mantiene por compatibilidad.

```js
socket.on("room-users", ({ users, count }) => pintarConectados(users, count));
const { data } = await socket.emitWithAck("join-room", { roomId });
pintarConectados(data.participants.users, data.participants.count);
```

## Videollamada WebRTC (T-03 · BE-01, BE-02 y BE-03)

El servidor solo hace la señalización: reenvía ofertas SDP, respuestas y candidatos ICE entre sockets de la misma sala. El audio y el video viajan directo entre navegadores en una malla P2P (cada socket se conecta con todos los demás de la sala).

**Servidores ICE (BE-02).** Se configuran con variables de entorno, en la API y en este servicio:

| Variable | Uso |
| --- | --- |
| `ICE_STUN_URLS` | Lista separada por comas (`stun:` o `stuns:`). Opcional. |
| `ICE_TURN_URLS` | Lista separada por comas (`turn:` o `turns:`). Opcional, recomendada para redes con NAT estricto. |
| `ICE_TURN_USERNAME`, `ICE_TURN_CREDENTIAL` | Obligatorias si hay `ICE_TURN_URLS`. |

No hay servidores por defecto: si no se configura ninguno, `iceServers` es `[]` y el servicio registra una advertencia al arrancar (sin URLs ni credenciales). Si la configuración está incompleta o una URL no tiene el esquema correcto, el servicio no arranca. El cliente recibe la lista en el ack de `join-room` (`iceServers`), con el evento `webrtc-ice-servers` o con `GET /api/v1/rtc/ice-servers` de la API (documentado en Swagger, etiqueta WebRTC). Las credenciales TURN quedan visibles para cualquier usuario con sesión: usar un usuario TURN exclusivo para esta app.

**Malla P2P (BE-03).**

1. El cliente emite `join-room`. El ack trae, además de lo de siempre, `socketId` (el suyo), `peers` (`[{ socketId, userId, userName, media }]`, los demás sockets de la sala, cada uno con su último estado de medios `{ audio, video, screen }`) e `iceServers`.
2. **Quien entra crea la oferta** para cada elemento de `peers`. Los que ya estaban reciben `peer-joined` `{ roomId, socketId, userId, userName }`, preparan una RTCPeerConnection para ese socketId y esperan la oferta. Así nunca hay ofertas cruzadas, sin importar el orden de entrada.
3. Al salir con `room:leave`, los demás reciben `peer-left` `{ roomId, socketId, userId, userName, reason: "left" }` y cierran la RTCPeerConnection de ese socketId.
4. Repetir `join-room` desde el mismo socket no duplica el peer. Otra pestaña del mismo usuario es otro peer (tiene su propio socketId).
5. Al eliminar la sala (`room-deleted`) se borra su malla; el cliente cierra todas sus conexiones.

**Señalización (BE-01).** Cada mensaje va dirigido a un socket (`to`). El servidor valida que los dos sockets estén en la malla de esa sala y lo reenvía solo a ese socket, agregando quién lo envía.

| Evento cliente → servidor | Datos | Lo recibe el socket `to` como |
| --- | --- | --- |
| `webrtc-offer` | `{ roomId, to, sdp: { type: "offer", sdp } }` | `webrtc-offer` `{ roomId, from, fromUserId, fromUserName, sdp }` |
| `webrtc-answer` | `{ roomId, to, sdp: { type: "answer", sdp } }` | `webrtc-answer` `{ roomId, from, fromUserId, fromUserName, sdp }` |
| `webrtc-ice-candidate` | `{ roomId, to, candidate }` (`candidate` = `RTCIceCandidateInit` o `null` al terminar) | `webrtc-ice-candidate` `{ roomId, from, fromUserId, fromUserName, candidate }` |
| `webrtc-ice-servers` | `{}` | (solo ack) `{ iceServers }` |

**Estado de medios (US-12).** `webrtc:media-state` `{ roomId, audio, video, screen }` (los tres booleanos) no va a un socket concreto: el servidor guarda el último estado del socket y lo reenvía a los demás de la sala como `{ roomId, socketId, userId, audio, video, screen }` (socketId y userId los pone el servidor). Quien entre después lo recibe en `peers[].media` del ack de `join-room`; `peer-joined` trae `media` todo en `false`. Errores: `INVALID_ROOM`, `NOT_IN_ROOM`, `INVALID_MEDIA_STATE`, `UNAUTHORIZED`. Existe porque el receptor no puede deducirlo de las pistas: Firefox no marca como silenciada una pista remota cuando el otro deja de enviarla.

Ack: `{ ok: true, data: { to } }` o `{ ok: false, error }`. Códigos: `INVALID_ROOM`, `NOT_IN_ROOM` (quien envía no está en la sala), `PEER_NOT_FOUND` (el destino no está en esa sala, ya salió o es uno mismo), `INVALID_SIGNAL` (SDP de otro tipo, vacía o de más de 30000 caracteres; candidato mal formado), `UNAUTHORIZED`. Estos eventos no pasan por la cola de Firestore: responden de inmediato porque los candidatos llegan en ráfagas.

Ejemplo de cliente:

```js
const pcs = new Map(); // socketId -> RTCPeerConnection
const crearPc = (socketId, iceServers) => {
  const pc = new RTCPeerConnection({ iceServers });
  stream.getTracks().forEach(t => pc.addTrack(t, stream));
  pc.onicecandidate = e => socket.emit("webrtc-ice-candidate", { roomId, to: socketId, candidate: e.candidate });
  pc.ontrack = e => pintarVideo(socketId, e.streams[0]);
  pcs.set(socketId, pc);
  return pc;
};
const { data } = await socket.emitWithAck("join-room", { roomId });
for (const peer of data.peers) {               // quien entra ofrece
  const pc = crearPc(peer.socketId, data.iceServers);
  await pc.setLocalDescription(await pc.createOffer());
  socket.emit("webrtc-offer", { roomId, to: peer.socketId, sdp: pc.localDescription });
}
socket.on("webrtc-offer", async ({ from, sdp }) => {
  const pc = pcs.get(from) ?? crearPc(from, data.iceServers);
  await pc.setRemoteDescription(sdp);
  await pc.setLocalDescription(await pc.createAnswer());
  socket.emit("webrtc-answer", { roomId, to: from, sdp: pc.localDescription });
});
socket.on("webrtc-answer", ({ from, sdp }) => pcs.get(from)?.setRemoteDescription(sdp));
socket.on("webrtc-ice-candidate", ({ from, candidate }) => pcs.get(from)?.addIceCandidate(candidate ?? undefined));
socket.on("peer-left", ({ socketId }) => { pcs.get(socketId)?.close(); pcs.delete(socketId); quitarVideo(socketId); });
```

## Liberación de recursos P2P al desconectarse (US-12 · BE-05)

Cuando el servidor detecta que un socket se desconectó, libera lo P2P antes que la presencia:

1. Lo quita de la malla de **todas** las salas en las que estaba.
2. Emite a cada sala `peer-left` `{ roomId, socketId, userId, userName, reason: "disconnected", detail }`. `detail` es el motivo de Socket.IO: `client namespace disconnect` (el cliente cerró), `transport close` (se cortó la conexión), `ping timeout` (dejó de responder el latido) o `server namespace disconnect` (expiró la sesión).
3. Desde ese momento, cualquier `webrtc-offer`, `webrtc-answer` o `webrtc-ice-candidate` hacia ese socket responde `PEER_NOT_FOUND`.
4. Después siguen `participant-left` y `room-users` si era la última conexión del usuario.

Si el socket ya había salido con `room:leave`, o la sala se eliminó, no se repite `peer-left`.

**Detección más rápida.** El latido de Socket.IO se acorta para que un cliente que se cae sin avisar (red perdida, portátil suspendido) se libere en unos 15 s en vez de 45 s:

| Variable | Por defecto | Rango |
| --- | --- | --- |
| `SOCKET_PING_INTERVAL_MS` | 10000 | 1000 a 60000 |
| `SOCKET_PING_TIMEOUT_MS` | 5000 | 1000 a 60000 |

**Reconexión sin peers fantasma.** Al reconectar, el cliente puede enviar `join-room { roomId, lastMessageId, previousSocketId }` con su socket anterior. Si ese socket sigue abierto para el servidor (el latido aún no lo detectó) y es del mismo usuario, se libera de inmediato con `peer-left` `reason: "replaced"` y se cierra. Un `previousSocketId` de otro usuario se ignora.

```js
let previousSocketId;
socket.on("connect", async () => {
  const { data } = await socket.emitWithAck("join-room", { roomId, lastMessageId, previousSocketId });
  previousSocketId = data.socketId;
});
socket.on("disconnect", () => { pcs.forEach(pc => pc.close()); pcs.clear(); }); // liberar también en el cliente
socket.on("peer-left", ({ socketId }) => { pcs.get(socketId)?.close(); pcs.delete(socketId); quitarVideo(socketId); });
```

## Docker

Construir con el directorio backend como contexto para incluir los repositorios compartidos:

```sh
docker build -f backend-realtime/Dockerfile -t backend-realtime .
docker run --rm -p 3001:3001 --env-file backend-realtime/.env -v /ruta/segura/serviceAccountKey.json:/run/secrets/serviceAccountKey.json:ro backend-realtime
```

El contenedor ejecuta como usuario node. Ajustar la ruta y permisos del volumen. `/health` devuelve HTTP 200 sin consultar Firestore: prueba de proceso vivo, no de disponibilidad de Firebase. Desplegar como servicio Node/Docker independiente con soporte WebSocket (por ejemplo Render), configurar sus variables y conectar el frontend a su URL pública. Vercel aloja el frontend y figura entre los orígenes permitidos.

## Validación

`npm test --workspace backend-realtime` usa conexiones reales Socket.IO con repositorios controlados. `npm run build` comprueba la API existente. `npm run build --workspace backend-realtime` comprueba el servicio nuevo.

La prueba opcional `npm run test:firestore --workspace backend-realtime` requiere RUN_FIRESTORE_INTEGRATION=1 y credenciales Admin. Crea tres clientes y dos salas sintéticas; verifica persistencia con BE-01 y limpia sus propios datos en finally. La identidad está inyectada únicamente en esta prueba para aislar la persistencia: no valida Firebase Auth de extremo a extremo ni modifica el middleware de producción. No ejecutarla con una cuenta sin permisos de limpieza. Los resultados solo se guardan si EVIDENCE_OUTPUT_DIR apunta a una carpeta absoluta fuera del repositorio; si no se configura, las pruebas no escriben informes.

## Alcance

Presencia en memoria para una sola instancia. Antes de escalar horizontalmente se necesita adaptador compartido (por ejemplo Redis) y presencia distribuida. No hay confirmación de lectura, entrega exactamente una vez, deduplicación ni carga de historial por socket; recuperar historial mediante la API. El servicio está publicado en Render; la integración visual del cliente corresponde a FE-01.

PR: https://github.com/MiniProyecto-II/backend/pull/3

Referencias oficiales: https://socket.io/docs/v4/server-api/ y https://socket.io/docs/v4/handling-cors/


Para incluir la autenticación de producción en esa misma prueba: RUN_FIREBASE_AUTH_INTEGRATION=1 y FIREBASE_WEB_API_KEY. Usar FIREBASE_PROJECT_ID, FIREBASE_CLIENT_EMAIL y FIREBASE_PRIVATE_KEY para firma local. Se crea un usuario sintético, se intercambia un custom token por ID token, se conecta con el middleware real y se eliminan usuario y perfil al terminar. El resultado distingue realAuth y authCleanup. La evidencia entregada corresponde a esta modalidad completa.

## Render y Compose

Producción: https://miniproyecto-realtime.onrender.com. Health: https://miniproyecto-realtime.onrender.com/health. Swagger de la API: https://backend-1-s7a1.onrender.com/api/docs.

Usar runtime Docker, rama main, Dockerfile backend-realtime/Dockerfile, contexto raíz del repositorio y Health Check Path /health. Integrar el PR en main antes de cambiar la rama de Render. Configurar FIREBASE_PROJECT_ID, FIREBASE_CLIENT_EMAIL, FIREBASE_PRIVATE_KEY y CORS_ORIGINS en el servicio nuevo; no se heredan de backend-1. Un Environment Group puede compartir estos valores de forma administrada. Render define PORT. Auto-Deploy está desactivado para que el administrador controle la publicación.

El docker-compose.yml de la raíz levanta frontend, API y realtime con docker compose up --build. Requiere el frontend como carpeta hermana y el .env local configurado; ver README de la raíz. La imagen realtime usa dos etapas, USER node y npm ci --omit=dev para el workspace del servicio.
