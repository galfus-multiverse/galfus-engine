import { isKey, type Model3DComponent, utils3D } from '@galfus/engine';
import { LiquidRealmAdapter, PlanetRealmAdapter } from '@galfus/planet';
import { runDemoLoop } from '../common/loop';
import { createDemoSession, type HostDemoOptions } from '../common/options';
import { ASTEROID_REGIONS, createAsteroidWorld } from './asteroid-world';
import { createAsteroidOrbit } from './asteroid-orbit';
import {
  ASTEROID_LIQUID_MESH,
  ASTEROID_TERRAIN_MESH,
  asteroidColor,
  facetedAsteroidMesh
} from './asteroid-visuals';

/** Small interactive voxel asteroid, driven entirely by the host planet package. */
export async function runDemoPlnt1(options: HostDemoOptions = {}): Promise<void> {
  const { runtime, targetId, windowId, maxFrames, headless } = createDemoSession(
    'Galfus PLNT-1 | Right drag: orbit  Wheel: zoom  G: chunks  E: excavate  W: water  P: pause',
    options
  );
  const scene = createAsteroidWorld();
  try {
    const realm = runtime.createRealm3D();
    const camera = realm.createCamera(
      { fovY: 48, near: 0.1, far: 100, cameraSlot: 1 },
      { position: [26, 22, 32] }
    );
    realm.setCameraLookAt(camera, { target: [0, 0, 0], up: [0, 1, 0] });
    realm.setEnvironment({ ambientColor: [0.35, 0.37, 0.44, 1], exposure: 1.2 });
    const sun: [number, number, number] = [16, 28, 20];
    realm.createLight(
      { kind: 'directional', color: [1, 0.93, 0.8], intensity: 2.5 },
      { position: sun, rotation: utils3D.quatFromLookAt(sun, [0, 0, 0]) }
    );
    const materialId = realm.createMaterial({
      baseColor: [1, 1, 1, 0.24],
      surfaceType: 'transparent',
      side: 'double',
      roughness: 0.9
    }).materialId;
    const terrain = new PlanetRealmAdapter(
      scene.world,
      realm,
      materialId,
      asteroidColor,
      [0, 0, 0],
      facetedAsteroidMesh,
      ASTEROID_TERRAIN_MESH
    );
    const water = new LiquidRealmAdapter(scene.liquid, realm, {
      color: [0.04, 0.35, 0.9, 1],
      ...ASTEROID_LIQUID_MESH,
      frequency: 1.4,
      contrast: 0,
      minIntervalSeconds: 0.2
    });
    try {
      for (const region of ASTEROID_REGIONS) {
        terrain.addRegion(region);
        water.addRegion(region);
      }
      terrain.sync();
      water.sync(performance.now() / 1000);
      runtime.multiverse.createInvocation({
        realmId: realm.realmId,
        targetId,
        cameraSlot: 1,
        clearColor: [0.012, 0.018, 0.035, 1]
      });

      let paused = false,
        showChunks = true,
        elapsed = 0;
      const orbit = createAsteroidOrbit(windowId);
      // The density filter reads beyond the default dirty halo, so rebuild all regions after edits.
      const syncTerrain = () => {
        for (const region of ASTEROID_REGIONS) terrain.addRegion(region);
        terrain.sync();
      };
      const cameraModel = realm.world.getComponent<Model3DComponent>(camera.entityId, 'Model3D')!;
      runtime.on('pointer', (event) => orbit.pointer(event));
      runtime.on('window', (event) => {
        if (event.windowId === windowId && event.type === 'focusChanged' && !event.focused)
          orbit.cancel();
      });
      runtime.on('keyboard', (event) => {
        if (event.type !== 'input' || event.state !== 'pressed' || event.repeat) return;
        if (isKey(event, 'e')) {
          console.log(`[plnt1] excavated ${scene.excavate()} cells`);
          syncTerrain();
        } else if (isKey(event, 'w'))
          console.log(`[plnt1] added ${scene.addWater().toFixed(2)} water`);
        else if (isKey(event, 'p')) paused = !paused;
        else if (isKey(event, 'g')) showChunks = !showChunks;
      });
      runtime.on('tick', ({ dt }) => {
        if (showChunks) {
          const size = scene.world.chunkSize * scene.world.cellSize;
          for (const [x, y, z] of ASTEROID_REGIONS)
            realm.drawAabb(
              x * size,
              y * size,
              z * size,
              (x + 1) * size,
              (y + 1) * size,
              (z + 1) * size,
              0.15,
              0.9,
              1,
              0.9
            );
        }
        cameraModel.setPosition(...orbit.position);
        realm.setCameraLookAt(camera, { target: [0, 0, 0], up: [0, 1, 0] });
        if (!paused) {
          elapsed += dt;
          if (elapsed >= 0.1) {
            elapsed = 0;
            scene.step();
          }
        }
        // Finish pending visual updates even while the simulation is paused.
        water.sync(performance.now() / 1000, 1);
      });
      if (headless) {
        scene.step();
        if (!scene.excavate()) throw new Error('Asteroid excavation did not remove any cells');
        syncTerrain();
        water.sync(performance.now() / 1000);
      }
      console.log(
        '[plnt1] Right drag: orbit | Wheel: zoom | G: chunk bounds | E: excavate | W: add water | P: pause | Esc: exit'
      );
      await runDemoLoop(runtime, { windowId, maxFrames, exitKeys: ['escape', 'q'] });
    } finally {
      water.dispose();
      terrain.dispose();
    }
  } finally {
    scene.dispose();
    runtime.dispose();
  }
}
