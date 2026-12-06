import { Realm3D } from '@galfus/engine';
import { initializeGalfusBrowser } from '../../sdk/browser/galfus';
import {
  createFlatGenerator,
  ImmiscibleSimulation,
  LiquidRealmAdapter,
  LiquidSimulation,
  MaterialRegistry,
  VoxelWorld
} from '../../host/planet/src';

async function main() {
  const path = '/pkg/galfus_browser.js';
  const engine = await initializeGalfusBrowser(await import(path));
  engine.platformInit();
  const windowId = engine.windowCreate({
    id: 1,
    canvasId: 'bench',
    title: 'Liquid test',
    size: [256, 256]
  });
  await engine.multiverseAttachWindow(windowId);
  const realm = new Realm3D(992);
  realm.bindEngine(engine);
  const camera = realm.createCamera(
    { fovY: 50, near: 0.1, far: 100, cameraSlot: 1 },
    { position: [0, 0, 4] }
  );
  realm.setCameraLookAt(camera, { target: [0, 0, 0], up: [0, 1, 0] });
  realm.setEnvironment({ ambientColor: [1, 1, 1, 1], exposure: 1 });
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
    generator: createFlatGenerator({ materialId: 1, height: -100, compactionDepth: 4 }),
    chunkSize: 4,
    maxChunks: 2
  });
  const liquid = new LiquidSimulation(world, {
    stepSeconds: 0.05,
    gravity: { type: 'constant', vector: [0, -1, 0] }
  });
  liquid.addLiquid([32, 0, 0], 0.8);
  const adapter = new LiquidRealmAdapter(liquid, realm, {
    color: [0.2, 0.7, 0.9, 0.75],
    frequency: 5,
    speed: 4,
    contrast: 0.9
  });
  adapter.addRegion([8, 0, 0]);
  adapter.sync(0);
  if (!adapter.getRegion([8, 0, 0])?.geometryId)
    throw new Error('Liquid adapter did not publish geometry');
  const geometry = (direction: number) => ({
    positions: new Float32Array([-2, -2, 0, 2, -2, 0, 2, 2, 0, -2, 2, 0]),
    normals: new Float32Array([0, 0, 1, 0, 0, 1, 0, 0, 1, 0, 0, 1]),
    uvs: new Float32Array(8),
    uv1: new Float32Array([direction, 0, direction, 0, direction, 0, direction, 0]),
    indices: new Uint32Array([0, 1, 2, 0, 2, 3])
  });
  const geo = realm.createGeometry(geometry(0)).geometryId;
  const quad = realm.createModel({ geometryId: geo, materialId: adapter.materialId });
  realm.flush();
  engine.multiverseCreateTarget(992, { kind: { type: 'window', windowId } });
  engine.multiverseCreateInvocation(992, {
    realmId: 992,
    targetId: 992,
    cameraSlot: 1,
    viewport: { width: { vw: 100 }, height: { vh: 100 } },
    enabled: true,
    clearColor: [0.02, 0.03, 0.04, 1]
  });
  engine.multiverseResolve();
  let frame = 0,
    nextDt = 0;
  let primaryAdapter: LiquidRealmAdapter | undefined,
    secondaryAdapter: LiquidRealmAdapter | undefined;
  const render = () => {
    realm.flush();
    engine.multiverseResolve();
    const dt = nextDt;
    nextDt = 0;
    engine.multiverseDispatch(++frame, dt);
  };
  const loop = () => {
    render();
    requestAnimationFrame(loop);
  };
  requestAnimationFrame(loop);
  return {
    direction(value: number) {
      realm.updateGeometry(geo, geometry(value));
      render();
    },
    advance(seconds: number) {
      nextDt = seconds;
      render();
    },
    errors() {
      return engine.engineDrainErrors();
    },
    showActual() {
      realm.destroyEntity(quad);
      adapter.setOrigin([32, 0, 0]);
      adapter.sync(1);
      render();
    },
    removeActual() {
      adapter.removeRegion([8, 0, 0]);
      render();
    },
    showPhases() {
      const phases = new ImmiscibleSimulation(liquid, {
        primaryDensity: 1,
        secondaryDensity: 0.8,
        secondaryViscosity: 2,
        separationRate: 1
      });
      phases.add([34, 0, 0], 0.8);
      primaryAdapter = new LiquidRealmAdapter(phases.primarySurface, realm, {
        color: [0.1, 0.35, 1, 1],
        origin: [33, 0, 0]
      });
      secondaryAdapter = new LiquidRealmAdapter(phases.secondarySurface, realm, {
        color: [1, 0.3, 0.05, 1],
        origin: [33, 0, 0]
      });
      primaryAdapter.addRegion([8, 0, 0]);
      secondaryAdapter.addRegion([8, 0, 0]);
      primaryAdapter.sync(2);
      secondaryAdapter.sync(2);
      if (
        !primaryAdapter.getRegion([8, 0, 0])?.geometryId ||
        !secondaryAdapter.getRegion([8, 0, 0])?.geometryId
      )
        throw new Error('Phase geometry was not published');
      render();
    },
    removeSecondary() {
      secondaryAdapter?.removeRegion([8, 0, 0]);
      render();
    },
    removePrimary() {
      primaryAdapter?.removeRegion([8, 0, 0]);
      render();
    }
  };
}
Object.assign(globalThis, { liquidVisualReady: main() });
