import { Timestamp } from "firebase-admin/firestore";

/** Longitud máxima del nombre de una sala (la misma que limita el frontend al crear). */
export const ROOM_NAME_MAX_LENGTH = 60;

/**
 * Sala tal como la devuelve la API. No incluye memberUids: la membresía solo vive en Firestore
 * y nunca sale en una respuesta.
 */
export interface Room {
    id: string;
    name: string;
    ownerUid: string;
    ownerUsername: string;
    createdAt: Timestamp;
    updatedAt: Timestamp;
}

/**
 * Campo de Firestore con los uid de quienes crearon la sala o entraron en ella (Mis salas).
 * Solo lo escribe el backend: el dueño al crear y cada usuario al unirse (uid del token).
 * Las salas antiguas pueden no tenerlo.
 */
export const ROOM_MEMBERS_FIELD = "memberUids";

export type CreateRoomData = Pick<
Room,
"name" | "ownerUid" | "ownerUsername">;

export type UpdateRoomData = Partial<Pick<Room, "name">>;

/** Respuesta de GET /api/v1/rooms/:roomId/join: solo lo necesario para entrar (sin correos ni participantes). */
export interface RoomJoinInfo {
    id: string;
    name: string;
    /** uid del anfitrión (ownerUid de la sala). */
    hostId: string;
}

/** Respuesta de DELETE /api/v1/rooms/:roomId. */
export interface DeletedRoom {
    id: string;
    name: string;
    deleted: true;
}
