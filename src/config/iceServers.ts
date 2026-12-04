// Servidores ICE (STUN/TURN) para WebRTC (T-03 · BE-02).
// Se leen de variables de entorno. Lo usan la API (GET /api/v1/rtc/ice-servers) y backend-realtime
// (ack de join-room y evento webrtc-ice-servers), así ambos entregan la misma configuración.

/** Mismo formato que RTCIceServer del navegador: se pasa tal cual a new RTCPeerConnection({ iceServers }). */
export interface IceServer {
  urls: string[];
  username?: string;
  credential?: string;
}

/** STUN público que se usa si no se configura ninguno. Sin TURN, algunas redes (NAT simétrico) no conectan. */
export const DEFAULT_STUN_URLS = ["stun:stun.l.google.com:19302"];

const list = (value?: string) => [...new Set((value ?? "").split(",").map(s => s.trim()).filter(Boolean))];

function check(urls: string[], schemes: string[], name: string) {
  for (const url of urls) {
    const scheme = url.split(":")[0]?.toLowerCase();
    if (!schemes.includes(scheme) || url.length > 512 || /\s/.test(url)) {
      throw new Error(`${name} contiene una URL inválida (${url}). Usa ${schemes.map(s => `${s}:`).join(" o ")}.`);
    }
  }
}

/**
 * ICE_STUN_URLS        lista separada por comas (stun: o stuns:). Vacía = STUN público por defecto.
 * ICE_TURN_URLS        lista separada por comas (turn: o turns:). Opcional.
 * ICE_TURN_USERNAME    obligatorio si hay ICE_TURN_URLS.
 * ICE_TURN_CREDENTIAL  obligatorio si hay ICE_TURN_URLS.
 * Lanza un error al arrancar si la configuración está incompleta o mal escrita.
 */
export function readIceServers(values: NodeJS.ProcessEnv = process.env): IceServer[] {
  const stun = list(values.ICE_STUN_URLS);
  const turn = list(values.ICE_TURN_URLS);
  check(stun, ["stun", "stuns"], "ICE_STUN_URLS");
  check(turn, ["turn", "turns"], "ICE_TURN_URLS");

  const servers: IceServer[] = [{ urls: stun.length ? stun : [...DEFAULT_STUN_URLS] }];
  if (turn.length) {
    const username = values.ICE_TURN_USERNAME?.trim();
    const credential = values.ICE_TURN_CREDENTIAL?.trim();
    if (!username || !credential) throw new Error("ICE_TURN_URLS requiere ICE_TURN_USERNAME e ICE_TURN_CREDENTIAL.");
    servers.push({ urls: turn, username, credential });
  }
  return servers;
}
