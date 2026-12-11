import { isKey, type Model3DComponent } from '@galfus/engine';
import { runDemoLoop } from '../common/loop';
import { createDemoSession, type HostDemoOptions } from '../common/options';
import { createAsteroidOrbit } from './asteroid-orbit';
import { createLakeVisuals, LAKE_BACKGROUND, LAKE_ORBIT_SCALE, LAKE_TARGET } from './lake-visuals';
import { LAKE_REGIONS } from './lake-world';
import { attachDemoPlanet, requestDemoAction } from './demo-planet';

/** A shallow voxel lake with an irregular shoreline and simulated water. */
export async function runDemoPlnt3(options: HostDemoOptions = {}): Promise<void> {
  const controls =
    'Right drag: orbit | Wheel: zoom | G: chunks | W: add water | P: pause | Esc: exit';
  const { runtime, targetId, windowId, maxFrames, headless } = createDemoSession(
    `Galfus PLNT-3 | Voxel Lake | ${controls}`,
    options
  );
  try {
    const realm = runtime.createRealm3D();
    const { camera, surfaces } = createLakeVisuals(realm);
    const planet = await attachDemoPlanet(
      runtime,
      realm,
      'plnt3',
      surfaces,
      LAKE_REGIONS,
      headless
    );
    try {
      runtime.multiverse.createInvocation({
        realmId: realm.realmId,
        targetId,
        cameraSlot: 1,
        clearColor: LAKE_BACKGROUND
      });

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
        if (isKey(event, 'w')) requestDemoAction(planet, 'addWater', 'plnt3');
        else if (isKey(event, 'p'))
          void planet.request({ kind: 'pause', paused: (paused = !paused) }).catch(console.error);
        else if (isKey(event, 'g')) showChunks = !showChunks;
      });
      runtime.on('tick', () => {
        if (showChunks) {
          const s = planet.world.chunkSize * planet.world.cellSize;
          for (const [x, y, z] of LAKE_REGIONS)
            realm.drawAabb(
              x * s,
              y * s,
              z * s,
              (x + 1) * s,
              (y + 1) * s,
              (z + 1) * s,
              0.2,
              0.9,
              1,
              0.7
            );
        }
        const [x, y, z] = orbit.position;
        cameraModel.setPosition(x * LAKE_ORBIT_SCALE, y * LAKE_ORBIT_SCALE, z * LAKE_ORBIT_SCALE);
        realm.setCameraLookAt(camera, { target: LAKE_TARGET, up: [0, 1, 0] });
      });
      console.log(`[plnt3] ${controls}`);
      await runDemoLoop(runtime, { windowId, maxFrames, exitKeys: ['escape', 'q'] });
    } finally {
      await planet.dispose();
    }
  } finally {
    runtime.dispose();
  }
}
