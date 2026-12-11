import { servePlanetMeshWorker } from './planet-mesh-worker';

servePlanetMeshWorker(globalThis as unknown as Worker);
