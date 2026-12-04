// Malla de conexiones P2P por sala (T-03 · BE-03).
// Cada socket que entra a una sala es un peer. El servidor no maneja audio ni video:
// solo sabe quién está en la malla para reenviar la señalización y avisar entradas y salidas.

export interface Peer { socketId: string; userId: string; userName: string }

export class PeerMesh {
  private rooms = new Map<string, Map<string, Peer>>();

  /** Agrega el peer. added=false si ese socket ya estaba (repetir join-room no lo duplica). */
  add(roomId: string, peer: Peer): { added: boolean } {
    const members = this.rooms.get(roomId) ?? new Map<string, Peer>();
    const added = !members.has(peer.socketId);
    members.set(peer.socketId, peer);
    this.rooms.set(roomId, members);
    return { added };
  }

  /** Quita el peer y lo devuelve si estaba. Borra la sala cuando queda vacía. */
  remove(roomId: string, socketId: string): Peer | undefined {
    const members = this.rooms.get(roomId);
    const peer = members?.get(socketId);
    if (!members || !peer) return undefined;
    members.delete(socketId);
    if (!members.size) this.rooms.delete(roomId);
    return peer;
  }

  get(roomId: string, socketId: string): Peer | undefined {
    return this.rooms.get(roomId)?.get(socketId);
  }

  /** Peers de la sala, sin el socket indicado. Es la lista a la que quien entra debe enviar ofertas. */
  peers(roomId: string, exceptSocketId?: string): Peer[] {
    return [...(this.rooms.get(roomId)?.values() ?? [])].filter(p => p.socketId !== exceptSocketId);
  }

  /**
   * Quita el socket de todas las salas de la malla (US-12 · BE-05) y devuelve dónde estaba,
   * para avisar a los peers de cada sala. Las salas que quedan vacías se borran.
   */
  removeSocket(socketId: string): Array<{ roomId: string; peer: Peer }> {
    const removed: Array<{ roomId: string; peer: Peer }> = [];
    for (const roomId of [...this.rooms.keys()]) {
      const peer = this.remove(roomId, socketId);
      if (peer) removed.push({ roomId, peer });
    }
    return removed;
  }

  /** Olvida la sala completa (por ejemplo, cuando el anfitrión la elimina). */
  deleteRoom(roomId: string): void {
    this.rooms.delete(roomId);
  }
}
