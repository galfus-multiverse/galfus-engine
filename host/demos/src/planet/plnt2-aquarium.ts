import { isKey, type Model3DComponent, utils3D } from '@galfus/engine';
import { attachDemoPlanet, requestDemoAction } from './demo-planet';
import { runDemoLoop } from '../common/loop';
import { createDemoSession, type HostDemoOptions } from '../common/options';
import { createAsteroidOrbit } from './asteroid-orbit';
import { createAquariumControls } from './aquarium-controls';
import { AQUARIUM_LIQUID_MESH, AQUARIUM_REGIONS, AQUARIUM_TERRAIN_MESH } from './aquarium-world';

const terrainColor = (id: number): readonly [number, number, number, number] =>
  id === 3 ? [0.78, 0.63, 0.37, 1] : id === 2 ? [0.43, 0.27, 0.15, 1] : [0.35, 0.43, 0.48, 1];

/** A finite layered voxel aquarium using constant downward gravity. */
export async function runDemoPlnt2(options: HostDemoOptions = {}): Promise<void> {
  const { runtime, targetId, windowId, maxFrames, headless } = createDemoSession(
    'Galfus PLNT-2 | Right drag: orbit  Wheel: zoom  G: chunks  E: excavate  W: water  P: pause',
    options
  );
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
    const planet = await attachDemoPlanet(
      runtime,
      realm,
      'plnt2',
      {
        solid: {
          materialId,
          colliders: true,
          mesh: AQUARIUM_TERRAIN_MESH,
          colors: { 1: terrainColor(1), 2: terrainColor(2), 3: terrainColor(3) }
        },
        primary: {
          color: [0.05, 0.38, 0.9, 1],
          mesh: AQUARIUM_LIQUID_MESH,
          frequency: 1.5,
          contrast: 0.08
        }
      },
      AQUARIUM_REGIONS,
      headless
    );
    let disposeControls: (() => void) | undefined;
    try {
      runtime.multiverse.createInvocation({
        realmId: realm.realmId,
        targetId,
        cameraSlot: 1,
        clearColor: [0.012, 0.018, 0.035, 1]
      });
      disposeControls = createAquariumControls(runtime, targetId, windowId, (name) =>
        planet.request({ kind: 'action', name })
      );
      let paused = false,
        showChunks = false;
      const orbit = createAsteroidOrbit(windowId);
      const cameraModel = realm.world.getComponent<Model3DComponent>(camera.entityId, 'Model3D')!;
      runtime.on('pointer', (event) => orbit.pointer(event));
      runtime.on('window', (event) => {
        if (event.windowId === windowId && event.type === 'focusChanged' && !event.focused)
          orbit.cancel();
      });
      runtime.on('keyboard', (event) => {
        if (event.type !== 'input' || event.state !== 'pressed' || event.repeat) return;
        if (isKey(event, 'e')) requestDemoAction(planet, 'excavate', 'plnt2');
        else if (isKey(event, 'w')) requestDemoAction(planet, 'addWater', 'plnt2');
        else if (isKey(event, 'p'))
          void planet.request({ kind: 'pause', paused: (paused = !paused) }).catch(console.error);
        else if (isKey(event, 'g')) showChunks = !showChunks;
      });
      runtime.on('tick', () => {
        if (showChunks) {
          const size = planet.world.chunkSize * planet.world.cellSize;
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
      });
      if (headless) {
        const removed = await planet.request({ kind: 'action', name: 'excavate' });
        if (!removed) throw new Error('Demo excavation failed');
      }
      console.log(
        '[plnt2] Water inlet and drain: on-screen switches | Right drag: orbit | Wheel: zoom | G: chunk bounds | E: excavate | W: add water | P: pause | Esc: exit'
      );
      await runDemoLoop(runtime, { windowId, maxFrames, exitKeys: ['escape', 'q'] });
    } finally {
      try {
        disposeControls?.();
      } finally {
        await planet.dispose();
      }
    }
  } finally {
    runtime.dispose();
  }
}
