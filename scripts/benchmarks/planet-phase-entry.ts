import {
  buildLiquidMesh,
  createFlatGenerator,
  ImmiscibleSimulation,
  LiquidSimulation,
  MaterialRegistry,
  PlanetScheduler,
  SoluteSimulation,
  VoxelWorld
} from '../../host/planet/src';
import type { VoxelCoord } from '../../host/planet/src';

function runPhaseBenchmark() {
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
  const phases = new ImmiscibleSimulation(liquid, {
    primaryDensity: 1,
    secondaryDensity: 0.8,
    secondaryViscosity: 2,
    separationRate: 1
  });
  const solute = new SoluteSimulation(liquid, {
    rules: [{ materialId: 1, solubility: 1, dissolveRate: 0, precipitateRate: 0 }]
  });
  const oilSolute = new SoluteSimulation(liquid, {
    phase: 'secondary',
    rules: [{ materialId: 1, solubility: 1, dissolveRate: 0, precipitateRate: 0 }]
  });
  const regions: VoxelCoord[] = [
    [0, 0, 0],
    [0, 1, 0]
  ];
  regions.forEach((p) => scheduler.setMode(p, 'active'));
  for (let z = 0; z < 16; z += 2)
    for (let x = 0; x < 16; x += 2) {
      const p: VoxelCoord = [x, 16, z];
      liquid.addLiquid(p, 0.25);
      phases.add(p, 0.25);
      solute.add(p, 1, 0.05);
      oilSolute.add(p, 1, 0.05);
    }
  const initialLiquid = liquid.stats().totalLiquid,
    initialOil = phases.totals().free,
    times: number[] = [];
  for (let i = 0; i < 12; i++) {
    const start = performance.now();
    for (const simulation of [liquid, phases]) {
      scheduler.advanceTick();
      scheduler.enqueue(regions);
      const lease = scheduler.claim();
      if (!lease || !simulation.step(scheduler, lease))
        throw new Error('Simulation job unavailable or stale');
    }
    if (i >= 2) times.push(performance.now() - start);
  }
  times.sort((a, b) => a - b);
  const meshStart = performance.now();
  const mesh = buildLiquidMesh(phases.secondarySurface, regions[1]!);
  const meshMs = performance.now() - meshStart;
  const liquidDrift = Math.abs(liquid.stats().totalLiquid - initialLiquid);
  const oil = phases.totals(),
    oilDrift = Math.abs(oil.free + oil.pore - initialOil);
  const soluteDrift = Math.max(
    Math.abs((solute.totals().get(1) ?? 0) - 3.2),
    Math.abs((oilSolute.totals().get(1) ?? 0) - 3.2)
  );
  if (Math.max(liquidDrift, oilDrift, soluteDrift) > 1e-5)
    throw new Error('Phase benchmark mass balance failed');
  const result = {
    processedCells: 8192,
    steps: times.length,
    p95CycleMs: times[9],
    liquidDrift,
    oilDrift,
    soluteDrift,
    meshMs,
    vertices: mesh.positions.length / 3,
    pendingJobs: scheduler.pendingCount
  };
  oilSolute.dispose({ discard: true });
  solute.dispose({ discard: true });
  // The phase simulation retains real oil and is deliberately left alive until process exit.
  return result;
}
Object.assign(globalThis, { runPhaseBenchmark });
