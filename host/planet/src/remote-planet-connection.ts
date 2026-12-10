import type { PlanetConnection } from './chunk-stream';
import { connectPlanetWorker } from './local-planet-connection';

export function createRemotePlanetConnection(options: {
  url: string;
  worldId: string;
  createWorker?: () => Worker;
}): PlanetConnection {
  return connectPlanetWorker(
    () =>
      options.createWorker?.() ??
      new Worker(new URL('./remote-worker-entry.ts', import.meta.url), { type: 'module' }),
    { url: options.url, worldId: options.worldId }
  );
}
