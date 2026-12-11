import { Realm3D } from '@galfus/engine';
import { initializeGalfusBrowser } from '../../sdk/browser/galfus';
import {
  createFlatGenerator,
  MaterialRegistry,
  PlanetRealmAdapter,
  PlanetScheduler,
  VoxelWorld
} from '../../host/planet/src';

async function main() {
  const wasmPath = '/pkg/galfus_browser.js';
  const wasm = await import(wasmPath);
  const engine = await initializeGalfusBrowser(wasm);
  engine.platformInit();
  const windowId = engine.windowCreate({
    id: 1,
    canvasId: 'bench',
    title: 'Planet test',
    size: [256, 256]
  });
  await engine.multiverseAttachWindow(windowId);
  const realm = new Realm3D(991);
  realm.bindEngine(engine);
  const camera = realm.createCamera(
    { fovY: 50, near: 0.1, far: 100, cameraSlot: 1 },
    { position: [2, 6, 7] }
  );
  realm.setCameraLookAt(camera, { target: [2, 0, 2], up: [0, 1, 0] });
  realm.setEnvironment({ ambientColor: [1, 1, 1, 1], exposure: 1 });
  const materialId = realm.createMaterial({
    baseColor: [1, 1, 1, 1],
    emissiveColor: [0.8, 0.1, 0.05, 1]
  }).materialId;
  const materials = new MaterialRegistry([
    {
      id: 1,
      name: 'soil',
      density: 1,
      hardness: 1,
      porosity: 0.5,
      permeability: 0.5,
      compaction: { density: 1, hardness: 1, porosity: 1, permeability: 1 }
    }
  ]);
  const world = new VoxelWorld({
    materials,
    generator: createFlatGenerator({ materialId: 1, height: 0, compactionDepth: 10 }),
    chunkSize: 4,
    maxChunks: 2
  });
  const adapter = new PlanetRealmAdapter(world, realm, materialId);
  adapter.addRegion([0, -1, 0]);
  const scheduler = new PlanetScheduler(world, { maxPending: 1 });
  scheduler.setMode([0, -1, 0], 'paused');
  scheduler.enqueue([[0, -1, 0]]);
  if (scheduler.claim() !== undefined) throw new Error('Paused region was scheduled');
  scheduler.setMode([0, -1, 0], 'active');
  const lease = scheduler.claim();
  if (!lease || !scheduler.complete(lease)) throw new Error('Active region was not scheduled');
  scheduler.dispose();
  adapter.sync();
  engine.multiverseCreateTarget(991, { kind: { type: 'window', windowId } });
  engine.multiverseCreateInvocation(991, {
    realmId: 991,
    targetId: 991,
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
  const loop = () => {
    render();
    requestAnimationFrame(loop);
  };
  requestAnimationFrame(loop);
  return {
    render,
    distance: () => realm.raycast([2.5, 2, 2.5], [0, -1, 0], 8)[0]?.distance,
    sphereDistance: () => realm.spherecast([2.5, 2, 2.5], [0, -1, 0], 0.1, 8)[0]?.distance,
    edit: () => {
      for (let z = 0; z < 4; z++) for (let x = 0; x < 4; x++) world.removeSolid([x, -1, z], 255);
      adapter.sync();
      render();
    },
    remove: () => {
      adapter.removeRegion([0, -1, 0]);
      render();
    }
  };
}
Object.assign(globalThis, { planetVisualReady: main() });
