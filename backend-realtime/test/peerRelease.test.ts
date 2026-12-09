import { test } from "node:test";
import assert from "node:assert/strict";
import { io, Socket } from "socket.io-client";
import { Timestamp } from "firebase-admin/firestore";
import { createRealtimeServer, Dependencies } from "../src/realtime";
import { readConfig } from "../src/config";

// US-12 · BE-05: liberación de recursos P2P en el servidor al detectar la desconexión del cliente.
const delay = (ms: number) => new Promise(r => setTimeout(r, ms));
const ack = (socket: Socket, event: string, data: unknown): Promise<any> => socket.timeout(3000).emitWithAck(event, data);
const offer = { type: "offer", sdp: "v=0\r\n" };

async function montar(t: any, opciones: { pingIntervalMs?: number; pingTimeoutMs?: number; duracionSesion?: number } = {}) {
  const deps: Dependencies = {
    async authenticate(token) {
      const uid = token.split("#")[0];
      return { uid, username: `user-${uid}`, expiresAt: Date.now() + (token.endsWith("#corta") ? opciones.duracionSesion ?? 300 : 60000) };
    },
    async getRoomById(id) { return ["A", "B"].includes(id) ? { id } as any : null; },
    async createMessage(roomId, data) { return { id: "m", roomId, ...data, createdAt: Timestamp.now() }; },
    async getMessagesAfter() { return []; },
    async getLatestMessages() { return []; },
  };
  const server = createRealtimeServer({ port: 3001, corsOrigins: ["http://localhost:5173"], pingIntervalMs: opciones.pingIntervalMs, pingTimeoutMs: opciones.pingTimeoutMs }, deps);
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
  return { connect, server };
}
const escuchar = (s: Socket) => { const vistos: any[] = []; s.on("peer-left", p => vistos.push(p)); return vistos; };

test("al desconectarse, sale de la malla de todas sus salas y los peers reciben peer-left con reason disconnected", async t => {
  const { connect, server } = await montar(t);
  const ana = await connect("ana"), beto = await connect("beto"), dora = await connect("dora");
  await ack(ana, "join-room", { roomId: "A" }); await ack(ana, "join-room", { roomId: "B" });
  await ack(beto, "join-room", { roomId: "A" }); await ack(dora, "join-room", { roomId: "B" });
  const vistosBeto = escuchar(beto), vistosDora = escuchar(dora);
  const anaId = ana.id;

  ana.disconnect();
  await delay(80);
  assert.deepEqual(vistosBeto, [{ roomId: "A", socketId: anaId, userId: "ana", userName: "user-ana", media: { audio: false, video: false, screen: false }, reason: "disconnected", detail: "client namespace disconnect" }]);
  assert.deepEqual(vistosDora.map(p => [p.roomId, p.socketId, p.reason]), [["B", anaId, "disconnected"]]);
  assert.deepEqual(server.mesh.peers("A").map(p => p.socketId), [beto.id]);
  assert.deepEqual(server.mesh.peers("B").map(p => p.socketId), [dora.id]);
  assert.equal((await ack(beto, "webrtc-offer", { roomId: "A", to: anaId, sdp: offer })).error.code, "PEER_NOT_FOUND", "no se reenvía señal a un peer liberado");
});

test("desconectarse después de room:leave o de eliminar la sala no repite peer-left", async t => {
  const { connect, server } = await montar(t);
  const ana = await connect("ana"), beto = await connect("beto"), dora = await connect("dora");
  for (const s of [ana, beto, dora]) await ack(s, "join-room", { roomId: "A" });
  const vistosBeto = escuchar(beto);
  await ack(ana, "room:leave", { roomId: "A" });
  ana.disconnect();
  await delay(80);
  assert.deepEqual(vistosBeto.map(p => p.reason), ["left"]);

  server.evictRoom("A");
  dora.disconnect();
  await delay(80);
  assert.deepEqual(vistosBeto.map(p => p.reason), ["left"], "room-deleted ya cerró la sala");
});

test("una caída de red sin aviso se detecta con el latido y libera la malla", async t => {
  const { connect, server } = await montar(t, { pingIntervalMs: 100, pingTimeoutMs: 100 });
  const ana = await connect("ana"), beto = await connect("beto");
  await ack(ana, "join-room", { roomId: "A" }); await ack(beto, "join-room", { roomId: "A" });
  const vistosBeto = escuchar(beto);
  const anaId = ana.id;
  // El cliente deja de responder los ping sin cerrar la conexión (como una red que se cae).
  (ana.io.engine as any)._sendPacket = () => {};
  await delay(600);
  assert.deepEqual(vistosBeto.map(p => [p.socketId, p.reason, p.detail]), [[anaId, "disconnected", "ping timeout"]]);
  assert.deepEqual(server.mesh.peers("A").map(p => p.socketId), [beto.id]);
});

test("al expirar la sesión se libera la malla", async t => {
  const { connect, server } = await montar(t, { duracionSesion: 300 });
  const ana = await connect("ana#corta"), beto = await connect("beto");
  await ack(ana, "join-room", { roomId: "A" }); await ack(beto, "join-room", { roomId: "A" });
  const vistosBeto = escuchar(beto);
  await delay(500);
  assert.deepEqual(vistosBeto.map(p => [p.userId, p.reason]), [["ana", "disconnected"]]);
  assert.deepEqual(server.mesh.peers("A").map(p => p.socketId), [beto.id]);
});

test("al reconectar con previousSocketId se libera y cierra el socket anterior del mismo usuario", async t => {
  const { connect, server } = await montar(t);
  const viejo = await connect("ana"), beto = await connect("beto"), intruso = await connect("eva");
  await ack(viejo, "join-room", { roomId: "A" }); await ack(beto, "join-room", { roomId: "A" });
  const vistosBeto = escuchar(beto);
  const viejoId = viejo.id;

  // Otro usuario no puede liberar el socket de ana
  await ack(intruso, "join-room", { roomId: "A", previousSocketId: viejoId });
  assert.ok(server.mesh.get("A", viejoId!), "el socket de ana sigue");

  const nuevo = await connect("ana");
  const r = await ack(nuevo, "join-room", { roomId: "A", previousSocketId: viejoId });
  await delay(80);
  assert.equal(r.data.peers.some((p: any) => p.socketId === viejoId), false, "el peer fantasma no aparece");
  assert.deepEqual(vistosBeto.filter(p => p.socketId === viejoId).map(p => p.reason), ["replaced"], "un solo peer-left");
  assert.equal(viejo.connected, false, "el socket anterior se cerró");
  assert.equal(server.mesh.get("A", viejoId!), undefined);
});

test("el latido se configura con variables de entorno", () => {
  assert.deepEqual(
    (({ pingIntervalMs, pingTimeoutMs }) => ({ pingIntervalMs, pingTimeoutMs }))(readConfig({ CORS_ORIGINS: "http://localhost:5173" })),
    { pingIntervalMs: 10000, pingTimeoutMs: 5000 });
  const c = readConfig({ CORS_ORIGINS: "http://localhost:5173", SOCKET_PING_INTERVAL_MS: "20000", SOCKET_PING_TIMEOUT_MS: "8000" });
  assert.equal(c.pingIntervalMs, 20000); assert.equal(c.pingTimeoutMs, 8000);
  assert.throws(() => readConfig({ CORS_ORIGINS: "http://localhost:5173", SOCKET_PING_TIMEOUT_MS: "10" }), /SOCKET_PING_TIMEOUT_MS/);
});
