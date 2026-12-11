import {
  createFlatGenerator,
  LiquidSimulation,
  MaterialRegistry,
  PlanetScheduler,
  SedimentSimulation,
  VoxelWorld
} from '../../host/planet/src';
import type { VoxelCoord } from '../../host/planet/src';

function runSedimentBenchmark() {
  const materials = new MaterialRegistry([
    {
      id: 1,
      name: 'soil',
      density: 1,
      hardness: 1,
      porosity: 0.5,
      permeability: 0,
      compaction: { density: 1, hardness: 1, porosity: 1, permeability: 1 },
      erosion: { threshold: 0.01, rate: 500, settlingRate: 50 }
    }
  ]);
  const world = new VoxelWorld({
    materials,
    generator: createFlatGenerator({ materialId: 1, height: 16, compactionDepth: 4 }),
    chunkSize: 16,
    maxChunks: 2
  });
  const scheduler = new PlanetScheduler(world, { maxPending: 2 }),
    liquid = new LiquidSimulation(world, {
      stepSeconds: 0.05,
      gravity: { type: 'constant', vector: [0, -1, 0] }
    }),
    sediment = new SedimentSimulation(liquid);
  const regions: VoxelCoord[] = [
    [0, 0, 0],
    [0, 1, 0]
  ];
  regions.forEach((p) => scheduler.setMode(p, 'active'));
  for (let z = 0; z < 16; z += 2)
    for (let x = 0; x < 16; x += 2) {
      liquid.addLiquid([x, 16, z], 0.5);
      sediment.add([x, 16, z], 1, 0.05);
    }
  const solidMass = () =>
    regions.reduce(
      (sum, p) => sum + world.getChunk(p).occupancy.reduce((a, b) => a + b / 255, 0),
      0
    );
  const initialSolid = solidMass(),
    initialSuspended = sediment.totals().get(1) ?? 0,
    initialWater = liquid.stats().totalLiquid;
  const fluidTimes: number[] = [],
    terrainTimes: number[] = [];
  for (let i = 0; i < 12; i++) {
    scheduler.advanceTick();
    scheduler.enqueue(regions);
    let lease = scheduler.claim();
    if (!lease) throw new Error('Liquid job unavailable');
    let start = performance.now();
    if (!liquid.step(scheduler, lease)) throw new Error('Stale liquid job');
    if (i >= 2) fluidTimes.push(performance.now() - start);
    scheduler.advanceTick();
    scheduler.enqueue(regions);
    lease = scheduler.claim();
    if (!lease) throw new Error('Sediment job unavailable');
    start = performance.now();
    if (!sediment.step(scheduler, lease)) throw new Error('Stale sediment job');
    if (i >= 2) terrainTimes.push(performance.now() - start);
  }
  fluidTimes.sort((a, b) => a - b);
  terrainTimes.sort((a, b) => a - b);
  const suspended = sediment.totals().get(1) ?? 0,
    solid = solidMass(),
    water = liquid.stats().totalLiquid,
    stats = sediment.stats();
  if (
    Math.abs(solid + suspended - initialSolid - initialSuspended) >
      1e-6 + (initialSolid + initialSuspended) * 1e-5 ||
    Math.abs(water - initialWater) > 1e-6 + initialWater * 1e-5
  )
    throw new Error('Sediment benchmark mass balance failed');
  const result = {
    regions: regions.length,
    processedCells: regions.length * 16 ** 3,
    liquidP95Ms: fluidTimes[9],
    sedimentP95Ms: terrainTimes[9],
    sedimentBytes: stats.residentBytes,
    debtEntries: stats.debtEntries,
    pendingJobs: scheduler.pendingCount,
    solidAndSedimentDrift: Math.abs(solid + suspended - initialSolid - initialSuspended),
    waterDrift: Math.abs(water - initialWater)
  };
  sediment.dispose({ discard: true });
  liquid.dispose({ discard: true });
  scheduler.dispose();
  world.dispose();
  return result;
}
Object.assign(globalThis, { runSedimentBenchmark });
