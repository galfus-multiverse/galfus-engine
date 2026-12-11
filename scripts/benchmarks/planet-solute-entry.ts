import {
  createFlatGenerator,
  LiquidSimulation,
  MaterialRegistry,
  PlanetScheduler,
  SedimentSimulation,
  SoluteSimulation,
  VoxelWorld
} from '../../host/planet/src';
import type { VoxelCoord } from '../../host/planet/src';

function runSoluteBenchmark() {
  const materials = new MaterialRegistry([
    {
      id: 1,
      name: 'salt',
      density: 1,
      hardness: 1,
      porosity: 0.5,
      permeability: 1,
      compaction: { density: 1, hardness: 1, porosity: 1, permeability: 1 }
    }
  ]);
  const world = new VoxelWorld({
    materials,
    generator: createFlatGenerator({ materialId: 1, height: 16, compactionDepth: 4 }),
    chunkSize: 16,
    maxChunks: 2
  });
  const scheduler = new PlanetScheduler(world, { maxPending: 2 });
  const liquid = new LiquidSimulation(world, {
    stepSeconds: 0.05,
    gravity: { type: 'constant', vector: [0, -1, 0] }
  });
  const sediment = new SedimentSimulation(liquid);
  const solute = new SoluteSimulation(liquid, {
    rules: [{ materialId: 1, solubility: 0.5, dissolveRate: 40, precipitateRate: 40 }]
  });
  const regions: VoxelCoord[] = [
    [0, 0, 0],
    [0, 1, 0]
  ];
  regions.forEach((p) => scheduler.setMode(p, 'active'));
  for (let z = 0; z < 16; z += 2)
    for (let x = 0; x < 16; x += 2) {
      liquid.addLiquid([x, 16, z], 0.5);
      solute.add([x, 16, z], 1, 0.05);
      sediment.add([x, 16, z], 1, 0.02);
    }
  const total = () =>
    regions.reduce(
      (sum, p) => sum + world.getChunk(p).occupancy.reduce((a, b) => a + b / 255, 0),
      0
    ) +
    (solute.totals().get(1) ?? 0) +
    (sediment.totals().get(1) ?? 0);
  const initial = total(),
    times: number[] = [];
  for (let i = 0; i < 12; i++) {
    scheduler.advanceTick();
    scheduler.enqueue(regions);
    let lease = scheduler.claim();
    if (!lease) throw new Error('Liquid job unavailable');
    const start = performance.now();
    if (!liquid.step(scheduler, lease)) throw new Error('Liquid job stale');
    scheduler.advanceTick();
    scheduler.enqueue(regions);
    lease = scheduler.claim();
    if (!lease) throw new Error('Solute job unavailable');
    if (!solute.step(scheduler, lease)) throw new Error('Solute job stale');
    if (i >= 2) times.push(performance.now() - start);
  }
  times.sort((a, b) => a - b);
  const drift = Math.abs(total() - initial);
  if (drift > 1e-6 + initial * 1e-5) throw new Error('Solute benchmark mass balance failed');
  const result = {
    processedCells: 8192,
    steps: times.length,
    p95Ms: times[9],
    massDrift: drift,
    soluteBytes: solute.stats().residentBytes,
    sedimentBytes: sediment.stats().residentBytes,
    pendingJobs: scheduler.pendingCount
  };
  solute.dispose({ discard: true });
  sediment.dispose({ discard: true });
  liquid.dispose({ discard: true });
  scheduler.dispose();
  world.dispose();
  return result;
}
Object.assign(globalThis, { runSoluteBenchmark });
