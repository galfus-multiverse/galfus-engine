import { resolve } from 'node:path';
import { Realm3D } from '@galfus/engine';
import { GalfusNode } from '@galfus/transport-node';
import {
  createFlatGenerator,
  ImmiscibleSimulation,
  LiquidRealmAdapter,
  LiquidSimulation,
  MaterialRegistry,
  PlanetRealmAdapter,
  VoxelWorld
} from '../../host/planet/src';

const engine = new GalfusNode(resolve('build/cargo-target/debug/galfus.node'));
engine.platformInitHeadless();
const realm = new Realm3D(987);
realm.bindEngine(engine);
const materials = new MaterialRegistry([
  {
    id: 1,
    name: 'soil',
    density: 1,
    hardness: 1,
    porosity: 0.5,
    permeability: 1,
    compaction: { density: 1, hardness: 1, porosity: 1, permeability: 1 }
  }
]);
const world = new VoxelWorld({
  materials,
  generator: createFlatGenerator({ materialId: 1, height: 0, compactionDepth: 10 }),
  chunkSize: 4,
  maxChunks: 8
});
const materialId = realm.createMaterial({ baseColor: [1, 1, 1, 1] }).materialId;
const terrain = new PlanetRealmAdapter(world, realm, materialId);
const liquid = new LiquidSimulation(world, {
  stepSeconds: 0.05,
  gravity: { type: 'constant', vector: [0, -1, 0] }
});
const phases = new ImmiscibleSimulation(liquid, {
  primaryDensity: 1,
  secondaryDensity: 0.8,
  secondaryViscosity: 1,
  separationRate: 1
});
const primary = new LiquidRealmAdapter(phases.primarySurface, realm);
const secondary = new LiquidRealmAdapter(phases.secondarySurface, realm);
try {
  terrain.addRegion([0, -1, 0]);
  terrain.sync();
  const hit = () => realm.raycast([1.5, 2, 1.5], [0, -1, 0], 8)[0]?.distance;
  const before = hit();
  if (before === undefined || Math.abs(before - 2) > 0.02)
    throw new Error('Initial terrain collider missing');
  world.removeSolid([1, -1, 1], 255);
  const originalFlush = realm.flush.bind(realm);
  realm.flush = () => {
    originalFlush();
    throw new Error('Injected publication failure');
  };
  try {
    terrain.sync();
    throw new Error('Publication failure was not propagated');
  } catch (error) {
    if (!(error instanceof Error) || error.message !== 'Injected publication failure') throw error;
  }
  realm.flush = originalFlush;
  if (!terrain.pendingCount) throw new Error('Failed publication was not queued for recovery');
  terrain.sync();
  const after = hit();
  if (after === undefined || after <= 2.1 || terrain.pendingCount)
    throw new Error('Terrain collider recovery failed');
  liquid.addLiquid([1, 0, 1], 0.5);
  phases.add([2, 0, 1], 0.5);
  primary.addRegion([0, 0, 0]);
  secondary.addRegion([0, 0, 0]);
  primary.sync(0);
  secondary.sync(0);
  if (!primary.getRegion([0, 0, 0])?.geometryId || !secondary.getRegion([0, 0, 0])?.geometryId)
    throw new Error('Phase geometry was not published');
  console.log(
    JSON.stringify({
      runtime: process.version,
      before,
      after,
      terrainRevision: world.revision,
      phaseMeshes: 2
    })
  );
} finally {
  secondary.dispose();
  primary.dispose();
  terrain.dispose();
  const remainingOil = phases.getCell([2, 0, 1]).secondary;
  if (remainingOil) phases.remove([2, 0, 1], remainingOil);
  phases.dispose();
  liquid.dispose({ discard: true });
  world.dispose();
  realm.dispose();
  engine.platformShutdown();
}
