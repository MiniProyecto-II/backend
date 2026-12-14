import { Server } from "socket.io";
import { createHttpServer } from "./http";
import { createSocketAuthMiddleware } from "./auth";
import { DEFAULT_PING_INTERVAL_MS, DEFAULT_PING_TIMEOUT_MS, type RealtimeConfig } from "./config";
import type { addRoomMember, getRoomById } from "../../src/repositories/roomRepository";
import type { createMessage, getLatestMessages, getMessagesAfter } from "../../src/repositories/messageRepository";
import { MESSAGE_TEXT_MAX_LENGTH, toMessageResponse, type MessageResponse } from "../../src/models/message";
import { MEDIA_OFF, PeerMesh, type MediaState, type Peer } from "./mesh";
import { obtenerPerfilesVisuales, type PerfilVisual } from "./firebase";
import { getApps } from "firebase-admin/app";

export interface Identity { uid: string; username: string; expiresAt: number }
export interface Dependencies {
  authenticate(token: string): Promise<Identity>;
  getRoomById: typeof getRoomById;
  /** Mis salas: guarda al usuario como miembro al entrar. Opcional para las pruebas que no lo usan. */
  addRoomMember?: typeof addRoomMember;
  createMessage: typeof createMessage;
  getMessagesAfter: typeof getMessagesAfter;
  getLatestMessages: typeof getLatestMessages;
}

/** Nombres oficiales de los eventos (US-10). Los de la izquierda en ALIASES siguen aceptándose como entrada. */
export const EVENTS = {
  joinRoom: "join-room",
  sendMessage: "send-message",
  newMessage: "new-message",
  participantJoined: "participant-joined",
  participantLeft: "participant-left",
  // WebRTC (T-03): señalización y malla P2P
  webrtcOffer: "webrtc-offer",
  webrtcAnswer: "webrtc-answer",
  webrtcIceCandidate: "webrtc-ice-candidate",
  webrtcIceServers: "webrtc-ice-servers",
  peerJoined: "peer-joined",
  peerLeft: "peer-left",
  // US-12: estado de micrófono, cámara y pantalla que declara cada peer
  webrtcMediaState: "webrtc:media-state",
  // US-09: listado de usuarios conectados en la sala
  roomUsers: "room-users",
  getRoomUsers: "get-room-users",
  roomsPresence: "rooms:presence",
} as const;
const LEGACY_ALIASES = { [EVENTS.joinRoom]: "room:join", [EVENTS.sendMessage]: "message:send" } as const;

/** Tope de mensajes recuperados al reconectar con lastMessageId. */
export const MISSED_AFTER_LIMIT = 200;
/** Mensajes devueltos cuando no hay lastMessageId válido (los últimos de la sala). */
export const MISSED_LATEST_LIMIT = 50;

/** Payload de new-message y de cada elemento de missed: el mismo formato que la API REST (createdAt ISO 8601). */
export type MessagePayload = MessageResponse;
export const toMessagePayload = toMessageResponse;

/** Payload de participant-joined y participant-left. */
export interface ParticipantPayload { roomId: string; userId: string; userName: string }

/** Canal de Socket.IO de cada sala. También lo usa roomWatcher para avisar de cambios en la sala. */
export const roomChannel = (roomId: string) => `study-room:${roomId}`;

/** Un usuario conectado en la sala (sus pestañas se agrupan en connections). */
export interface RoomUser { userId: string; userName: string; connections: number; joinedAt: string }
/** Payload de room-users y de participants en el ack de join-room (US-09 · BE-04). */
export interface RoomUsersPayload { roomId: string; users: RoomUser[]; count: number }

/** Payload de peer-joined. */
export type PeerPayload = Peer & { roomId: string };
/**
 * Payload de peer-left. reason: "left" (room:leave), "disconnected" (se cayó o cerró la conexión;
 * detail trae el motivo de Socket.IO) o "replaced" (el mismo usuario volvió con un socket nuevo).
 */
export type PeerLeftReason = "left" | "disconnected" | "replaced";
export type PeerLeftPayload = PeerPayload & { reason: PeerLeftReason; detail?: string };
/** Payload de webrtc:media-state hacia los demás: quién (socketId, userId) y qué envía. */
export type MediaStatePayload = MediaState & { roomId: string; socketId: string; userId: string; userName: string };

