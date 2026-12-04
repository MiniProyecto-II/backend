import { test, before, after, afterEach, mock } from "node:test";
import assert from "node:assert/strict";
import type { AddressInfo } from "node:net";
import type { Server } from "node:http";
import type { DecodedIdToken } from "firebase-admin/auth";
import { authDependencies } from "../src/middlewares/authMiddleware";
import { AppError } from "../src/middlewares/AppError";

// T-03 · BE-02: GET /api/v1/rtc/ice-servers y su documentación en Swagger.
process.env.FIREBASE_PROJECT_ID ??= "qa-ci";
process.env.FIREBASE_CLIENT_EMAIL ??= "qa-ci@example.com";
process.env.ICE_STUN_URLS = "stun:stun.ejemplo.com:3478";
process.env.ICE_TURN_URLS = "turn:turn.ejemplo.com:3478?transport=udp";
process.env.ICE_TURN_USERNAME = "usuario";
process.env.ICE_TURN_CREDENTIAL = "clave";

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
}

test("devuelve los servidores ICE configurados por variables de entorno", async () => {
  simular();
  const res = await fetch(`${base}/api/v1/rtc/ice-servers`, { headers: { Authorization: "Bearer ana" } });
  assert.equal(res.status, 200);
  assert.deepEqual(await res.json(), { iceServers: [
    { urls: ["stun:stun.ejemplo.com:3478"] },
    { urls: ["turn:turn.ejemplo.com:3478?transport=udp"], username: "usuario", credential: "clave" },
  ] });
});

test("exige sesión", async () => {
  simular();
  assert.equal((await fetch(`${base}/api/v1/rtc/ice-servers`)).status, 401);
  assert.equal((await fetch(`${base}/api/v1/rtc/ice-servers`, { headers: { Authorization: "Bearer invalido" } })).status, 401);
});

test("está documentado en Swagger junto con los eventos WebRTC", async () => {
  const spec: any = await (await fetch(`${base}/api/docs.json`)).json();
  assert.ok(spec.paths["/api/v1/rtc/ice-servers"].get);
  assert.ok(spec.components.schemas.IceServer);
  assert.ok(spec["x-socketio"].webrtc.clientEvents["webrtc-offer"]);
});
