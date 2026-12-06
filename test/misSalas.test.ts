import { test, before, after, afterEach, mock } from "node:test";
import assert from "node:assert/strict";
import type { AddressInfo } from "node:net";
import type { Server } from "node:http";
import type { DecodedIdToken } from "firebase-admin/auth";
import { FieldValue, Timestamp } from "firebase-admin/firestore";
import { authDependencies } from "../src/middlewares/authMiddleware";
import { AppError } from "../src/middlewares/AppError";
import { roomDependencies } from "../src/services/roomService";
import { addRoomMember, createRoom, getRoomsForUser } from "../src/repositories/roomRepository";
import type { Room } from "../src/models/room";

// Mis salas: GET /rooms filtra por el uid del token; POST /rooms/:id/join guarda la membresía.
process.env.FIREBASE_PROJECT_ID ??= "qa-ci";
process.env.FIREBASE_CLIENT_EMAIL ??= "qa-ci@example.com";

const { repo, users } = roomDependencies;
const t = (s: number) => Timestamp.fromMillis(s * 1000);
const sala = (id = "sala-1", ownerUid = "host"): Room =>
  ({ id, name: "Cálculo", ownerUid, ownerUsername: "anfitrion", createdAt: t(1), updatedAt: t(1) });

let server: Server;
let base = "";

before(async () => {
  const { app } = await import("../src/app");
  server = app.listen(0, "127.0.0.1");
  await new Promise<void>(resolve => server.once("listening", resolve));
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});
after(() => new Promise<void>((resolve, reject) => server.close(e => e ? reject(e) : resolve())));
afterEach(() => mock.restoreAll());

function simular() {
  mock.method(authDependencies, "verifyFirebaseIdToken", async (token: unknown) => {
    if (token === "invalido") throw new AppError(401, "INVALID_TOKEN", "Sesión inválida.");
    return { uid: String(token) } as DecodedIdToken;
  });
  mock.method(repo, "getRoomsForUser", async (uid: string) => [sala(`de-${uid}`, uid)]);
  mock.method(repo, "getAllRooms", async () => { throw new Error("GET /rooms no debe listar todas las salas"); });
  mock.method(repo, "getRoomById", async (id: string) => id === "sala-1" ? sala() : null);
  mock.method(repo, "addRoomMember", async (id: string) => id === "sala-1");
  mock.method(repo, "createRoom", async (data: any) => ({ id: "nueva", ...data, createdAt: t(1), updatedAt: t(1) }));
  mock.method(repo, "updateRoom", async (id: string, data: any) => ({ ...sala(id), ...data }));
  mock.method(users, "findUserByUid", async (uid: string) => ({ uid, username: `user-${uid}` }) as any);
}

async function pedir(method: string, path: string, token?: string, body?: unknown, extra: Record<string, string> = {}) {
  const headers: Record<string, string> = { ...extra };
  if (token) headers.Authorization = `Bearer ${token}`;
  if (body !== undefined) headers["Content-Type"] = "application/json";
  const res = await fetch(base + path, { method, headers, body: body === undefined ? undefined : JSON.stringify(body) });
  return { status: res.status, json: await res.json().catch(() => null) as any };
}
const llamadas = (fn: unknown) => (fn as any).mock.calls as Array<{ arguments: unknown[] }>;

// --- GET /api/v1/rooms ------------------------------------------------------------

test("GET /rooms: 401 sin token o con token inválido", async () => {
  simular();
  assert.equal((await pedir("GET", "/api/v1/rooms")).status, 401);
  assert.equal((await pedir("GET", "/api/v1/rooms", "invalido")).status, 401);
  assert.equal(llamadas(repo.getRoomsForUser).length, 0);
});

test("GET /rooms: filtra por el uid del token e ignora cualquier uid enviado por el cliente", async () => {
  simular();
  const r = await pedir("GET", "/api/v1/rooms?uid=host&ownerUid=host", "nueva-cuenta", undefined, { "X-User-Id": "host" });
  assert.equal(r.status, 200);
  assert.deepEqual(r.json.map((s: Room) => s.id), ["de-nueva-cuenta"]);
  assert.deepEqual(llamadas(repo.getRoomsForUser).map(c => c.arguments[0]), ["nueva-cuenta"]);
  assert.equal(llamadas(repo.getAllRooms).length, 0, "nunca lista todas las salas");
});

// --- POST /api/v1/rooms/:roomId/join -------------------------------------------------

test("POST join: guarda como miembro al usuario del token (no el del cuerpo) y responde { id, name, hostId }", async () => {
  simular();
  const r = await pedir("POST", "/api/v1/rooms/%20sala-1%20/join", "beto", { uid: "otro", memberUids: ["x"] });
  assert.equal(r.status, 200);
  assert.deepEqual(r.json, { id: "sala-1", name: "Cálculo", hostId: "host" });
  assert.deepEqual(llamadas(repo.addRoomMember).map(c => c.arguments.slice(0, 2)), [["sala-1", "beto"]]);
});

test("POST join: 404 si la sala no existe, sin escribir nada", async () => {
  simular();
  const r = await pedir("POST", "/api/v1/rooms/no-existe/join", "beto");
  assert.equal(r.status, 404); assert.equal(r.json.error.code, "ROOM_NOT_FOUND");
  assert.equal(llamadas(repo.addRoomMember).length, 0);
});

test("POST join: 404 si la sala se elimina entre la lectura y la escritura", async () => {
  simular();
  mock.method(repo, "addRoomMember", async () => false);
  const r = await pedir("POST", "/api/v1/rooms/sala-1/join", "beto");
  assert.equal(r.status, 404); assert.equal(r.json.error.code, "ROOM_NOT_FOUND");
});

