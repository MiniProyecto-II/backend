import "dotenv/config";
import { readIceServers, type IceServer } from "../../src/config/iceServers";

export interface RealtimeConfig {
  port: number;
  corsOrigins: string[];
  /** Servidores STUN/TURN para WebRTC (T-03 · BE-02). Si falta, se usa el STUN público por defecto. */
  iceServers?: IceServer[];
  /** Latido de Socket.IO para detectar clientes caídos (US-12 · BE-05). */
  pingIntervalMs?: number;
  pingTimeoutMs?: number;
}

/** Valores por defecto: un cliente que deja de responder se detecta en unos 15 s (Socket.IO trae 45 s). */
export const DEFAULT_PING_INTERVAL_MS = 10000;
export const DEFAULT_PING_TIMEOUT_MS = 5000;

function readMs(value: string | undefined, fallback: number, name: string, min: number, max: number) {
  if (value === undefined || value.trim() === "") return fallback;
  const ms = Number(value);
  if (!Number.isInteger(ms) || ms < min || ms > max) throw new Error(`${name} debe ser un entero entre ${min} y ${max} (milisegundos).`);
  return ms;
}

export function readConfig(values: NodeJS.ProcessEnv = process.env): RealtimeConfig {
  const port = Number(values.PORT ?? 3001);
  if (!Number.isInteger(port) || port < 1 || port > 65535) {
    throw new Error("PORT debe ser un entero entre 1 y 65535.");
  }
  const corsOrigins = [...new Set((values.CORS_ORIGINS ?? "").split(",").map(s => s.trim()).filter(Boolean))];
  if (!corsOrigins.length) throw new Error("Configura CORS_ORIGINS con el dominio de Vercel y/o http://localhost:5173.");
  for (const origin of corsOrigins) {
    const url = new URL(origin);
    const vercel = url.protocol === "https:" && url.hostname.endsWith(".vercel.app") && !url.port;
    if (url.origin !== origin || url.username || url.password || (!vercel && origin !== "http://localhost:5173")) {
      throw new Error("CORS_ORIGINS solo admite orígenes exactos HTTPS de Vercel y http://localhost:5173.");
    }
  }
  return {
    port, corsOrigins, iceServers: readIceServers(values),
    pingIntervalMs: readMs(values.SOCKET_PING_INTERVAL_MS, DEFAULT_PING_INTERVAL_MS, "SOCKET_PING_INTERVAL_MS", 1000, 60000),
    pingTimeoutMs: readMs(values.SOCKET_PING_TIMEOUT_MS, DEFAULT_PING_TIMEOUT_MS, "SOCKET_PING_TIMEOUT_MS", 1000, 60000),
  };
}
