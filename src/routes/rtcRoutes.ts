import { Router } from "express";
import { readIceServers } from "../config/iceServers";

// T-03 · BE-02. La documentación OpenAPI está en src/docs/collaboration.ts.
const router = Router();

// Se lee una sola vez al arrancar: si las variables ICE_* están mal, la API no inicia.
const iceServers = readIceServers();

// Servidores STUN/TURN para crear las RTCPeerConnection del cliente (requiere sesión).
router.get("/ice-servers", (_req, res) => {
  res.setHeader("Cache-Control", "no-store");
  res.json({ iceServers });
});

export default router;
