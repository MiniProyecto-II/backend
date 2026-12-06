
import { getDb } from "../config/firebase";
import { DocumentReference, DocumentSnapshot, FieldValue, Firestore, Timestamp } from "firebase-admin/firestore";
import {
  Room,
  CreateRoomData,
  UpdateRoomData,
  ROOM_MEMBERS_FIELD
} from "../models/room";
import { AppError } from "../middlewares/AppError";

const COLLECTION_NAME = "rooms";
const MESSAGES_COLLECTION = "messages";

/** Máximo de operaciones que admite un WriteBatch de Firestore. */
export const FIRESTORE_BATCH_LIMIT = 500;

/**
 * Convierte un documento en Room con una lista cerrada de campos: memberUids (y cualquier otro
 * campo interno) nunca sale en una respuesta de la API.
 */
function toRoom(doc: DocumentSnapshot): Room {
  const data = doc.data() ?? {};
  return {
    id: doc.id,
    name: data.name,
    ownerUid: data.ownerUid,
    ownerUsername: data.ownerUsername,
    createdAt: data.createdAt,
    updatedAt: data.updatedAt
  } as Room;
}

const millis = (value: unknown) => value instanceof Timestamp ? value.toMillis() : 0;

/** Crear una sala con ID automático generado en el backend. El dueño es su primer miembro. */
export async function createRoom(
  data: CreateRoomData,
  db: Pick<Firestore, "collection"> = getDb()
): Promise<Room> {
  const docRef = db.collection(COLLECTION_NAME).doc();
  const now = Timestamp.now();

  const room: Room = {
    id: docRef.id,
    ...data,
    createdAt: now,
    updatedAt: now
  };

  await docRef.set({
    name: room.name,
    ownerUid: room.ownerUid,
    ownerUsername: room.ownerUsername,
    [ROOM_MEMBERS_FIELD]: [room.ownerUid],
    createdAt: room.createdAt,
    updatedAt: room.updatedAt
  });

  return room;
}

/** Obtener una sala por su ID. */
export async function getRoomById(
  roomId: string
): Promise<Room | null> {
  const doc = await getDb()
    .collection(COLLECTION_NAME)
    .doc(roomId)
    .get();

  if (!doc.exists) return null;

  return toRoom(doc);
}

/** Obtener todas las salas. Solo para procesos internos (p. ej. eliminar cuenta), nunca para listar. */
export async function getAllRooms(): Promise<Room[]> {
  const snapshot = await getDb()
    .collection(COLLECTION_NAME)
    .get();

  return snapshot.docs.map(toRoom);
}

/**
 * Salas de un usuario (Mis salas): las que creó (ownerUid) y aquellas en las que está en
 * memberUids. Son dos consultas porque las salas antiguas no tienen memberUids; se unen sin
 * duplicados y se ordenan de la más reciente a la más antigua.
 */
export async function getRoomsForUser(
  uid: string,
  db: Pick<Firestore, "collection"> = getDb()
): Promise<Room[]> {
  const rooms = db.collection(COLLECTION_NAME);
  const [owned, joined] = await Promise.all([
    rooms.where("ownerUid", "==", uid).get(),
    rooms.where(ROOM_MEMBERS_FIELD, "array-contains", uid).get()
  ]);
  const byId = new Map<string, Room>();
  for (const doc of [...owned.docs, ...joined.docs]) byId.set(doc.id, toRoom(doc));
  return [...byId.values()].sort((a, b) => millis(b.createdAt) - millis(a.createdAt));
}

/**
 * Registra a un usuario como miembro de una sala (arrayUnion: repetirlo no duplica).
 * Usa update, que falla si la sala no existe, así que nunca crea una sala. No toca updatedAt:
 * unirse no es editar la sala. Devuelve false si la sala no existe.
 */
export async function addRoomMember(
  roomId: string,
  uid: string,
  db: Pick<Firestore, "collection"> = getDb()
): Promise<boolean> {
  try {
    await db
      .collection(COLLECTION_NAME)
      .doc(roomId)
      .update({ [ROOM_MEMBERS_FIELD]: FieldValue.arrayUnion(uid) });
    return true;
  } catch (error) {
    // 5 = NOT_FOUND de Firestore: la sala no existe (o se eliminó en medio).
    if ((error as { code?: unknown }).code === 5) return false;
    throw error;
  }
}

/** Actualizar los datos permitidos de una sala (también actualiza updatedAt). */
export async function updateRoom(
  roomId: string,
  data: UpdateRoomData
): Promise<Room> {
  const docRef = getDb()
    .collection(COLLECTION_NAME)
    .doc(roomId);

  const snapshot = await docRef.get();

  if (!snapshot.exists) {
    throw new AppError(
      404,
      "ROOM_NOT_FOUND",
      "La sala no existe."
    );
  }

  await docRef.update({
    ...data,
    updatedAt: Timestamp.now()
  });

  const updated = await docRef.get();

  return toRoom(updated);
}

/**
 * Borra la sala y todos sus mensajes con WriteBatch (máximo 500 operaciones por lote).
 *
 * El primer lote incluye el documento de la sala: en cuanto se confirma, la transacción de
 * createMessage ya no puede añadir mensajes, así que los lotes siguientes vacían una colección
 * que no vuelve a crecer y no quedan mensajes huérfanos. Devuelve cuántos lotes se usaron.
 */
export async function deleteRoomWithMessages(
  db: Pick<Firestore, "batch">,
  roomRef: DocumentReference,
  batchLimit = FIRESTORE_BATCH_LIMIT
): Promise<number> {
  const messages = roomRef.collection(MESSAGES_COLLECTION);
  let includeRoom = true;
  let pageSize = batchLimit - 1;
  let batches = 0;

  for (;;) {
    const page = await messages.limit(pageSize).get();
    if (!includeRoom && page.empty) break;

    const batch = db.batch();
    if (includeRoom) batch.delete(roomRef);
    page.docs.forEach((doc) => batch.delete(doc.ref));
    await batch.commit();
    batches++;

    if (page.size < pageSize) break;
    includeRoom = false;
    pageSize = batchLimit;
  }

  return batches;
}

/** Eliminar una sala junto con todos sus mensajes. Devuelve la sala tal como estaba. */
export async function deleteRoom(
  roomId: string
): Promise<Room> {
  const db = getDb();
  const docRef = db
    .collection(COLLECTION_NAME)
    .doc(roomId);

  const snapshot = await docRef.get();

  if (!snapshot.exists) {
    throw new AppError(
      404,
      "ROOM_NOT_FOUND",
      "La sala no existe."
    );
  }

  const room = toRoom(snapshot);
  await deleteRoomWithMessages(db, docRef);
  return room;
}
