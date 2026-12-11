import type { AuthorityMessage } from './authority-worker';
import type { PlanetChunkBatch, PlanetCommandResult, PlanetWorldInfo } from './chunk-stream';
import type { PlanetAuthorityConfig, PlanetAuthoritySession } from './planet-authority';

export interface PlanetAuthorityHost {
  readonly world: PlanetWorldInfo;
  open(publish: (batch: PlanetChunkBatch) => void): PlanetAuthoritySession;
  dispose(): Promise<void>;
}

interface AuthorityHostOptions {
  createWorker?: () => Worker;
  onError?: (error: Error) => void;
}

/** Hosts a single worker authority for multiple independent network sessions. */
export function createWorkerPlanetAuthority(
  config: PlanetAuthorityConfig,
  options?: AuthorityHostOptions
): Promise<PlanetAuthorityHost>;
export function createWorkerPlanetAuthority<T>(
  config: T,
  options: AuthorityHostOptions & { createWorker(): Worker }
): Promise<PlanetAuthorityHost>;
export async function createWorkerPlanetAuthority<T>(
  config: T,
  options: AuthorityHostOptions = {}
): Promise<PlanetAuthorityHost> {
  const worker =
    options.createWorker?.() ??
    new Worker(new URL('./local-worker-entry.ts', import.meta.url), { type: 'module' });
  const ready = Promise.withResolvers<PlanetWorldInfo>();
  const closed = Promise.withResolvers<void>();
  const ports = new Map<number, MessagePort>();
  const requests = new Map<
    number,
    {
      session: number;
      result: ReturnType<typeof Promise.withResolvers<PlanetCommandResult>>;
    }
  >();
  let nextSession = 0,
    nextRequest = 0,
    disposed: Promise<void> | undefined,
    failure: Error | undefined;
  const fail = (error: Error) => {
    failure = error;
    ready.reject(error);
    for (const { result } of requests.values()) result.reject(error);
    requests.clear();
    options.onError?.(error);
    closed.resolve();
  };
  worker.addEventListener('error', (event) =>
    fail(new Error(event.message || 'Planet authority failed'))
  );
  worker.addEventListener('message', ({ data }) => {
    if (data.kind === 'ready') ready.resolve(data.world);
    else if (data.kind === 'closed') closed.resolve();
    else if (data.kind === 'result') {
      requests.get(data.id)?.result.resolve(data.value);
      requests.delete(data.id);
    } else if (data.kind === 'error') {
      const error = new Error(data.message);
      if (data.id === undefined) fail(error);
      else {
        requests.get(data.id)?.result.reject(error);
        requests.delete(data.id);
      }
    }
  });
  let world: PlanetWorldInfo;
  try {
    worker.postMessage({ kind: 'init', config } satisfies AuthorityMessage<T>);
    world = await ready.promise;
  } catch (error) {
    worker.terminate();
    throw error;
  }
  const post = (message: AuthorityMessage<T>) => worker.postMessage(message);
  return {
    world,
    open(publish: (batch: PlanetChunkBatch) => void): PlanetAuthoritySession {
      if (disposed || failure) throw failure ?? new Error('Planet authority is closed');
      const session = ++nextSession;
      const channel = new MessageChannel();
      ports.set(session, channel.port2);
      channel.port2.onmessage = ({ data }) => publish(data);
      worker.postMessage({ kind: 'open', session, port: channel.port1 }, [channel.port1]);
      return {
        world,
        setInterest: (coords) => {
          if (ports.has(session)) post({ kind: 'interest', session, coords });
        },
        requestSnapshots: (coords) => {
          if (ports.has(session)) post({ kind: 'snapshots', session, coords });
        },
        acknowledge: (sequence) => {
          if (ports.has(session)) channel.port2.postMessage({ sequence });
        },
        request(command) {
          if (disposed || failure || !ports.has(session) || requests.size >= 256)
            return Promise.reject(
              failure ?? new Error('Planet authority command queue unavailable')
            );
          const id = ++nextRequest;
          const result = Promise.withResolvers<PlanetCommandResult>();
          requests.set(id, { session, result });
          try {
            post({ kind: 'command', id, session, command });
          } catch (error) {
            requests.delete(id);
            result.reject(error);
          }
          return result.promise;
        },
        async close() {
          if (!ports.delete(session)) return;
          channel.port2.close();
          for (const [id, request] of requests)
            if (request.session === session) {
              requests.delete(id);
              request.result.reject(new Error('Planet authority session closed'));
            }
          post({ kind: 'closeSession', session });
        }
      };
    },
    dispose(): Promise<void> {
      return (disposed ??= (async () => {
        for (const port of ports.values()) port.close();
        ports.clear();
        for (const { result } of requests.values())
          result.reject(new Error('Planet authority disposed'));
        requests.clear();
        post({ kind: 'close' });
        const timer = setTimeout(() => closed.resolve(), 1000);
        await closed.promise;
        clearTimeout(timer);
        worker.terminate();
      })());
    }
  };
}
