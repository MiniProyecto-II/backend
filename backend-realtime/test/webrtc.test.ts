import { test } from "node:test";
import assert from "node:assert/strict";
import { io, Socket } from "socket.io-client";
import { Timestamp } from "firebase-admin/firestore";
import { createRealtimeServer, Dependencies } from "../src/realtime";
import { readConfig } from "../src/config";
import { readIceServers, ICE_EMPTY_WARNING } from "../../src/config/iceServers";

// T-03: señalización WebRTC (BE-01), servidores ICE (BE-02) y malla P2P (BE-03).
const delay = (ms: number) => new Promise(r => setTimeout(r, ms));
const ack = (socket: Socket, event: string, data: unknown): Promise<any> => socket.timeout(3000).emitWithAck(event, data);
const offer = { type: "offer", sdp: "v=0\r\no=- 1 2 IN IP4 127.0.0.1\r\n" };
const answer = { type: "answer", sdp: "v=0\r\no=- 3 4 IN IP4 127.0.0.1\r\n" };
const candidate = { candidate: "candidate:1 1 udp 2122260223 192.168.1.2 54321 typ host", sdpMid: "0", sdpMLineIndex: 0 };
const turn = { urls: ["turn:turn.ejemplo.com:3478"], username: "u", credential: "c" };

async function montar(t: any) {
  const deps: Dependencies = {
    async authenticate(token) { const uid = token.split("#")[0]; return { uid, username: `user-${uid}`, expiresAt: Date.now() + 60000 }; },
    async getRoomById(id) { return ["A", "B"].includes(id) ? { id } as any : null; },
    async createMessage(roomId, data) { return { id: "m", roomId, ...data, createdAt: Timestamp.now() }; },
    async getMessagesAfter() { return []; },
    async getLatestMessages() { return []; },
  };
  const iceServers = [{ urls: ["stun:stun.ejemplo.com:3478"] }, turn];
  const server = createRealtimeServer({ port: 3001, corsOrigins: ["http://localhost:5173"], iceServers }, deps);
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
  return { connect, server, iceServers };
}
function escuchar(s: Socket, eventos: string[]) {
  const vistos: Array<[string, any]> = [];
  for (const e of eventos) s.on(e, p => vistos.push([e, p]));
  return vistos;
}

test("BE-02: lee STUN/TURN de variables de entorno y valida la configuración", () => {
  const avisos: string[] = [];
  assert.deepEqual(readIceServers({}, m => avisos.push(m)), [], "sin variables no hay servidores por defecto");
  assert.deepEqual(avisos, [ICE_EMPTY_WARNING], "y se advierte que la lista está vacía");
  assert.deepEqual(readIceServers({ ICE_TURN_URLS: "turn:t.com:3478", ICE_TURN_USERNAME: "u", ICE_TURN_CREDENTIAL: "c" }, m => avisos.push(m)),
    [{ urls: ["turn:t.com:3478"], username: "u", credential: "c" }], "solo TURN: sin STUN añadido");
  assert.equal(avisos.length, 1, "con TURN no hay advertencia");
  assert.deepEqual(readIceServers({ ICE_STUN_URLS: "stun:a.com:3478, stuns:b.com:5349", ICE_TURN_URLS: "turn:t.com:3478?transport=udp,turns:t.com:5349", ICE_TURN_USERNAME: "user", ICE_TURN_CREDENTIAL: "pass" }), [
    { urls: ["stun:a.com:3478", "stuns:b.com:5349"] },
    { urls: ["turn:t.com:3478?transport=udp", "turns:t.com:5349"], username: "user", credential: "pass" },
  ]);
  assert.throws(() => readIceServers({ ICE_TURN_URLS: "turn:t.com:3478" }), /ICE_TURN_USERNAME/);
  assert.throws(() => readIceServers({ ICE_STUN_URLS: "http://a.com" }), /ICE_STUN_URLS/);
  assert.throws(() => readIceServers({ ICE_TURN_URLS: "stun:t.com", ICE_TURN_USERNAME: "u", ICE_TURN_CREDENTIAL: "c" }), /ICE_TURN_URLS/);
  assert.throws(() => readIceServers({ ICE_TURN_URLS: "http://usuario:secreto@t.com", ICE_TURN_USERNAME: "u", ICE_TURN_CREDENTIAL: "c" }),
    (e: Error) => /posición 1/.test(e.message) && !e.message.includes("secreto"), "el error no repite la URL");
  const config = readConfig({ PORT: "3001", CORS_ORIGINS: "http://localhost:5173", ICE_STUN_URLS: "stun:x.com:3478" });
  assert.deepEqual(config.iceServers, [{ urls: ["stun:x.com:3478"] }]);
});

