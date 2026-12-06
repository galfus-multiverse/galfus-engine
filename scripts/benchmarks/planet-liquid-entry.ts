import {
  createFlatGenerator,
  LiquidSimulation,
  MaterialRegistry,
  PlanetScheduler,
  VoxelWorld
} from '../../host/planet/src';
import type { VoxelCoord } from '../../host/planet/src';

function runLiquidBenchmark(porous = false) {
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
    generator: createFlatGenerator({
      materialId: 1,
      height: porous ? 16 : -1000,
      compactionDepth: 4
    }),
    chunkSize: 16,
    maxChunks: 32
  });
  const scheduler = new PlanetScheduler(world, { maxPending: 2 });
  const liquid = new LiquidSimulation(world, {
    stepSeconds: 0.05,
    gravity: { type: 'constant', vector: [0, -1, 0] }
  });
  const regions: VoxelCoord[] = [];
  for (let z = 0; z < 4; z++)
    for (let y = 0; y < 2; y++)
      for (let x = 0; x < 4; x++) {
        const coord: VoxelCoord = [x, y, z];
        regions.push(coord);
        scheduler.setMode(coord, 'active');
      }
  for (let z = 0; z < 64; z += 2)
    for (let x = 0; x < 64; x += 2) {
      liquid.addLiquid([x, porous ? 16 : 31, z], 0.5);
      if (porous) liquid.addPoreLiquid([x, 15, z], 0.1);
    }
  const initial = liquid.stats().totalLiquid,
    timings: number[] = [];
  for (let i = 0; i < 12; i++) {
    scheduler.advanceTick();
    scheduler.enqueue(regions);
    const lease = scheduler.claim();
    if (!lease) throw new Error('Benchmark job not ready');
    const start = performance.now();
    if (!liquid.step(scheduler, lease)) throw new Error('Unexpected stale benchmark step');
    if (i >= 2) timings.push(performance.now() - start);
  }
  timings.sort((a, b) => a - b);
  const stats = liquid.stats(scheduler);
  if (
    Math.abs(stats.totalLiquid - initial) > 1e-6 + initial * 1e-5 ||
    stats.pendingJobs !== 0 ||
    (porous ? liquid.getPoreCell([0, 15, 0]).amount <= 0 : liquid.getCell([0, 30, 0]).amount <= 0)
  )
    throw new Error('Browser liquid conservation or flow verification failed');
  const result = {
    regions: regions.length,
    porous,
    activeCells: stats.activeCells,
    liquidChunks: stats.liquidChunks,
    liquidBytes: stats.residentBytes,
    solidBytes: world.residentBytes,
    estimatedWorkArrayBytes: stats.lastTemporaryBytes,
    pendingJobs: stats.pendingJobs,
    p50Ms: timings[5],
    p95Ms: timings[9],
    massDrift: Math.abs(stats.totalLiquid - initial),
    initialMass: initial
  };
  liquid.dispose({ discard: true });
  scheduler.dispose();
  world.dispose();
  return result;
}
Object.assign(globalThis, { runLiquidBenchmark });
