import { Realm3D } from '@galfus/engine';
import { initializeGalfusBrowser } from '../../sdk/browser/galfus';
import {
  LIQUID_FLOW_EFFECT,
  PlanetWorkerClient,
  PlanetWorkerRealmAdapter
} from '../../host/planet/src';

async function main() {
  const path = '/pkg/galfus_browser.js';
  const engine = await initializeGalfusBrowser(await import(path));
  engine.platformInit();
  const windowId = engine.windowCreate({
    id: 1,
    canvasId: 'bench',
    title: 'Worker render test',
    size: [256, 256]
  });
  await engine.multiverseAttachWindow(windowId);
  const realm = new Realm3D(989);
  realm.bindEngine(engine);
  const camera = realm.createCamera(
    { fovY: 50, near: 0.1, far: 100, cameraSlot: 1 },
    { position: [2, 6, 7] }
  );
  realm.setCameraLookAt(camera, { target: [2, 0, 2], up: [0, 1, 0] });
  realm.setEnvironment({ ambientColor: [1, 1, 1, 1], exposure: 1 });
  const material = realm.createMaterial({
    baseColor: [1, 1, 1, 1],
    emissiveColor: [0.8, 0.1, 0.05, 1]
  }).materialId;
  const worker = new Worker('/worker.js', { type: 'module' }),
    client = new PlanetWorkerClient(worker);
  await client.request({
    kind: 'init',
    config: {
      materials: [
        {
          id: 1,
          name: 'soil',
          density: 1,
          hardness: 1,
          porosity: 0.5,
          permeability: 0.5,
          compaction: { density: 1, hardness: 1, porosity: 1, permeability: 1 }
        }
      ],
      generator: { type: 'flat', materialId: 1, height: 0, compactionDepth: 10 },
      chunkSize: 4,
      maxChunks: 4,
      liquid: { stepSeconds: 0.1, gravity: { type: 'constant', vector: [0, -1, 0] } },
      phase: { primaryDensity: 1, secondaryDensity: 0.8, secondaryViscosity: 1, separationRate: 1 },
      scheduler: { maxPending: 1 }
    }
  });
  const adapter = new PlanetWorkerRealmAdapter(client, realm, material, 4, 1);
  adapter.addRegion([0, -1, 0]);
  if ((await adapter.sync()) !== 1) throw new Error('Initial worker geometry was not published');
  engine.multiverseCreateTarget(989, { kind: { type: 'window', windowId } });
  engine.multiverseCreateInvocation(989, {
    realmId: 989,
    targetId: 989,
    cameraSlot: 1,
    viewport: { width: { vw: 100 }, height: { vh: 100 } },
    enabled: true,
    clearColor: [0.02, 0.03, 0.04, 1]
  });
  engine.multiverseResolve();
  let frame = 0;
  const render = () => {
    realm.flush();
    engine.multiverseResolve();
    engine.multiverseDispatch(++frame, 1 / 60);
  };
  let running = true;
  const loop = () => {
    if (running) render();
    requestAnimationFrame(loop);
  };
  requestAnimationFrame(loop);
  const makeLiquid = (
    color: [number, number, number, number],
    surface: 'primary' | 'secondary'
  ) => {
    const id = realm.createMaterial({
      baseColor: color,
      surfaceType: 'opaque',
      side: 'double',
      roughness: 0.2,
      metallic: 0,
      shaderEffect: LIQUID_FLOW_EFFECT,
      customParams: [[4, 3, 0.5, 0]]
    }).materialId;
    return new PlanetWorkerRealmAdapter(client, realm, id, 4, 1, { surface });
  };
  const primary = makeLiquid([0.05, 0.2, 1, 1], 'primary');
  const secondary = makeLiquid([1, 0.4, 0.02, 1], 'secondary');
  return {
    distance: () => realm.raycast([2.5, 2, 2.5], [0, -1, 0], 8)[0]?.distance,
    renderStats: () => adapter.stats(),
    sphereDistance: () => realm.spherecast([2.5, 2, 2.5], [0, -1, 0], 0.1, 8)[0]?.distance,
    edit: async () => {
      for (let z = 0; z < 4; z++)
        for (let x = 0; x < 4; x++)
          await client.request({
            kind: 'solid',
            operation: 'remove',
            position: [x, -1, z],
            amount: 255
          });
      running = false;
      const originalFlush = realm.flush.bind(realm);
      realm.flush = () => {
        originalFlush();
        throw new Error('Injected worker publication failure');
      };
      try {
        await adapter.sync();
        throw new Error('Worker publication failure was not propagated');
      } catch (error) {
        if (!(error instanceof Error) || error.message !== 'Injected worker publication failure')
          throw error;
        if (adapter.pendingCount !== 1) throw new Error('Failed publication was not retained');
      } finally {
        realm.flush = originalFlush;
      }
      if (
        (await adapter.sync()) !== 1 ||
        adapter.getRegion([0, -1, 0])?.publishedRevision !== client.revision
      )
        throw new Error('Edited worker geometry was not recovered');
      running = true;
      render();
    },
    remove: async () => {
      adapter.removeRegion([0, -1, 0]);
      await adapter.sync();
      render();
    },
    primary: async () => {
      await client.request({
        kind: 'liquid',
        operation: 'add',
        phase: 'primary',
        compartment: 'free',
        position: [1, 0, 1],
        amount: 0.8
      });
      primary.addRegion([0, 0, 0]);
      if ((await primary.sync()) !== 1) throw new Error('Primary surface was not published');
      render();
    },
    secondary: async () => {
      await client.request({
        kind: 'liquid',
        operation: 'add',
        phase: 'secondary',
        compartment: 'free',
        position: [2, 0, 1],
        amount: 0.8
      });
      secondary.addRegion([0, 0, 0]);
      if ((await secondary.sync()) !== 1) throw new Error('Secondary surface was not published');
      render();
    },
    errors: () => engine.engineDrainErrors()
  };
}
Object.assign(globalThis, { workerPlanetVisualReady: main() });