test("POST join: 404 con ID vacío o inválido, sin consultar Firestore; 401 sin token", async () => {
  simular();
  for (const path of ["/api/v1/rooms//join", "/api/v1/rooms/%20%20/join", "/api/v1/rooms/__x__/join"]) {
    assert.equal((await pedir("POST", path, "beto")).status, 404, path);
  }
  assert.equal(llamadas(repo.getRoomById).length, 0);
  assert.equal((await pedir("POST", "/api/v1/rooms/sala-1/join")).status, 401);
  assert.equal(llamadas(repo.addRoomMember).length, 0);
});

test("GET join sigue funcionando y solo lee (no guarda membresía)", async () => {
  simular();
  const r = await pedir("GET", "/api/v1/rooms/sala-1/join", "beto");
  assert.equal(r.status, 200);
  assert.equal(llamadas(repo.addRoomMember).length, 0);
});

// --- memberUids no se puede tocar desde el cuerpo -------------------------------------------

test("POST /rooms: memberUids (y otros campos) del cuerpo se ignoran", async () => {
  simular();
  const r = await pedir("POST", "/api/v1/rooms", "ana", { name: "Física", memberUids: ["intruso"], ownerUid: "otro" });
  assert.equal(r.status, 201);
  assert.deepEqual(llamadas(repo.createRoom)[0].arguments[0], { name: "Física", ownerUid: "ana", ownerUsername: "user-ana" });
  assert.equal("memberUids" in r.json, false);
});

for (const method of ["PUT", "PATCH"]) {
  test(`${method} /rooms/:id: memberUids del cuerpo se ignora; solo se cambia el nombre`, async () => {
    simular();
    const r = await pedir(method, "/api/v1/rooms/sala-1", "host", { name: "Nuevo", memberUids: ["intruso"], ownerUid: "otro" });
    assert.equal(r.status, 200);
    assert.deepEqual(llamadas(repo.updateRoom)[0].arguments, ["sala-1", { name: "Nuevo" }]);
  });
}

// --- Repositorio con un Firestore simulado ----------------------------------------------------

type Doc = Record<string, unknown>;
function firestoreFalso(docs: Record<string, Doc>) {
  const escrituras: Array<{ op: string; id: string; data: any }> = [];
  const snap = (id: string) => ({ id, exists: id in docs, data: () => docs[id] ? { ...docs[id] } : undefined, get: (k: string) => docs[id]?.[k] });
  const db: any = {
    collection: () => ({
      doc: (id = "auto-id") => ({
        id,
        get: async () => snap(id),
        set: async (data: Doc) => { escrituras.push({ op: "set", id, data }); docs[id] = data; },
        update: async (data: Doc) => {
          escrituras.push({ op: "update", id, data });
          if (!(id in docs)) throw Object.assign(new Error("NOT_FOUND"), { code: 5 });
        },
      }),
      where: (campo: string, op: string, valor: string) => ({
        get: async () => ({
          docs: Object.keys(docs)
            .filter(id => op === "==" ? docs[id][campo] === valor : ((docs[id][campo] as string[] | undefined) ?? []).includes(valor))
            .map(snap),
        }),
      }),
    }),
  };
  return { db, escrituras };
}

test("repo.getRoomsForUser: dueño + miembro, sin duplicados, de la más reciente a la más antigua y sin memberUids", async () => {
  const { db } = firestoreFalso({
    propia: { name: "Propia", ownerUid: "ana", ownerUsername: "ana", memberUids: ["ana"], createdAt: t(10), updatedAt: t(10) },
    antigua: { name: "Antigua sin memberUids", ownerUid: "ana", ownerUsername: "ana", createdAt: t(1), updatedAt: t(1) },
    unida: { name: "Unida", ownerUid: "beto", ownerUsername: "beto", memberUids: ["beto", "ana"], createdAt: t(20), updatedAt: t(20) },
    ajena: { name: "Ajena", ownerUid: "beto", ownerUsername: "beto", memberUids: ["beto"], createdAt: t(30), updatedAt: t(30) },
  });
  const salas = await getRoomsForUser("ana", db);
  assert.deepEqual(salas.map(s => s.id), ["unida", "propia", "antigua"]);
  for (const s of salas) assert.deepEqual(Object.keys(s).sort(), ["createdAt", "id", "name", "ownerUid", "ownerUsername", "updatedAt"]);
  assert.deepEqual(await getRoomsForUser("cuenta-nueva", db), [], "una cuenta nueva no ve salas ajenas");
});

test("repo.createRoom guarda al dueño como primer miembro y no lo devuelve", async () => {
  const { db, escrituras } = firestoreFalso({});
  const sala = await createRoom({ name: "Química", ownerUid: "ana", ownerUsername: "ana" }, db);
  assert.deepEqual(escrituras[0].data.memberUids, ["ana"]);
  assert.equal("memberUids" in sala, false);
});

test("repo.addRoomMember usa update + arrayUnion (no crea la sala) y devuelve false si no existe", async () => {
  const { db, escrituras } = firestoreFalso({ "sala-1": { name: "x", ownerUid: "host" } });
  assert.equal(await addRoomMember("sala-1", "beto", db), true);
  assert.equal(escrituras[0].op, "update");
  assert.ok(escrituras[0].data.memberUids.isEqual(FieldValue.arrayUnion("beto")));
  assert.equal(await addRoomMember("borrada", "beto", db), false);
  assert.ok(escrituras.every(e => e.op === "update"), "nunca usa set");
});

test("repo.addRoomMember propaga errores que no son NOT_FOUND", async () => {
  const db: any = { collection: () => ({ doc: () => ({ update: async () => { throw Object.assign(new Error("x"), { code: 14 }); } }) }) };
  await assert.rejects(addRoomMember("sala-1", "beto", db), /x/);
});

