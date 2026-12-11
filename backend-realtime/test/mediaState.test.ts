import { test } from "node:test";
import assert from "node:assert/strict";
import { io, Socket } from "socket.io-client";
import { Timestamp } from "firebase-admin/firestore";
import { createRealtimeServer, Dependencies } from "../src/realtime";

// US-12: webrtc:media-state. Cada peer declara qué envía (micrófono, cámara, pantalla); el servidor
// lo guarda y lo reenvía. Así los demás no tienen que deducirlo de las pistas, algo que falla en
// Firefox (la pista remota no pasa a muted cuando el otro deja de enviarla).
const delay = (ms: number) => new Promise(r => setTimeout(r, ms));
const ack = (socket: Socket, event: string, data: unknown): Promise<any> => socket.timeout(3000).emitWithAck(event, data);
const OFF = { audio: false, video: false, screen: false };

async function montar(t: any) {
  const deps: Dependencies = {
    async authenticate(token) { const uid = token.split("#")[0]; return { uid, username: `user-${uid}`, expiresAt: Date.now() + 60000 }; },
    async getRoomById(id) { return ["A", "B"].includes(id) ? { id } as any : null; },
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
function escuchar(s: Socket, evento: string) {
  const vistos: any[] = [];
  s.on(evento, p => vistos.push(p));
  return vistos;
}

test("media-state llega a los demás de la sala con el socketId y el userId del servidor, no a quien lo envía ni a otras salas", async t => {
  const { connect } = await montar(t);
  const ana = await connect("ana"), beto = await connect("beto"), carla = await connect("carla");
  await ack(ana, "join-room", { roomId: "A" });
  await ack(beto, "join-room", { roomId: "A" });
  await ack(carla, "join-room", { roomId: "B" });
  const vistosAna = escuchar(ana, "webrtc:media-state"), vistosBeto = escuchar(beto, "webrtc:media-state"), vistosCarla = escuchar(carla, "webrtc:media-state");

  const r = await ack(ana, "webrtc:media-state", { roomId: "A", audio: true, video: true, screen: false, socketId: "falso", userId: "intruso" });
  assert.deepEqual(r, { ok: true, data: { audio: true, video: true, screen: false } });
  await delay(50);
  assert.deepEqual(vistosBeto, [
    { roomId: "A", socketId: ana.id, userId: "ana", userName: "user-ana", audio: true, video: true, screen: false }
  ]);
  assert.deepEqual(vistosAna, [], "quien lo envía no lo recibe");
  assert.deepEqual(vistosCarla, [], "otra sala no recibe nada");
});

test("apagar la cámara y dejar de compartir se reenvía al instante", async t => {
  const { connect } = await montar(t);
  const ana = await connect("ana"), beto = await connect("beto");
  for (const s of [ana, beto]) await ack(s, "join-room", { roomId: "A" });
  const vistos = escuchar(beto, "webrtc:media-state");
  await ack(ana, "webrtc:media-state", { roomId: "A", audio: false, video: true, screen: true });
  await ack(ana, "webrtc:media-state", { roomId: "A", audio: false, video: false, screen: false });
  await delay(50);
  assert.deepEqual(vistos.map(v => [v.video, v.screen]), [[true, true], [false, false]]);
});

test("quien entra después recibe el último estado de cada peer en el ack de join-room; repetir join-room lo conserva", async t => {
  const { connect } = await montar(t);
  const ana = await connect("ana");
  const primero = await ack(ana, "join-room", { roomId: "A" });
  assert.deepEqual(primero.data.peers, []);
  await ack(ana, "webrtc:media-state", { roomId: "A", audio: true, video: false, screen: true });
  await ack(ana, "join-room", { roomId: "A" }); // la malla repite join-room
  const vistos = escuchar(ana, "peer-joined");
  const beto = await connect("beto");
  const segundo = await ack(beto, "join-room", { roomId: "A" });
  await delay(50);
  assert.deepEqual(segundo.data.peers, [{ socketId: ana.id, userId: "ana", userName: "user-ana", media: { audio: true, video: false, screen: true } }]);
  assert.deepEqual(vistos, [{ roomId: "A", socketId: beto.id, userId: "beto", userName: "user-beto", media: OFF }], "quien entra empieza con todo apagado");
});

test("rechaza estados inválidos y a quien no está en la malla de la sala", async t => {
  const { connect } = await montar(t);
  const ana = await connect("ana"), beto = await connect("beto");
  await ack(ana, "join-room", { roomId: "A" });
  await ack(beto, "join-room", { roomId: "A" });
  const vistos = escuchar(beto, "webrtc:media-state");
  for (const malo of [
    { roomId: "A", audio: true, video: false },
    { roomId: "A", audio: "true", video: false, screen: false },
    { roomId: "A", audio: 1, video: 0, screen: 0 },
    null,
  ]) {
    const r = await ack(ana, "webrtc:media-state", malo);
    assert.equal(r.ok, false, JSON.stringify(malo));
    assert.ok(["INVALID_MEDIA_STATE", "INVALID_ROOM"].includes(r.error.code), r.error.code);
  }
  const fuera = await ack(ana, "webrtc:media-state", { roomId: "B", audio: true, video: true, screen: true });
  assert.equal(fuera.error.code, "NOT_IN_ROOM");
  await delay(50);
  assert.deepEqual(vistos, [], "nada inválido se reenvía");
});

test("al compartir pantalla, si otro usuario estaba presentando su estado screen pasa a false", async t => {
  const { connect } = await montar(t);
  const ana = await connect("ana"), beto = await connect("beto");
  for (const s of [ana, beto]) await ack(s, "join-room", { roomId: "A" });
  const vistosAna = escuchar(ana, "webrtc:media-state");

  await ack(ana, "webrtc:media-state", { roomId: "A", audio: true, video: false, screen: true });
  await ack(beto, "webrtc:media-state", { roomId: "A", audio: true, video: false, screen: true });
  await delay(50);

  assert.equal(vistosAna.some(v => v.userId === "ana" && v.screen === false), true);
  assert.equal(vistosAna.some(v => v.userId === "beto" && v.screen === true), true);
});
