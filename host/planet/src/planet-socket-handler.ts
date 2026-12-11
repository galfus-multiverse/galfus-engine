import { encodePlanetChunkBatch, PLANET_WIRE_VERSION } from './planet-wire';
import type { PlanetAuthoritySession } from './planet-authority';
import type { PlanetChunkBatch, PlanetCommand } from './chunk-stream';
import type { VoxelCoord } from './types';

interface PlanetSocket {
  send(data: string | Uint8Array): unknown;
  close(code?: number, reason?: string): unknown;
}
type Request =
  | { kind: 'hello'; version: number; worldId: string }
  | { kind: 'interest' | 'snapshots'; coords: readonly VoxelCoord[] }
  | { kind: 'ack'; sequence: number }
  | { kind: 'command'; id: number; command: PlanetCommand };

/** Bind this handler to the hosting server's WebSocket lifecycle. */
export function createPlanetSocketHandler<S extends PlanetSocket>(
  authority: { open(publish: (batch: PlanetChunkBatch) => void): PlanetAuthoritySession },
  options: { worldId: string; authorize?: (socket: S, command: PlanetCommand) => boolean }
) {
  const sessions = new WeakMap<S, PlanetAuthoritySession>();
  const close = (socket: S) => {
    void sessions.get(socket)?.close();
    sessions.delete(socket);
  };
  return {
    close,
    async message(socket: S, raw: string | ArrayBufferView | ArrayBuffer): Promise<void> {
      let request: Request | undefined;
      try {
        const data = typeof raw === 'string' ? raw : new TextDecoder().decode(raw);
        if (data.length > 262_144) throw new RangeError('Planet control message is too large');
        request = JSON.parse(data) as Request;
        if (request.kind === 'hello') {
          if (
            request.worldId !== options.worldId ||
            request.version !== PLANET_WIRE_VERSION ||
            sessions.has(socket)
          )
            throw new Error('Planet world or protocol is unavailable');
          const session = authority.open((batch) => {
            try {
              const sent = socket.send(encodePlanetChunkBatch(batch));
              if (sent === 0) throw new Error('Planet delivery failed');
            } catch {
              close(socket);
              socket.close(1011, 'Planet delivery failed');
            }
          });
          sessions.set(socket, session);
          socket.send(JSON.stringify({ kind: 'ready', world: session.world }));
          return;
        }
        const session = sessions.get(socket);
        if (!session) throw new Error('Planet session is not open');
        switch (request.kind) {
          case 'interest':
            session.setInterest(request.coords);
            break;
          case 'snapshots':
            session.requestSnapshots(request.coords);
            break;
          case 'ack':
            session.acknowledge(request.sequence);
            break;
          case 'command':
            if (!Number.isSafeInteger(request.id) || !options.authorize?.(socket, request.command))
              throw new Error('Planet edit is not authorized');
            socket.send(
              JSON.stringify({
                kind: 'result',
                id: request.id,
                value: await session.request(request.command)
              })
            );
            break;
          default:
            throw new Error('Unknown Planet request');
        }
      } catch (error) {
        const id = request?.kind === 'command' ? request.id : undefined;
        try {
          socket.send(
            JSON.stringify({
              kind: 'error',
              id,
              message: error instanceof Error ? error.message : String(error)
            })
          );
        } finally {
          if (id === undefined) {
            close(socket);
            socket.close(1008, 'Invalid Planet request');
          }
        }
      }
    }
  };
}