test("BE-02 y BE-03: join-room devuelve socketId, peers e iceServers; peer-joined solo a los demás", async t => {
  const { connect, iceServers } = await montar(t);
  const ana = await connect("ana"), enB = await connect("carla");
  const primero = await ack(ana, "join-room", { roomId: "A" });
  await ack(enB, "join-room", { roomId: "B" });
  assert.equal(primero.data.socketId, ana.id);
  assert.deepEqual(primero.data.peers, [], "la sala estaba vacía");
  assert.deepEqual(primero.data.iceServers, iceServers);
  assert.deepEqual((await ack(ana, "webrtc-ice-servers", {})).data, { iceServers });

  const vistosAna = escuchar(ana, ["peer-joined"]), vistosB = escuchar(enB, ["peer-joined"]);
  const beto = await connect("beto");
  const vistosBeto = escuchar(beto, ["peer-joined"]);
  const segundo = await ack(beto, "join-room", { roomId: "A" });
  await delay(50);
  assert.deepEqual(segundo.data.peers, [{ socketId: ana.id, userId: "ana", userName: "user-ana", media: { audio: false, video: false, screen: false } }], "quien entra recibe a quién enviar ofertas");
  assert.deepEqual(vistosAna, [["peer-joined", { roomId: "A", socketId: beto.id, userId: "beto", userName: "user-beto", media: { audio: false, video: false, screen: false } }]]);
  assert.deepEqual(vistosBeto, [], "quien entra no recibe su propio peer-joined");
  assert.deepEqual(vistosB, [], "otra sala no recibe nada");

  await ack(beto, "join-room", { roomId: "A" }); // repetir join-room no duplica
  const otraPestana = await connect("beto#2");    // otra pestaña del mismo usuario sí es otro peer
  const tercero = await ack(otraPestana, "join-room", { roomId: "A" });
  await delay(50);
  assert.deepEqual(tercero.data.peers.map((p: any) => p.socketId).sort(), [ana.id, beto.id].sort());
  assert.equal(vistosAna.length, 2);
});

test("BE-02: los iceServers (con la credencial TURN) solo llegan a un usuario autenticado y nunca a los logs", async t => {
  const salida: string[] = [];
  for (const metodo of ["log", "info", "warn", "error", "debug"] as const) {
    t.mock.method(console, metodo, (...args: unknown[]) => { salida.push(args.map(String).join(" ")); });
  }
  const { connect } = await montar(t);
  await assert.rejects(connect(""), /No autorizado/, "sin token no hay conexión");
  const { server } = await montar(t);
  const port = (server.http.address() as any).port;
  const sinSesion = io(`http://127.0.0.1:${port}`, { transports: ["websocket"], auth: { token: "" }, extraHeaders: { Origin: "http://localhost:5173" }, reconnection: false });
  t.after(() => { sinSesion.disconnect(); });
  const recibido: unknown[] = [];
  sinSesion.onAny((_e, p) => recibido.push(p));
  sinSesion.emit("join-room", { roomId: "A" }, (r: unknown) => recibido.push(r));
  sinSesion.emit("webrtc-ice-servers", {}, (r: unknown) => recibido.push(r));
  await delay(200);
  assert.equal(sinSesion.connected, false);
  assert.ok(!JSON.stringify(recibido).includes("iceServers") && !JSON.stringify(recibido).includes("turn:"), "un cliente sin sesión no recibe los iceServers");

  const ana = await connect("ana");
  assert.deepEqual((await ack(ana, "join-room", { roomId: "A" })).data.iceServers[1], turn, "con sesión sí la recibe");
  readIceServers({ ICE_TURN_URLS: "turn:t.com:3478", ICE_TURN_USERNAME: "usuario-secreto", ICE_TURN_CREDENTIAL: "clave-secreta" });
  readIceServers({});
  assert.ok(!salida.some(l => /clave-secreta|usuario-secreto|credential/.test(l)), "la credencial no aparece en los logs");
});

test("BE-01: oferta, respuesta y candidatos ICE llegan solo al peer indicado", async t => {
  const { connect } = await montar(t);
  const ana = await connect("ana"), beto = await connect("beto"), dora = await connect("dora");
  for (const s of [ana, beto, dora]) await ack(s, "join-room", { roomId: "A" });
  const eventos = ["webrtc-offer", "webrtc-answer", "webrtc-ice-candidate"];
  const vistosAna = escuchar(ana, eventos), vistosBeto = escuchar(beto, eventos), vistosDora = escuchar(dora, eventos);

  assert.deepEqual(await ack(beto, "webrtc-offer", { roomId: "A", to: ana.id, sdp: offer }), { ok: true, data: { to: ana.id } });
  assert.equal((await ack(ana, "webrtc-answer", { roomId: "A", to: beto.id, sdp: answer })).ok, true);
  assert.equal((await ack(beto, "webrtc-ice-candidate", { roomId: "A", to: ana.id, candidate: { ...candidate, extra: "se descarta" } })).ok, true);
  assert.equal((await ack(beto, "webrtc-ice-candidate", { roomId: "A", to: ana.id, candidate: null })).ok, true);
  await delay(50);

  const deBeto = { roomId: "A", from: beto.id, fromUserId: "beto", fromUserName: "user-beto" };
  assert.deepEqual(vistosAna, [
    ["webrtc-offer", { ...deBeto, sdp: offer }],
    ["webrtc-ice-candidate", { ...deBeto, candidate }],
    ["webrtc-ice-candidate", { ...deBeto, candidate: null }],
  ]);
  assert.deepEqual(vistosBeto, [["webrtc-answer", { roomId: "A", from: ana.id, fromUserId: "ana", fromUserName: "user-ana", sdp: answer }]]);
  assert.deepEqual(vistosDora, [], "un tercero de la misma sala no ve la señal ajena");
});

