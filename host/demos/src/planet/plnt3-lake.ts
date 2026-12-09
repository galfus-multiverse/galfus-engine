import { isKey, type Model3DComponent } from '@galfus/engine';
import { runDemoLoop } from '../common/loop';
import { createDemoSession, type HostDemoOptions } from '../common/options';
import { createAsteroidOrbit } from './asteroid-orbit';
import { createLakeVisuals, LAKE_BACKGROUND, LAKE_ORBIT_SCALE, LAKE_TARGET } from './lake-visuals';
import { createLakeWorld, LAKE_REGIONS } from './lake-world';

/** A shallow voxel lake with an irregular shoreline and simulated water. */
export async function runDemoPlnt3(options: HostDemoOptions = {}): Promise<void> {
  const controls =
    'Right drag: orbit | Wheel: zoom | G: chunks | W: add water | P: pause | Esc: exit';
  const { runtime, targetId, windowId, maxFrames } = createDemoSession(
    `Galfus PLNT-3 | Voxel Lake | ${controls}`,
    options
  );
  const scene = createLakeWorld();
  try {
    // Let the waterfall reach the lake before publishing the first frame.
    for (let i = 0; i < 32; i++) scene.step();
    const realm = runtime.createRealm3D();
    const { camera, terrain, water } = createLakeVisuals(realm, scene);
    try {
      for (const region of LAKE_REGIONS) {
        terrain.addRegion(region);
        water.addRegion(region);
      }
      terrain.sync();
      let lastWaterUpdate = performance.now() / 1000;
      water.sync(lastWaterUpdate);
      runtime.multiverse.createInvocation({
        realmId: realm.realmId,
        targetId,
        cameraSlot: 1,
        clearColor: LAKE_BACKGROUND
      });

      let paused = false,
        showChunks = false,
        elapsed = 0;
      const orbit = createAsteroidOrbit(windowId);
      const cameraModel = realm.world.getComponent<Model3DComponent>(camera.entityId, 'Model3D')!;
      runtime.on('pointer', (event) => orbit.pointer(event));
      runtime.on('window', (event) => {
        if (event.windowId === windowId && event.type === 'focusChanged' && !event.focused)
          orbit.cancel();
      });
      runtime.on('keyboard', (event) => {
        if (event.type !== 'input' || event.state !== 'pressed' || event.repeat) return;
        if (isKey(event, 'w')) console.log(`[plnt3] added ${scene.addWater().toFixed(2)} water`);
        else if (isKey(event, 'p')) paused = !paused;
        else if (isKey(event, 'g')) showChunks = !showChunks;
      });
      runtime.on('tick', ({ dt }) => {
        if (showChunks) {
          const s = scene.world.chunkSize * scene.world.cellSize;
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
        if (!paused) {
          elapsed += dt;
          if (elapsed >= 0.1) {
            elapsed %= 0.1;
            scene.step();
          }
        }
        const now = performance.now() / 1000;
        if (now - lastWaterUpdate >= 0.2) {
          water.sync(now);
          lastWaterUpdate = now;
        }
      });
      console.log(`[plnt3] ${controls}`);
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
