import { test } from "node:test";
import assert from "node:assert/strict";
import { io, Socket } from "socket.io-client";
import { Timestamp } from "firebase-admin/firestore";
import { createRealtimeServer, Dependencies } from "../src/realtime";

// Mis salas: join-room guarda al usuario del token verificado como miembro de la sala.
const delay = (ms: number) => new Promise(r => setTimeout(r, ms));
const ack = (socket: Socket, event: string, data: unknown): Promise<any> => socket.timeout(3000).emitWithAck(event, data);

async function montar(t: any, addRoomMember: Dependencies["addRoomMember"]) {
  const deps: Dependencies = {
    async authenticate(token) { const uid = token.split("#")[0]; return { uid, username: `user-${uid}`, expiresAt: Date.now() + 60000 }; },
    async getRoomById(id) { return id === "A" ? { id } as any : null; },
    addRoomMember,
    async createMessage(roomId, data) { return { id: "m", roomId, ...data, createdAt: Timestamp.now() }; },
    async getMessagesAfter() { return []; },
    async getLatestMessages() { return []; },
  };
  const server = createRealtimeServer({ port: 3001, corsOrigins: ["http://localhost:5173"], iceServers: [] }, deps);
  await new Promise<void>(r => server.http.listen(0, "127.0.0.1", r));
  const url = `http://127.0.0.1:${(server.http.address() as any).port}`;
  const clients: Socket[] = [];
  const connect = async (token: string) => {
    const s = io(url, { transports: ["websocket"], auth: { token }, extraHeaders: { Origin: "http://localhost:5173" }, reconnection: false });
    clients.push(s);
    await new Promise<void>((resolve, reject) => { s.once("connect", resolve); s.once("connect_error", reject); });
    return s;
  };
  t.after(async () => { clients.forEach(s => s.disconnect()); await server.close(); });
  return { connect };
}

test("join-room registra al usuario del token una vez por socket, aunque el cliente envíe otro uid", async t => {
  const registros: Array<[string, string]> = [];
  const { connect } = await montar(t, async (roomId, uid) => { registros.push([roomId, uid]); return true; });
  const beto = await connect("beto");
  await ack(beto, "join-room", { roomId: "A", uid: "intruso", userId: "intruso" });
  await ack(beto, "join-room", { roomId: "A" }); // la malla repite join-room: no vuelve a escribir
  await delay(50);
  assert.deepEqual(registros, [["A", "beto"]]);
});

test("join-room a una sala inexistente no registra nada (no crea la sala)", async t => {
  const registros: string[] = [];
  const { connect } = await montar(t, async roomId => { registros.push(roomId); return true; });
  const beto = await connect("beto");
  const r = await ack(beto, "join-room", { roomId: "no-existe" });
  assert.equal(r.ok, false); assert.equal(r.error.code, "ROOM_NOT_FOUND");
  assert.deepEqual(registros, []);
});

test("si falla el registro, la entrada a la sala sigue funcionando y el aviso no incluye el uid", async t => {
  const avisos: string[] = [];
  t.mock.method(console, "warn", (...args: unknown[]) => { avisos.push(args.map(String).join(" ")); });
  const { connect } = await montar(t, async () => { throw new Error("Firestore caído"); });
  const beto = await connect("beto");
  const r = await ack(beto, "join-room", { roomId: "A" });
  assert.equal(r.ok, true);
  await delay(50);
  assert.equal(avisos.length, 1);
  assert.ok(!avisos[0].includes("beto"));
});
