import type { MultiverseRuntime, Realm3D } from '@galfus/engine';
import {
  attachPlanet,
  createLocalPlanetConnection,
  type PlanetAttachmentOptions,
  type VoxelCoord
} from '@galfus/planet';

export async function attachDemoPlanet(
  runtime: MultiverseRuntime,
  realm: Realm3D,
  demo: 'plnt1' | 'plnt2' | 'plnt3',
  surfaces: PlanetAttachmentOptions['surfaces'],
  regions: readonly VoxelCoord[],
  headless: boolean
) {
  const planet = await attachPlanet(runtime, realm, {
    connection: createLocalPlanetConnection(demo, {
      createWorker: () =>
        new Worker(new URL('./demo-authority-worker.ts', import.meta.url), { type: 'module' })
    }),
    surfaces
  });
  try {
    planet.on('error', (error) => console.error(`[${demo}]`, error));
    planet.setRegions(regions);
    // The headless frame limit can elapse before a worker returns its first batch.
    if (headless) {
      await planet.whenReady();
      for (let frameId = 0; planet.stats().pendingGeometries; frameId++) {
        realm.world.stepPreRender({ dt: 0, time: 0, frameId });
        realm.flush();
      }
    }
    return planet;
  } catch (error) {
    await planet.dispose();
    throw error;
  }
}

export function requestDemoAction(
  planet: Awaited<ReturnType<typeof attachDemoPlanet>>,
  name: 'excavate' | 'addWater',
  demo: string
): void {
  void planet
    .request({ kind: 'action', name })
    .then((value) => {
      console.log(
        name === 'excavate'
          ? `[${demo}] excavated ${value} cells`
          : `[${demo}] added ${value?.toFixed(2)} water`
      );
    })
    .catch(console.error);
}
