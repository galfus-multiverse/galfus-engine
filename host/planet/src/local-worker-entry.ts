import { servePlanetAuthorityWorker } from './authority-worker';

servePlanetAuthorityWorker(globalThis as unknown as Worker);