/** Límites de la señalización: una SDP de audio y video ronda 3-10 KB; el paquete total no pasa de 32 KiB. */
export const SDP_MAX_LENGTH = 30000;
export const ICE_CANDIDATE_MAX_LENGTH = 2000;
class EventError extends Error {
  constructor(public code: string, message: string) { super(message); }
}

/** lastMessageId utilizable como ID de documento de Firestore; si no, se ignora (no es un error). */
function validLastMessageId(value: unknown): string | undefined {
  if (typeof value !== "string") return undefined;
  const id = value.trim();
  if (!id || id.length > 1500 || id.includes("/") || id === "." || id === ".." || /^__.*__$/.test(id)) return undefined;
  return id;
}

/** Valida { type, sdp } y devuelve solo esos campos. */
function validSdp(value: any, type: "offer" | "answer") {
  if (!value || typeof value !== "object" || value.type !== type || typeof value.sdp !== "string" ||
      !value.sdp.trim() || value.sdp.length > SDP_MAX_LENGTH) {
    throw new EventError("INVALID_SIGNAL", `Envía una descripción SDP de tipo ${type} válida.`);
  }
  return { type, sdp: value.sdp as string };
}

/** Valida { audio, video, screen } (los tres booleanos) y devuelve solo esos campos. */
function validMediaState(value: any): MediaState {
  if (!value || typeof value !== "object" || typeof value.audio !== "boolean" ||
      typeof value.video !== "boolean" || typeof value.screen !== "boolean") {
    throw new EventError("INVALID_MEDIA_STATE", "Envía audio, video y screen como verdadero o falso.");
  }
  return { audio: value.audio, video: value.video, screen: value.screen };
}

/** Valida un RTCIceCandidateInit (o null = fin de candidatos) y devuelve solo sus campos conocidos. */
function validCandidate(value: any) {
  if (value === null) return null;
  const optionalText = (v: unknown) => v === undefined || v === null || (typeof v === "string" && v.length <= 256);
  if (!value || typeof value !== "object" || typeof value.candidate !== "string" || value.candidate.length > ICE_CANDIDATE_MAX_LENGTH ||
      !optionalText(value.sdpMid) || !optionalText(value.usernameFragment) ||
      !(value.sdpMLineIndex === undefined || value.sdpMLineIndex === null || (Number.isInteger(value.sdpMLineIndex) && value.sdpMLineIndex >= 0 && value.sdpMLineIndex < 1024))) {
    throw new EventError("INVALID_SIGNAL", "Envía un candidato ICE válido.");
  }
  return {
    candidate: value.candidate as string,
    sdpMid: value.sdpMid ?? null,
    sdpMLineIndex: value.sdpMLineIndex ?? null,
    ...(value.usernameFragment != null ? { usernameFragment: value.usernameFragment as string } : {}),
  };
}

