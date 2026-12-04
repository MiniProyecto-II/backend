// Servidores ICE (STUN/TURN) para WebRTC (T-03 · BE-02).
// Se leen de variables de entorno. Lo usan la API (GET /api/v1/rtc/ice-servers) y backend-realtime
// (ack de join-room y evento webrtc-ice-servers), así ambos entregan la misma configuración.

/** Mismo formato que RTCIceServer del navegador: se pasa tal cual a new RTCPeerConnection({ iceServers }). */
export interface IceServer {
  urls: string[];
  username?: string;
  credential?: string;
}

/** Advertencia cuando no hay ningún servidor ICE configurado. No incluye URLs ni credenciales. */
export const ICE_EMPTY_WARNING =
  "ICE_STUN_URLS e ICE_TURN_URLS están vacías: se entrega una lista de servidores ICE vacía y la videollamada solo conectará entre dispositivos de la misma red.";

const list = (value?: string) => [...new Set((value ?? "").split(",").map(s => s.trim()).filter(Boolean))];

function check(urls: string[], schemes: string[], name: string) {
  for (const [index, url] of urls.entries()) {
    const scheme = url.split(":")[0]?.toLowerCase();
    if (!schemes.includes(scheme) || url.length > 512 || /\s/.test(url)) {
      // No se repite la URL en el mensaje: el error llega a los logs y una URL mal pegada podría traer datos sensibles.
      throw new Error(`${name} contiene una URL inválida (posición ${index + 1}). Usa ${schemes.map(s => `${s}:`).join(" o ")}.`);
    }
  }
}

/**
 * ICE_STUN_URLS        lista separada por comas (stun: o stuns:). Opcional.
 * ICE_TURN_URLS        lista separada por comas (turn: o turns:). Opcional.
 * ICE_TURN_USERNAME    obligatorio si hay ICE_TURN_URLS.
 * ICE_TURN_CREDENTIAL  obligatorio si hay ICE_TURN_URLS.
 * Lanza un error al arrancar si la configuración está incompleta o mal escrita.
 * No hay servidores por defecto: sin ninguna variable devuelve [] y avisa con `warn`
 * (sin TURN, dispositivos en redes distintas pueden no conectar).
 */
export function readIceServers(
  values: NodeJS.ProcessEnv = process.env,
  warn: (message: string) => void = message => console.warn(message)
): IceServer[] {
  const stun = list(values.ICE_STUN_URLS);
  const turn = list(values.ICE_TURN_URLS);
  check(stun, ["stun", "stuns"], "ICE_STUN_URLS");
  check(turn, ["turn", "turns"], "ICE_TURN_URLS");

  const servers: IceServer[] = stun.length ? [{ urls: stun }] : [];
  if (turn.length) {
    const username = values.ICE_TURN_USERNAME?.trim();
    const credential = values.ICE_TURN_CREDENTIAL?.trim();
    if (!username || !credential) throw new Error("ICE_TURN_URLS requiere ICE_TURN_USERNAME e ICE_TURN_CREDENTIAL.");
    servers.push({ urls: turn, username, credential });
  }
  if (!servers.length) warn(ICE_EMPTY_WARNING);
  return servers;
}
