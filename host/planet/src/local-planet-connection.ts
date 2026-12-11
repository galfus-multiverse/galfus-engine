import type { PlanetAuthorityConfig } from './planet-authority';
import type {
  PlanetCommandResult,
  PlanetConnection,
  PlanetConnectionState,
  PlanetSession,
  PlanetWorldInfo
} from './chunk-stream';

type Reply =
  | { kind: 'ready'; world: PlanetWorldInfo }
  | { kind: 'closed' }
  | { kind: 'result'; id: number; value: PlanetCommandResult }
  | { kind: 'error'; id?: number; message: string }
  | { kind: 'state'; state: PlanetConnectionState };

export function createLocalPlanetConnection(config: PlanetAuthorityConfig): PlanetConnection;
export function createLocalPlanetConnection<T>(
  config: T,
  options: { createWorker(): Worker }
): PlanetConnection;
export function createLocalPlanetConnection<T>(
  config: T,
  options?: { createWorker(): Worker }
): PlanetConnection {
  return connectPlanetWorker(
    () =>
      options?.createWorker() ??
      new Worker(new URL('./local-worker-entry.ts', import.meta.url), { type: 'module' }),
    config
  );
}

export function connectPlanetWorker(createWorker: () => Worker, config: unknown): PlanetConnection {
  return {
    async connect({ updatesPort, signal }) {
      signal.throwIfAborted();
      const worker = createWorker();
      const ready = Promise.withResolvers<PlanetWorldInfo>();
      const closed = Promise.withResolvers<void>();
      const pending = new Map<
        number,
        ReturnType<typeof Promise.withResolvers<PlanetCommandResult>>
      >();
      const errors = new Set<(error: Error) => void>();
      const states = new Set<(state: PlanetConnectionState) => void>();
      let nextId = 0;
      let closing = false;
      const fail = (error: Error) => {
        ready.reject(error);
        for (const entry of pending.values()) entry.reject(error);
        pending.clear();
        if (!closing) for (const listener of errors) listener(error);
        if (!closing) {
          closing = true;
          worker.terminate();
          closed.resolve();
        }
      };
      const abort = () => void close();
      const close = async () => {
        if (!closing) {
          closing = true;
          fail(new Error('Planet connection closed'));
          worker.postMessage({ kind: 'close' });
          const timer = setTimeout(() => closed.resolve(), 1000);
          await closed.promise;
          clearTimeout(timer);
          worker.terminate();
        } else await closed.promise;
        signal.removeEventListener('abort', abort);
      };
      worker.addEventListener('message', ({ data }: MessageEvent<Reply>) => {
        switch (data.kind) {
          case 'ready':
            ready.resolve(data.world);
            break;
          case 'closed':
            closed.resolve();
            break;
          case 'state':
            for (const listener of states) listener(data.state);
            break;
          case 'result':
            pending.get(data.id)?.resolve(data.value);
            pending.delete(data.id);
            break;
          case 'error': {
            const error = new Error(data.message);
            if (data.id === undefined) fail(error);
            else {
              pending.get(data.id)?.reject(error);
              pending.delete(data.id);
            }
          }
        }
      });
      worker.addEventListener('error', (event) => {
        closed.resolve();
        fail(new Error(event.message || 'Planet authority worker failed'));
      });
      signal.addEventListener('abort', abort, { once: true });
      try {
        worker.postMessage({ kind: 'connect', config, port: updatesPort }, [updatesPort]);
        const world = await ready.promise;
        const session: PlanetSession = {
          world,
          setInterest: (coords) => {
            if (!closing) worker.postMessage({ kind: 'interest', coords });
          },
          requestSnapshots: (coords) => {
            if (!closing) worker.postMessage({ kind: 'snapshots', coords });
          },
          request(command) {
            if (closing || pending.size >= 64)
              return Promise.reject(new Error('Planet command queue unavailable'));
            const id = ++nextId;
            const result = Promise.withResolvers<PlanetCommandResult>();
            pending.set(id, result);
            try {
              worker.postMessage({ kind: 'command', id, command });
            } catch (error) {
              pending.delete(id);
              result.reject(error);
            }
            return result.promise;
          },
          onError(listener) {
            errors.add(listener);
            return () => {
              errors.delete(listener);
            };
          },
          onState(listener) {
            states.add(listener);
            return () => {
              states.delete(listener);
            };
          },
          close
        };
        return session;
      } catch (error) {
        await close();
        throw error;
      }
    }
  };
}