export function createRealtimeServer(config: RealtimeConfig, deps: Dependencies) {
  const http = createHttpServer();
  const allowed = (origin?: string) => !origin || config.corsOrigins.includes(origin);
  const io = new Server(http, {
    cors: { origin: (origin, callback) => callback(null, allowed(origin)) },
    allowRequest: (req, callback) => callback(null, allowed(req.headers.origin)),
    maxHttpBufferSize: 32768,
    // US-12 · BE-05: latido más corto para detectar antes a un cliente caído y liberar sus recursos P2P.
    pingInterval: config.pingIntervalMs ?? DEFAULT_PING_INTERVAL_MS,
    pingTimeout: config.pingTimeoutMs ?? DEFAULT_PING_TIMEOUT_MS,
  });
  const presence = new Map<string, Map<string, Identity>>();
  const profileCache = new Map<string, PerfilVisual>();
  // Hora en que entró cada socket a cada sala: roomId -> socketId -> ms (US-09, para joinedAt).
  const joinedAt = new Map<string, Map<string, number>>();
  // Malla P2P por sala (T-03 · BE-03) y servidores ICE (T-03 · BE-02).
  const mesh = new PeerMesh();
  const iceServers = config.iceServers ?? [];
  /**
   * Libera todo lo P2P de un socket (US-12 · BE-05): lo quita de la malla de cada sala y avisa
   * peer-left a los demás para que cierren su RTCPeerConnection. Se puede llamar varias veces.
   */
  const releasePeer = (socketId: string, reason: PeerLeftReason, detail?: string) => {
    for (const { roomId, peer } of mesh.removeSocket(socketId)) {
      io.to(channel(roomId)).except(socketId).emit(EVENTS.peerLeft, { roomId, ...peer, reason, ...(detail ? { detail } : {}) } satisfies PeerLeftPayload);
    }
  };
  const channel = roomChannel;

  const snapshot = (roomId: string) => {
    const users = new Map<string, { uid: string; username: string; connections: number; iniciales?: string; avatar?: string }>();
    for (const user of presence.get(roomId)?.values() ?? []) {
      const previous = users.get(user.uid);
      const visual = profileCache.get(user.uid);
      users.set(user.uid, {
        uid: user.uid,
        username: user.username,
        connections: (previous?.connections ?? 0) + 1,
        ...(visual?.iniciales ? { iniciales: visual.iniciales } : {}),
        ...(visual?.avatar ? { avatar: visual.avatar } : {}),
      });
    }
    return { roomId, users: [...users.values()], count: users.size };
  };

  const publish = (roomId: string) => io.to(channel(roomId)).emit("presence:update", snapshot(roomId));
  /**
   * Listado de usuarios conectados (US-09 · BE-04): uno por usuario, ordenados por hora de entrada.
   * joinedAt es la entrada de su conexión más antigua que sigue en la sala.
   */
  const roomUsers = (roomId: string): RoomUsersPayload => {
    const users = new Map<string, RoomUser & { since: number }>();
    for (const [socketId, member] of presence.get(roomId) ?? []) {
      const since = joinedAt.get(roomId)?.get(socketId) ?? Date.now();
      const previous = users.get(member.uid);
      users.set(member.uid, {
        userId: member.uid, userName: member.username,
        connections: (previous?.connections ?? 0) + 1,
        since: Math.min(previous?.since ?? since, since), joinedAt: "",
      });
    }
    const list = [...users.values()].sort((a, b) => a.since - b.since || a.userId.localeCompare(b.userId))
      .map(({ since, ...user }) => ({ ...user, joinedAt: new Date(since).toISOString() }));
    return { roomId, users: list, count: list.length };
  };
  /** Transmite room-users a todos los sockets de la sala, incluido quien entra. */
  const publishRoomUsers = (roomId: string) => io.to(channel(roomId)).emit(EVENTS.roomUsers, roomUsers(roomId));

  /**
   * Mensajes que el cliente se perdió. Con lastMessageId válido de esa sala: los posteriores (máx. 200).
   * Sin él, o si no existe en la sala: los últimos 50. Nunca falla solo por un lastMessageId inválido.
   */
  async function missedMessages(roomId: string, lastMessageId: unknown): Promise<MessagePayload[]> {
    const last = validLastMessageId(lastMessageId);
    const after = last ? await deps.getMessagesAfter(roomId, last, MISSED_AFTER_LIMIT) : null;
    const messages = after ?? await deps.getLatestMessages(roomId, MISSED_LATEST_LIMIT);
    return messages.map(toMessagePayload);
  }

  io.use(createSocketAuthMiddleware(deps.authenticate));

  io.on("connection", socket => {
    const identity: Identity = socket.data.identity;
    const joined = new Set<string>();
    // Visible para evictRoom: al eliminar una sala hay que olvidar la pertenencia de cada socket.
    socket.data.joined = joined;

    // Registrar avatar enviado en el handshake inmediatamente al conectarse
    const avatarHandshake = typeof socket.handshake.auth?.avatar === "string" ? socket.handshake.auth.avatar.trim() : "";
    if (avatarHandshake) {
      const previo = profileCache.get(identity.uid);
      profileCache.set(identity.uid, {
        uid: identity.uid,
        username: identity.username,
        iniciales: previo?.iniciales ?? identity.username.slice(0, 2).toUpperCase(),
        avatar: avatarHandshake,
      });
    }

    let queue = Promise.resolve();
    let pending = 0;
    const timer = setTimeout(() => socket.disconnect(true), Math.max(0, Math.min(identity.expiresAt - Date.now(), 2147483647)));
    timer.unref();
    const participant = (roomId: string): ParticipantPayload => ({ roomId, userId: identity.uid, userName: identity.username });
    /** ¿Este usuario tiene alguna conexión (pestaña) en la sala? */
    const userPresent = (members: Map<string, Identity> | undefined) => [...(members?.values() ?? [])].some(m => m.uid === identity.uid);
    // Sale de la sala (room:leave o desconexión). participant-left solo cuando se va su última conexión.
    const remove = (roomId: string) => {
      joined.delete(roomId);
      const members = presence.get(roomId);
      const wasMember = members?.delete(socket.id) ?? false;
      joinedAt.get(roomId)?.delete(socket.id);
      if (!members?.size) { presence.delete(roomId); joinedAt.delete(roomId); }
      if (wasMember && !userPresent(members)) {
        io.to(channel(roomId)).emit(EVENTS.participantLeft, participant(roomId));
        publishRoomUsers(roomId); // el usuario ya no está: listado actualizado a quienes siguen
      }
      publish(roomId);
    };
    /** Sale de la malla P2P de la sala y avisa a los demás peers para que cierren su RTCPeerConnection. */
    const leaveMesh = (roomId: string, reason: PeerLeftReason) => {
      const peer = mesh.remove(roomId, socket.id);
      if (peer) socket.to(channel(roomId)).emit(EVENTS.peerLeft, { roomId, ...peer, reason } satisfies PeerLeftPayload);
    };
    /**
     * Señalización WebRTC: respuesta inmediata, sin la cola de Firestore, porque los candidatos ICE
     * llegan en ráfagas. Ack { ok, data | error } o realtime:error si no hay callback.
     */
    function registerSignal(name: string, action: (payload: any) => unknown) {
      socket.on(name, (payload: unknown, ack?: (result: unknown) => void) => {
        const respond = (result: unknown) => typeof ack === "function" ? ack(result) : socket.emit("realtime:error", result);
        try {
          if (!socket.connected || identity.expiresAt <= Date.now()) throw new EventError("UNAUTHORIZED", "Tu sesión expiró. Vuelve a iniciar sesión.");
          respond({ ok: true, data: action(payload) });
        } catch (error) {
          respond({ ok: false, error: error instanceof EventError
            ? { code: error.code, message: error.message }
            : { code: "SERVICE_UNAVAILABLE", message: "No se pudo completar la operación. Intenta nuevamente." } });
        }
      });
    }
    /** Registra un evento (y sus alias) con cola por socket, límite BUSY y ack { ok, data | error }. */
    function register(names: string[], action: (payload: any) => Promise<unknown>) {
      const handler = (payload: unknown, ack?: (result: unknown) => void) => {
        const respond = (result: unknown) => typeof ack === "function" ? ack(result) : socket.emit("realtime:error", result);
        if (pending >= 32) return respond({ ok: false, error: { code: "BUSY", message: "Espera antes de enviar más solicitudes." } });
        pending++;
        queue = queue.then(async () => {
          try {
            if (!socket.connected || identity.expiresAt <= Date.now()) throw new EventError("UNAUTHORIZED", "Tu sesión expiró. Vuelve a iniciar sesión.");
            const data = await action(payload);
            respond({ ok: true, data });
          } catch (error) {
            const known = error instanceof EventError || (error as any)?.code === "ROOM_NOT_FOUND";
            respond({ ok: false, error: known
              ? { code: (error as any).code, message: (error as Error).message }
              : { code: "SERVICE_UNAVAILABLE", message: "No se pudo completar la operación. Intenta nuevamente." } });
          } finally { pending--; }
        });
      };
      for (const name of names) socket.on(name, handler);
    }
    function roomId(payload: any): string {
      const id = payload?.roomId;
      if (typeof id !== "string" || !id.trim() || id.length > 128 || id.includes("/")) throw new EventError("INVALID_ROOM", "Indica un ID de sala válido.");
      return id.trim();
    }
    async function assertRoomExists(id: string) {
      if (!await deps.getRoomById(id)) throw new EventError("ROOM_NOT_FOUND", "La sala no existe.");
    }

    // join-room { roomId, lastMessageId? } (alias room:join). Entrar de nuevo no duplica la presencia:
    // se guarda por socket.id. El ack trae la presencia y los mensajes perdidos (missed).
    register([EVENTS.joinRoom, LEGACY_ALIASES[EVENTS.joinRoom]], async payload => {
      const id = roomId(payload);
      await assertRoomExists(id);
      if (!socket.connected) throw new EventError("DISCONNECTED", "La conexión se cerró.");
      await socket.join(channel(id));
      if (!socket.connected) return;
      // Mis salas: la primera vez que este socket entra a la sala se guarda como miembro al usuario
      // del token verificado (identity.uid, nunca datos del cliente). Es update + arrayUnion: no
      // duplica ni crea la sala. No bloquea la entrada: si falla, solo se registra un aviso.
      if (!joined.has(id) && deps.addRoomMember) {
        deps.addRoomMember(id, identity.uid).catch(() => console.warn(`No se pudo registrar el miembro de la sala ${id}.`));
      }
      joined.add(id);
      const members = presence.get(id) ?? new Map();
      // participant-joined solo si el usuario no estaba ya (repetir join-room u otra pestaña no lo duplica).
      const wasPresent = userPresent(members);
      members.set(socket.id, identity);
      presence.set(id, members);
      const times = joinedAt.get(id) ?? new Map<string, number>();
      if (!times.has(socket.id)) times.set(socket.id, Date.now());
      joinedAt.set(id, times);

      // Asegurar avatar del handshake en profileCache antes de consultar Firestore o publicar
      const avatarActual =
        typeof payload?.avatar === "string" && payload.avatar.trim()
          ? payload.avatar.trim()
          : typeof socket.handshake.auth?.avatar === "string"
            ? socket.handshake.auth.avatar.trim()
            : "";
      if (avatarActual) {
        const previo = profileCache.get(identity.uid);
        profileCache.set(identity.uid, {
          uid: identity.uid,
          username: identity.username,
          iniciales: previo?.iniciales ?? identity.username.slice(0, 2).toUpperCase(),
          avatar: avatarActual,
        });
      }

      // Precarga el perfil visual (iniciales y color de avatar) solo de quienes faltan en caché y si Firebase está activo
      const uidsSinCache = [...new Set([...members.values()].map((m) => m.uid))]
        .filter((uid) => !profileCache.get(uid)?.avatar);

      if (uidsSinCache.length > 0 && getApps().length > 0) {
        try {
          const perfiles = await obtenerPerfilesVisuales(uidsSinCache);
          for (const [uid, visual] of perfiles) {
            const previo = profileCache.get(uid);
            profileCache.set(uid, {
              ...visual,
              avatar: visual.avatar || previo?.avatar,
            });
          }
        } catch (err) {
          console.warn("No se pudieron cargar perfiles visuales desde Firestore:", err);
        }
      }

      if (!wasPresent) {
        io.to(channel(id)).emit(EVENTS.participantJoined, participant(id));
        publishRoomUsers(id); // usuario nuevo: listado actualizado a toda la sala
      }

      // Publicar presence:update DESPUÉS de actualizar profileCache con Firestore + handshake
      publish(id);

      // US-12: al reconectar, el cliente puede indicar su socket anterior. Si sigue vivo para el servidor
      // (el latido aún no lo detectó) y es del mismo usuario, se libera ya y se cierra, para que los demás
      // no queden con una conexión P2P fantasma.
      const previous = typeof payload?.previousSocketId === "string" ? io.of("/").sockets.get(payload.previousSocketId) : undefined;
      if (previous && previous.id !== socket.id && (previous.data.identity as Identity | undefined)?.uid === identity.uid) {
        releasePeer(previous.id, "replaced");
        previous.disconnect(true);
      }
      // Malla P2P: quien entra recibe los peers actuales y les envía la oferta; ellos reciben peer-joined.
      // Cada peer lleva su último estado de medios (MEDIA_OFF hasta que envíe webrtc:media-state).
      const self: Peer = { socketId: socket.id, userId: identity.uid, userName: identity.username, media: { ...MEDIA_OFF } };
      if (mesh.add(id, self).added) socket.to(channel(id)).emit(EVENTS.peerJoined, { roomId: id, ...self } satisfies PeerPayload);
      const peers = mesh.peers(id, socket.id);
      // Primero se une al canal y después se leen los perdidos: un mensaje que llegue en medio puede
      // venir en missed y también como new-message; el cliente descarta duplicados por id.
      return { ...snapshot(id), participants: roomUsers(id), socketId: socket.id, peers, iceServers, missed: await missedMessages(id, payload?.lastMessageId) };
    });

    register(["room:leave"], async payload => {
      const id = roomId(payload);
      leaveMesh(id, "left");
      await socket.leave(channel(id));
      remove(id);
      return { roomId: id };
    });

    // send-message { roomId, text } (alias message:send). Orden: sesión → sala existe → unido → texto.
    // Se guarda primero y solo si funcionó se emite new-message a esa sala (nunca a otras).
    register([EVENTS.sendMessage, LEGACY_ALIASES[EVENTS.sendMessage]], async payload => {
      const id = roomId(payload);
      await assertRoomExists(id);
      if (!joined.has(id)) throw new EventError("NOT_IN_ROOM", "Debes entrar a la sala antes de enviar mensajes.");
      const text = typeof payload?.text === "string" ? payload.text.trim() : "";
      if (!text || text.length > MESSAGE_TEXT_MAX_LENGTH) throw new EventError("INVALID_MESSAGE", `Escribe un mensaje de 1 a ${MESSAGE_TEXT_MAX_LENGTH} caracteres.`);
      const saved = await deps.createMessage(id, { userId: identity.uid, userName: identity.username, text });
      const message = toMessagePayload(saved);
      io.to(channel(id)).emit(EVENTS.newMessage, message);
      return message;
    });

    // get-room-users { roomId }: listado actual a pedido (por ejemplo, al volver a mostrar la pantalla).
    register([EVENTS.getRoomUsers], async payload => {
      const id = roomId(payload);
      if (!joined.has(id)) throw new EventError("NOT_IN_ROOM", "Debes entrar a la sala para ver quién está conectado.");
      return roomUsers(id);
    });

    // Consulta de presencia en lote para "Mis salas" (solo lectura, con avatar e iniciales reales)
    register([EVENTS.roomsPresence], async payload => {
      const ids = Array.isArray(payload?.roomIds)
        ? payload.roomIds
            .filter((v: unknown): v is string => typeof v === "string" && v.trim().length > 0 && v.length <= 128 && !v.includes("/"))
            .slice(0, 50)
        : [];

      const faltantes: string[] = [];
      for (const id of ids) {
        for (const member of presence.get(id.trim())?.values() ?? []) {
          if (!profileCache.has(member.uid)) faltantes.push(member.uid);
        }
      }

      if (faltantes.length > 0) {
        try {
          const nuevos = await obtenerPerfilesVisuales(faltantes);
          for (const [uid, perfil] of nuevos) profileCache.set(uid, perfil);
        } catch {
          // Si falla Firestore, se usa fallback con el username del token
        }
      }

      const result: Record<string, Array<{ uid: string; username: string; iniciales: string; avatar?: string }>> = {};
      for (const id of ids) {
        const cleanId = id.trim();
        const unique = new Map<string, { uid: string; username: string; iniciales: string; avatar?: string }>();
        for (const member of presence.get(cleanId)?.values() ?? []) {
          if (!unique.has(member.uid)) {
            const visual = profileCache.get(member.uid);
            unique.set(member.uid, {
              uid: member.uid,
              username: member.username,
              iniciales: visual?.iniciales ?? member.username.slice(0, 2).toUpperCase(),
              ...(visual?.avatar ? { avatar: visual.avatar } : {}),
            });
          }
        }
        result[cleanId] = [...unique.values()];
      }
      return result;
    });

    // --- WebRTC (T-03 · BE-01): el servidor reenvía la señal solo al peer indicado de la misma sala ---
    /** Valida sala, que ambos sockets estén en su malla, y devuelve el socket destino. */
    function signalTarget(payload: any) {
      const id = roomId(payload);
      if (!mesh.get(id, socket.id)) throw new EventError("NOT_IN_ROOM", "Debes entrar a la sala antes de iniciar la llamada.");
      const to = typeof payload?.to === "string" ? payload.to : "";
      const target = to && to !== socket.id && mesh.get(id, to) ? io.of("/").sockets.get(to) : undefined;
      if (!target) throw new EventError("PEER_NOT_FOUND", "El participante ya no está en la sala.");
      return { id, to, target };
    }
    const from = (id: string) => ({ roomId: id, from: socket.id, fromUserId: identity.uid, fromUserName: identity.username });

    registerSignal(EVENTS.webrtcOffer, payload => {
      const { id, to, target } = signalTarget(payload);
      target.emit(EVENTS.webrtcOffer, { ...from(id), sdp: validSdp(payload.sdp, "offer") });
      return { to };
    });
    registerSignal(EVENTS.webrtcAnswer, payload => {
      const { id, to, target } = signalTarget(payload);
      target.emit(EVENTS.webrtcAnswer, { ...from(id), sdp: validSdp(payload.sdp, "answer") });
      return { to };
    });
    registerSignal(EVENTS.webrtcIceCandidate, payload => {
      const { id, to, target } = signalTarget(payload);
      target.emit(EVENTS.webrtcIceCandidate, { ...from(id), candidate: validCandidate(payload.candidate) });
      return { to };
    });
    registerSignal(EVENTS.webrtcIceServers, () => ({ iceServers }));
    // US-12: webrtc:media-state { roomId, audio, video, screen }. El servidor guarda el último estado
    // del socket (lo entrega en peers del ack de join-room a quien entre después) y lo reenvía al resto
    // de la sala con el socketId y el userId del token, nunca los que envíe el cliente.
    registerSignal(EVENTS.webrtcMediaState, payload => {
      const id = roomId(payload);
      const media = validMediaState(payload);
      if (!mesh.setMedia(id, socket.id, media)) {
        throw new EventError("NOT_IN_ROOM", "Debes entrar a la sala antes de iniciar la llamada.");
      }

      // Exclusividad de pantalla compartida (US-14): si alguien empieza a presentar, apaga screen en los demás
      if (media.screen) {
        for (const other of mesh.peers(id, socket.id)) {
          if (other.media.screen) {
            const updatedOther = { ...other.media, screen: false };
            mesh.setMedia(id, other.socketId, updatedOther);
            io.to(channel(id)).emit(EVENTS.webrtcMediaState, {
              roomId: id,
              socketId: other.socketId,
              userId: other.userId,
              userName: other.userName,
              ...updatedOther,
            } satisfies MediaStatePayload);
          }
        }
      }

      socket.to(channel(id)).emit(EVENTS.webrtcMediaState, {
        roomId: id,
        socketId: socket.id,
        userId: identity.uid,
        userName: identity.username,
        ...media,
      } satisfies MediaStatePayload);
      return media;
    });

    // US-12 · BE-05: al detectar la desconexión (cierre, caída de red, latido sin respuesta o sesión
    // expirada) se liberan primero los recursos P2P y después la presencia.
    socket.on("disconnect", reason => {
      clearTimeout(timer);
      releasePeer(socket.id, "disconnected", reason);
      for (const id of [...joined]) remove(id);
    });
  });
  /**
   * Olvida una sala eliminada: borra su presencia y la quita de las salas unidas de cada socket,
   * para que no se pueda seguir enviando mensajes a ella. roomWatcher la llama antes de socketsLeave.
   */
  const evictRoom = (roomId: string) => {
    presence.delete(roomId);
    joinedAt.delete(roomId);
    mesh.deleteRoom(roomId); // room-deleted ya avisa a los clientes que cierren sus conexiones P2P
    for (const socket of io.of("/").sockets.values()) (socket.data.joined as Set<string> | undefined)?.delete(roomId);
  };
  return { http, io, evictRoom, mesh, releasePeer, close: () => new Promise<void>(resolve => io.close(() => resolve())) };
}