import { servePlanetWorker } from '../../host/planet/src';
import type { PlanetWorkerPort } from '../../host/planet/src';
servePlanetWorker(globalThis as unknown as PlanetWorkerPort);
