import { isKey, type Model3DComponent, utils3D } from '@galfus/engine';
import { attachDemoPlanet, requestDemoAction } from './demo-planet';
import { runDemoLoop } from '../common/loop';
import { createDemoSession, type HostDemoOptions } from '../common/options';
import { ASTEROID_REGIONS } from './asteroid-world';
import { createAsteroidOrbit } from './asteroid-orbit';
import { ASTEROID_LIQUID_MESH, ASTEROID_TERRAIN_MESH, asteroidColor } from './asteroid-visuals';

/** Small interactive voxel asteroid, driven entirely by the host planet package. */
export async function runDemoPlnt1(options: HostDemoOptions = {}): Promise<void> {
  const { runtime, targetId, windowId, maxFrames, headless } = createDemoSession(
    'Galfus PLNT-1 | Right drag: orbit  Wheel: zoom  G: chunks  E: excavate  W: water  P: pause',
    options
  );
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
    const planet = await attachDemoPlanet(
      runtime,
      realm,
      'plnt1',
      {
        solid: {
          materialId,
          colliders: true,
          mesh: ASTEROID_TERRAIN_MESH,
          colors: { 1: asteroidColor(1), 2: asteroidColor(2) },
          flatShading: true
        },
        primary: {
          color: [0.04, 0.35, 0.9, 1],
          mesh: ASTEROID_LIQUID_MESH,
          frequency: 1.5,
          contrast: 0
        }
      },
      ASTEROID_REGIONS,
      headless
    );
    try {
      runtime.multiverse.createInvocation({
        realmId: realm.realmId,
        targetId,
        cameraSlot: 1,
        clearColor: [0.012, 0.018, 0.035, 1]
      });

      let paused = false,
        showChunks = true;
      const orbit = createAsteroidOrbit(windowId);
      const cameraModel = realm.world.getComponent<Model3DComponent>(camera.entityId, 'Model3D')!;
      runtime.on('pointer', (event) => orbit.pointer(event));
      runtime.on('window', (event) => {
        if (event.windowId === windowId && event.type === 'focusChanged' && !event.focused)
          orbit.cancel();
      });
      runtime.on('keyboard', (event) => {
        if (event.type !== 'input' || event.state !== 'pressed' || event.repeat) return;
        if (isKey(event, 'e')) requestDemoAction(planet, 'excavate', 'plnt1');
        else if (isKey(event, 'w')) requestDemoAction(planet, 'addWater', 'plnt1');
        else if (isKey(event, 'p'))
          void planet.request({ kind: 'pause', paused: (paused = !paused) }).catch(console.error);
        else if (isKey(event, 'g')) showChunks = !showChunks;
      });
      runtime.on('tick', () => {
        if (showChunks) {
          const size = planet.world.chunkSize * planet.world.cellSize;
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
      });
      if (headless) {
        const removed = await planet.request({ kind: 'action', name: 'excavate' });
        if (!removed) throw new Error('Demo excavation failed');
      }
      console.log(
        '[plnt1] Right drag: orbit | Wheel: zoom | G: chunk bounds | E: excavate | W: add water | P: pause | Esc: exit'
      );
      await runDemoLoop(runtime, { windowId, maxFrames, exitKeys: ['escape', 'q'] });
    } finally {
      await planet.dispose();
    }
  } finally {
    runtime.dispose();
  }
}