test("BE-01: rechaza señales inválidas, fuera de la sala o hacia peers que no están", async t => {
  const { connect } = await montar(t);
  const ana = await connect("ana"), beto = await connect("beto"), enB = await connect("carla"), fuera = await connect("eva");
  await ack(ana, "join-room", { roomId: "A" }); await ack(beto, "join-room", { roomId: "A" }); await ack(enB, "join-room", { roomId: "B" });
  const codigo = async (s: Socket, e: string, p: unknown) => (await ack(s, e, p)).error?.code;

  assert.equal(await codigo(ana, "webrtc-offer", { to: beto.id, sdp: offer }), "INVALID_ROOM");
  assert.equal(await codigo(fuera, "webrtc-offer", { roomId: "A", to: ana.id, sdp: offer }), "NOT_IN_ROOM");
  assert.equal(await codigo(ana, "webrtc-offer", { roomId: "A", to: enB.id, sdp: offer }), "PEER_NOT_FOUND", "peer de otra sala");
  assert.equal(await codigo(ana, "webrtc-offer", { roomId: "A", to: ana.id, sdp: offer }), "PEER_NOT_FOUND", "a sí mismo");
  assert.equal(await codigo(ana, "webrtc-offer", { roomId: "A", to: "no-existe", sdp: offer }), "PEER_NOT_FOUND");
  assert.equal(await codigo(ana, "webrtc-offer", { roomId: "A", to: beto.id, sdp: answer }), "INVALID_SIGNAL", "tipo SDP equivocado");
  assert.equal(await codigo(ana, "webrtc-answer", { roomId: "A", to: beto.id, sdp: { type: "answer", sdp: "" } }), "INVALID_SIGNAL");
  assert.equal(await codigo(ana, "webrtc-offer", { roomId: "A", to: beto.id, sdp: { type: "offer", sdp: "x".repeat(30001) } }), "INVALID_SIGNAL");
  assert.equal(await codigo(ana, "webrtc-ice-candidate", { roomId: "A", to: beto.id, candidate: { candidate: 5 } }), "INVALID_SIGNAL");
  assert.equal(await codigo(ana, "webrtc-ice-candidate", { roomId: "A", to: beto.id, candidate: { candidate: "c", sdpMLineIndex: -1 } }), "INVALID_SIGNAL");
});

test("BE-03: entradas y salidas en cualquier orden mantienen la malla coherente", async t => {
  const { connect, server } = await montar(t);
  const ana = await connect("ana"), beto = await connect("beto"), dora = await connect("dora");
  await ack(ana, "join-room", { roomId: "A" });
  await ack(beto, "join-room", { roomId: "A" });
  const vistosBeto = escuchar(beto, ["peer-left", "peer-joined"]);

  // Sale el primero que entró
  await ack(ana, "room:leave", { roomId: "A" });
  await delay(50);
  assert.deepEqual(vistosBeto, [["peer-left", { roomId: "A", socketId: ana.id, userId: "ana", userName: "user-ana", media: { audio: false, video: false, screen: false }, reason: "left" }]]);
  assert.equal((await ack(beto, "webrtc-offer", { roomId: "A", to: ana.id, sdp: offer })).error.code, "PEER_NOT_FOUND");

  // Entra uno nuevo y vuelve el que se fue
  assert.deepEqual((await ack(dora, "join-room", { roomId: "A" })).data.peers.map((p: any) => p.socketId), [beto.id]);
  const vuelta = await ack(ana, "join-room", { roomId: "A" });
  assert.deepEqual(vuelta.data.peers.map((p: any) => p.socketId).sort(), [beto.id, dora.id].sort());
  assert.deepEqual(server.mesh.peers("A").map(p => p.socketId).sort(), [ana.id, beto.id, dora.id].sort());

  // Salir dos veces no duplica peer-left; vaciar la sala la borra de la malla
  await ack(dora, "room:leave", { roomId: "A" }); await ack(dora, "room:leave", { roomId: "A" });
  await ack(ana, "room:leave", { roomId: "A" }); await ack(beto, "room:leave", { roomId: "A" });
  await delay(50);
  assert.equal(vistosBeto.filter(([e, p]) => e === "peer-left" && p.socketId === dora.id).length, 1);
  assert.deepEqual(server.mesh.peers("A"), []);
});

test("BE-03: al eliminar la sala se borra su malla", async t => {
  const { connect, server } = await montar(t);
  const ana = await connect("ana"), beto = await connect("beto");
  await ack(ana, "join-room", { roomId: "A" }); await ack(beto, "join-room", { roomId: "A" });
  server.evictRoom("A");
  assert.deepEqual(server.mesh.peers("A"), []);
  assert.equal((await ack(ana, "webrtc-offer", { roomId: "A", to: beto.id, sdp: offer })).error.code, "NOT_IN_ROOM");
});
