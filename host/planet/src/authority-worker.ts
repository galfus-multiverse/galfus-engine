import { chunkTransfers, type PlanetCommand } from './chunk-stream';
import {
  createPlanetAuthorityWorld,
  PlanetAuthority,
  type PlanetAuthorityConfig,
  type PlanetAuthorityWorld
} from './planet-authority';
import type { VoxelCoord } from './types';

type WorkerScope = Pick<Worker, 'postMessage' | 'addEventListener'>;
type SessionMessage = { session?: number };

export type AuthorityMessage<T> =
  | { kind: 'connect'; config: T; port: MessagePort }
  | { kind: 'init'; config: T }
  | { kind: 'open'; session: number; port: MessagePort }
  | ({ kind: 'interest' | 'snapshots'; coords: readonly VoxelCoord[] } & SessionMessage)
  | ({ kind: 'command'; id: number; command: PlanetCommand } & SessionMessage)
  | { kind: 'closeSession'; session: number }
  | { kind: 'close' };

/** Installs one authoritative world with one or more independent streams. */
export function servePlanetAuthorityWorker<T = PlanetAuthorityConfig>(
  scope: WorkerScope,
  createWorld: (config: T) => PlanetAuthorityWorld = (config) =>
    createPlanetAuthorityWorld(config as PlanetAuthorityConfig)
): void {
  let authority: PlanetAuthority | undefined;
  const sessions = new Map<
    number,
    { session: ReturnType<PlanetAuthority['open']>; port: MessagePort }
  >();
  const fail = (error: unknown, id?: number) =>
    scope.postMessage({
      kind: 'error',
      id,
      message: error instanceof Error ? error.message : String(error)
    });
  const open = (id: number, port: MessagePort) => {
    if (!authority || sessions.has(id)) throw new Error('Invalid Planet authority session');
    const session = authority.open((batch) => port.postMessage(batch, chunkTransfers(batch)));
    sessions.set(id, { session, port });
    port.onmessage = ({ data }) => {
      try {
        session.acknowledge(data.sequence);
      } catch (error) {
        fail(error);
      }
    };
  };
  const close = async (id: number) => {
    const entry = sessions.get(id);
    if (!entry) return;
    sessions.delete(id);
    await entry.session.close();
    entry.port.close();
  };

  scope.addEventListener('message', async ({ data }: MessageEvent<AuthorityMessage<T>>) => {
    try {
      switch (data.kind) {
        case 'connect':
        case 'init':
          if (authority) throw new Error('Authority worker is already initialized');
          authority = new PlanetAuthority(createWorld(data.config), fail);
          if (data.kind === 'connect') open(0, data.port);
          scope.postMessage({ kind: 'ready', world: authority.world });
          break;
        case 'open':
          open(data.session, data.port);
          break;
        case 'interest':
          sessions.get(data.session ?? 0)?.session.setInterest(data.coords);
          break;
        case 'snapshots':
          sessions.get(data.session ?? 0)?.session.requestSnapshots(data.coords);
          break;
        case 'command': {
          const session = sessions.get(data.session ?? 0)?.session;
          if (!session) throw new Error('Authority worker session is closed');
          scope.postMessage({
            kind: 'result',
            id: data.id,
            value: await session.request(data.command)
          });
          break;
        }
        case 'closeSession':
          await close(data.session);
          break;
        case 'close':
          await Promise.all([...sessions.keys()].map(close));
          authority?.dispose();
          scope.postMessage({ kind: 'closed' });
      }
    } catch (error) {
      fail(error, data.kind === 'command' ? data.id : undefined);
    }
  });
}
