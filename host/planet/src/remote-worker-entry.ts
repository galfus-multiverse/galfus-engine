import type { AuthorityMessage } from './authority-worker';
import { chunkTransfers, type PlanetWorldInfo } from './chunk-stream';
import { decodePlanetChunkBatch, PLANET_WIRE_VERSION } from './planet-wire';

const scope = globalThis as unknown as Worker;
type RemoteConfig = { url: string; worldId: string };
let socket: WebSocket | undefined;
let port: MessagePort;
let config: RemoteConfig;
let interest: readonly (readonly [number, number, number])[] = [];
let world: PlanetWorldInfo | undefined;
let generation = -1,
  closing = false,
  connected = false;
let timer: ReturnType<typeof setTimeout> | undefined;
const pending = new Set<number>();
const send = (message: unknown) => {
  if (connected) socket?.send(JSON.stringify(message));
};
const fail = (id: number | undefined, message: string) =>
  scope.postMessage({ kind: 'error', id, message });

function open() {
  const current = new WebSocket(config.url);
  socket = current;
  current.binaryType = 'arraybuffer';
  const startup = setTimeout(() => current.close(), 10_000);
  current.onopen = () =>
    current.send(
      JSON.stringify({ kind: 'hello', version: PLANET_WIRE_VERSION, worldId: config.worldId })
    );
  current.onmessage = ({ data }) => {
    if (closing || socket !== current) return;
    try {
      if (data instanceof ArrayBuffer) {
        if (!connected) throw new Error('Planet data before handshake');
        const batch = { ...decodePlanetChunkBatch(data), generation };
        port.postMessage(batch, chunkTransfers(batch));
        return;
      }
      const reply = JSON.parse(String(data));
      if (reply.kind === 'ready') {
        clearTimeout(startup);
        if (world && JSON.stringify(world) !== JSON.stringify(reply.world))
          throw new Error('Planet world configuration changed during reconnect');
        generation++;
        connected = true;
        if (!world) {
          world = reply.world;
          scope.postMessage(reply);
        } else scope.postMessage({ kind: 'state', state: 'connected' });
        send({ kind: 'interest', coords: interest });
      } else if (reply.kind === 'result' || reply.kind === 'error') {
        pending.delete(reply.id);
        scope.postMessage(reply);
        if (reply.kind === 'error' && reply.id === undefined) closing = true;
      }
    } catch (error) {
      closing = true;
      current.close();
      fail(undefined, error instanceof Error ? error.message : String(error));
    }
  };
  current.onerror = () => current.close();
  current.onclose = () => {
    clearTimeout(startup);
    connected = false;
    for (const id of pending)
      fail(id, 'Planet connection lost before the command was acknowledged');
    pending.clear();
    if (closing) return;
    if (!world) {
      fail(undefined, 'Planet connection failed');
      return;
    }
    scope.postMessage({ kind: 'state', state: 'reconnecting' });
    timer = setTimeout(open, 500);
  };
}

scope.addEventListener('message', ({ data }: MessageEvent<AuthorityMessage<RemoteConfig>>) => {
  try {
    switch (data.kind) {
      case 'connect':
        port = data.port;
        config = data.config;
        port.onmessage = ({ data }) => {
          if (data.generation === generation) send({ kind: 'ack', sequence: data.sequence });
        };
        open();
        break;
      case 'interest':
        interest = data.coords;
        send(data);
        break;
      case 'snapshots':
        send(data);
        break;
      case 'command':
        if (!connected) {
          fail(data.id, 'Planet connection is offline');
          break;
        }
        pending.add(data.id);
        send(data);
        break;
      case 'close':
        closing = true;
        clearTimeout(timer);
        socket?.close();
        port.close();
        scope.postMessage({ kind: 'closed' });
    }
  } catch (error) {
    fail(
      data.kind === 'command' ? data.id : undefined,
      error instanceof Error ? error.message : String(error)
    );
  }
});
