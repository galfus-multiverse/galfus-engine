import { isKey, type Model3DComponent, utils3D } from '@galfus/engine';
import { LiquidRealmAdapter, PlanetRealmAdapter } from '@galfus/planet';
import { runDemoLoop } from '../common/loop';
import { createDemoSession, type HostDemoOptions } from '../common/options';
import { createAsteroidOrbit } from './asteroid-orbit';
import {
  AQUARIUM_LIQUID_MESH,
  AQUARIUM_REGIONS,
  AQUARIUM_TERRAIN_MESH,
  createAquariumWorld
} from './aquarium-world';

const terrainColor = (id: number): readonly [number, number, number, number] =>
  id === 3 ? [0.78, 0.63, 0.37, 1] : id === 2 ? [0.43, 0.27, 0.15, 1] : [0.35, 0.43, 0.48, 1];

/** A finite layered voxel aquarium using constant downward gravity. */
export async function runDemoPlnt2(options: HostDemoOptions = {}): Promise<void> {
  const { runtime, targetId, windowId, maxFrames, headless } = createDemoSession(
    'Galfus PLNT-2 | Right drag: orbit  Wheel: zoom  G: chunks  E: excavate  W: water  P: pause',
    options
  );
  const scene = createAquariumWorld();
  try {
    const realm = runtime.createRealm3D();
    const camera = realm.createCamera(
      { fovY: 50, near: 0.1, far: 120, cameraSlot: 1 },
      { position: [33.8, 28.6, 41.6] }
    );
    const target: [number, number, number] = [0, -1, 0];
    realm.setCameraLookAt(camera, { target, up: [0, 1, 0] });
    realm.setEnvironment({ ambientColor: [0.4, 0.43, 0.48, 1], exposure: 1.2 });
    const sun: [number, number, number] = [16, 28, 20];
    realm.createLight(
      { kind: 'directional', color: [1, 0.95, 0.85], intensity: 2.5 },
      { position: sun, rotation: utils3D.quatFromLookAt(sun, target) }
    );
    const materialId = realm.createMaterial({
      baseColor: [1, 1, 1, 1],
      surfaceType: 'opaque',
      side: 'double',
      roughness: 0.9
    }).materialId;
    const terrain = new PlanetRealmAdapter(
      scene.world,
      realm,
      materialId,
      terrainColor,
      [0, 0, 0],
      undefined,
      AQUARIUM_TERRAIN_MESH
    );
    const water = new LiquidRealmAdapter(scene.liquid, realm, {
      color: [0.05, 0.38, 0.9, 1],
      ...AQUARIUM_LIQUID_MESH,
      frequency: 1.5,
      contrast: 0.08
    });
    try {
      for (const region of AQUARIUM_REGIONS) {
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
        showChunks = false,
        elapsed = 0,
        lastWaterUpdate = 0;
      const orbit = createAsteroidOrbit(windowId);
      const cameraModel = realm.world.getComponent<Model3DComponent>(camera.entityId, 'Model3D')!;
      runtime.on('pointer', (event) => orbit.pointer(event));
      runtime.on('window', (event) => {
        if (event.windowId === windowId && event.type === 'focusChanged' && !event.focused)
          orbit.cancel();
      });
      runtime.on('keyboard', (event) => {
        if (event.type !== 'input' || event.state !== 'pressed' || event.repeat) return;
        if (isKey(event, 'e')) {
          console.log(`[plnt2] excavated ${scene.excavate()} cells`);
          terrain.sync();
        } else if (isKey(event, 'w'))
          console.log(`[plnt2] added ${scene.addWater().toFixed(2)} water`);
        else if (isKey(event, 'p')) paused = !paused;
        else if (isKey(event, 'g')) showChunks = !showChunks;
      });
      runtime.on('tick', ({ dt }) => {
        if (showChunks) {
          const size = scene.world.chunkSize * scene.world.cellSize;
          for (const [x, y, z] of AQUARIUM_REGIONS)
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
        const [x, y, z] = orbit.position;
        cameraModel.setPosition(x * 1.3, y * 1.3, z * 1.3);
        realm.setCameraLookAt(camera, { target, up: [0, 1, 0] });
        if (!paused) {
          elapsed += dt;
          if (elapsed >= 0.1) {
            elapsed = 0;
            scene.feedInlet();
            scene.step();
          }
        }
        const now = performance.now() / 1000;
        if (now - lastWaterUpdate >= 0.2) {
          // Publish adjacent chunks from the same simulation state.
          water.sync(now);
          lastWaterUpdate = now;
        }
      });
      if (headless) {
        scene.step();
        if (!scene.excavate()) throw new Error('Aquarium excavation failed');
        terrain.sync();
        water.sync(performance.now() / 1000);
      }
      console.log(
        '[plnt2] Right drag: orbit | Wheel: zoom | G: chunk bounds | E: excavate | W: add water | P: pause | Esc: exit'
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
