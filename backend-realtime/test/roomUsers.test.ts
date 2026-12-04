import { test } from "node:test";
import assert from "node:assert/strict";
import { io, Socket } from "socket.io-client";
import { Timestamp } from "firebase-admin/firestore";
import { createRealtimeServer, Dependencies } from "../src/realtime";

// US-09 · BE-04: listado actualizado de usuarios conectados al entrar o salir un participante.
const delay = (ms: number) => new Promise(r => setTimeout(r, ms));
const ack = (socket: Socket, event: string, data: unknown): Promise<any> => socket.timeout(3000).emitWithAck(event, data);
const nombres = (p: any) => p.users.map((u: any) => u.userId);

async function montar(t: any) {
  const deps: Dependencies = {
    async authenticate(token) { const uid = token.split("#")[0]; return { uid, username: `user-${uid}`, expiresAt: Date.now() + 60000 }; },
    async getRoomById(id) { return ["A", "B"].includes(id) ? { id } as any : null; },
    async createMessage(roomId, data) { return { id: "m", roomId, ...data, createdAt: Timestamp.now() }; },
    async getMessagesAfter() { return []; },
    async getLatestMessages() { return []; },
  };
  const server = createRealtimeServer({ port: 3001, corsOrigins: ["http://localhost:5173"] }, deps);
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
const escuchar = (s: Socket) => { const vistos: any[] = []; s.on("room-users", p => vistos.push(p)); return vistos; };

test("al entrar, toda la sala (incluido quien entra) recibe room-users actualizado; join-room trae participants", async t => {
  const { connect } = await montar(t);
  const ana = await connect("ana"), enB = await connect("carla");
  const vistosAna = escuchar(ana), vistosB = escuchar(enB);
  const primero = await ack(ana, "join-room", { roomId: "A" });
  await ack(enB, "join-room", { roomId: "B" });
  assert.deepEqual(nombres(primero.data.participants), ["ana"]);

  const beto = await connect("beto");
  const vistosBeto = escuchar(beto);
  const segundo = await ack(beto, "join-room", { roomId: "A" });
  await delay(60);
  assert.deepEqual(nombres(segundo.data.participants), ["ana", "beto"], "ordenados por hora de entrada");
  assert.deepEqual(vistosAna.map(nombres), [["ana"], ["ana", "beto"]]);
  assert.deepEqual(vistosBeto.map(nombres), [["ana", "beto"]]);
  assert.deepEqual(vistosB.map(nombres), [["carla"]], "la sala B solo recibe lo suyo");

  const usuario = vistosAna.at(-1).users[1];
  assert.deepEqual(Object.keys(usuario).sort(), ["connections", "joinedAt", "userId", "userName"]);
  assert.equal(usuario.userName, "user-beto");
  assert.equal(usuario.connections, 1);
  assert.ok(!Number.isNaN(Date.parse(usuario.joinedAt)));
  assert.equal(vistosAna.at(-1).count, 2);
});

test("otra pestaña o repetir join-room no reenvía el listado; cuenta las conexiones del usuario", async t => {
  const { connect } = await montar(t);
  const ana = await connect("ana"), beto = await connect("beto");
  await ack(ana, "join-room", { roomId: "A" }); await ack(beto, "join-room", { roomId: "A" });
  await delay(40);
  const vistosAna = escuchar(ana);
  await ack(beto, "join-room", { roomId: "A" });
  const betoTab = await connect("beto#2");
  await ack(betoTab, "join-room", { roomId: "A" });
  await delay(60);
  assert.deepEqual(vistosAna, [], "el listado de usuarios no cambió");
  const actual = await ack(ana, "get-room-users", { roomId: "A" });
  assert.deepEqual(actual.data.users.map((u: any) => [u.userId, u.connections]), [["ana", 1], ["beto", 2]]);
  assert.equal(actual.data.count, 2);
});

test("al salir (room:leave o desconexión de la última pestaña) los que siguen reciben el listado sin esa persona", async t => {
  const { connect } = await montar(t);
  const ana = await connect("ana"), beto = await connect("beto"), betoTab = await connect("beto#2"), dora = await connect("dora");
  for (const s of [ana, beto, betoTab, dora]) await ack(s, "join-room", { roomId: "A" });
  await delay(40);
  const vistosAna = escuchar(ana);

  betoTab.disconnect(); await delay(60);
  assert.deepEqual(vistosAna, [], "beto sigue con otra pestaña");
  beto.disconnect(); await delay(60);
  assert.deepEqual(vistosAna.map(nombres), [["ana", "dora"]]);

  await ack(dora, "room:leave", { roomId: "A" }); await delay(60);
  assert.deepEqual(vistosAna.map(nombres), [["ana", "dora"], ["ana"]]);
  await ack(dora, "room:leave", { roomId: "A" }); await delay(40);
  assert.equal(vistosAna.length, 2, "salir dos veces no lo repite");
});

test("get-room-users exige haber entrado a la sala", async t => {
  const { connect } = await montar(t);
  const ana = await connect("ana");
  assert.equal((await ack(ana, "get-room-users", { roomId: "A" })).error.code, "NOT_IN_ROOM");
  assert.equal((await ack(ana, "get-room-users", {})).error.code, "INVALID_ROOM");
});
