import {
  createFlatGenerator,
  ImmiscibleSimulation,
  LiquidSimulation,
  MaterialRegistry,
  PlanetScheduler,
  SedimentSimulation,
  SoluteSimulation,
  VoxelWorld
} from '../../host/planet/src';
import type { VoxelCoord } from '../../host/planet/src';

export function runPhase9Benchmark(
  warmup = 1,
  samples = 5,
  activeReactions = false,
  maxCachedFaces = 65536,
  minTransfer = 0
) {
  if (
    !Number.isInteger(warmup) ||
    warmup < 0 ||
    !Number.isInteger(samples) ||
    samples < 1 ||
    samples > 1000
  )
    throw new Error('Invalid benchmark sample count');
  const materials = new MaterialRegistry([
    {
      id: 1,
      name: 'soil',
      density: 1,
      hardness: 1,
      porosity: 0.5,
      permeability: 1,
      compaction: { density: 1, hardness: 1, porosity: 1, permeability: 1 },
      erosion: activeReactions ? { threshold: 0, rate: 2550, settlingRate: 255 } : undefined
    },
    ...(activeReactions
      ? [
          {
            id: 2,
            name: 'erodible',
            density: 1,
            hardness: 1,
            porosity: 0,
            permeability: 0,
            compaction: { density: 1, hardness: 1, porosity: 1, permeability: 1 },
            erosion: { threshold: 0, rate: 2550, settlingRate: 255 }
          },
          {
            id: 3,
            name: 'salt',
            density: 1,
            hardness: 1,
            porosity: 0,
            permeability: 0,
            compaction: { density: 1, hardness: 1, porosity: 1, permeability: 1 }
          }
        ]
      : [])
  ]);
  const world = new VoxelWorld({
    materials,
    generator: createFlatGenerator({ materialId: 1, height: 8, compactionDepth: 4 }),
    chunkSize: 16,
    maxChunks: 256
  });
  const scheduler = new PlanetScheduler(world, { maxPending: 2, maxRegions: 256 });
  const liquid = new LiquidSimulation(world, {
    stepSeconds: 0.05,
    maxCachedFaces,
    minTransfer,
    gravity: { type: 'constant', vector: [0, -1, 0] }
  });
  const phases = new ImmiscibleSimulation(liquid, {
    primaryDensity: 1,
    secondaryDensity: 0.8,
    secondaryViscosity: 2,
    separationRate: 1,
    minPorePermeability: 0.5
  });
  const sediment = new SedimentSimulation(liquid);
  const solute = new SoluteSimulation(liquid, {
    rules: [
      {
        materialId: 1,
        solubility: 1,
        dissolveRate: activeReactions ? 2550 : 0,
        precipitateRate: activeReactions ? 255 : 0
      },
      ...(activeReactions
        ? [{ materialId: 3, solubility: 1, dissolveRate: 2550, precipitateRate: 0 }]
        : [])
    ]
  });
  const regions: VoxelCoord[] = [];
  for (let z = 0; z < 16; z++)
    for (let x = 0; x < 16; x++) {
      const p: VoxelCoord = [x, 0, z];
      world.getChunk(p);
      if (z < 4 && x < 8) {
        regions.push(p);
        scheduler.setMode(p, 'active');
      }
    }
  for (const [x, , z] of regions)
    for (let dz = 0; dz < 16; dz += 4)
      for (let dx = 0; dx < 16; dx += 4) {
        const p: VoxelCoord = [x * 16 + dx, 8, z * 16 + dz];
        liquid.addLiquid(p, 0.25);
        phases.add(p, 0.25);
        sediment.add(p, 1, 0.02);
        solute.add(p, 1, 0.03);
        if (activeReactions) {
          world.addSolid([p[0] + 1, p[1], p[2]], 2, 255);
          world.addSolid([p[0] + 2, p[1], p[2]], 3, 255);
          liquid.addLiquid([p[0] + 3, p[1], p[2]], 0.2);
        }
      }
  const initial = liquid.stats().totalLiquid,
    initialOil = phases.totals().free;
  const initialSolute = solute.totals().get(1) ?? 0,
    initialSediment = sediment.totals().get(1) ?? 0;
  const solidMass = (id: number) =>
    regions.reduce((sum, coord) => {
      const chunk = world.getChunk(coord);
      return (
        sum +
        chunk.occupancy.reduce(
          (total, value, i) => total + (chunk.materials[i] === id ? value / 255 : 0),
          0
        )
      );
    }, 0);
  const ids = activeReactions ? [1, 2, 3] : [1];
  const totalMaterial = (id: number) =>
    solidMass(id) + (solute.totals().get(id) ?? 0) + (sediment.totals().get(id) ?? 0);
  const initialMaterial = new Map(ids.map((id) => [id, totalMaterial(id)]));
  const times: number[] = [],
    bulkTimes: number[] = [],
    phaseTimes: number[] = [],
    sedimentTimes: number[] = [],
    soluteTimes: number[] = [];
  for (let i = 0; i < warmup + samples; i++) {
    const start = performance.now();
    const simulations = activeReactions ? [liquid, sediment, solute, phases] : [liquid, phases];
    for (const [index, simulation] of simulations.entries()) {
      scheduler.advanceTick();
      scheduler.enqueue(regions);
      const lease = scheduler.claim();
      const stageStart = performance.now();
      if (!lease || !simulation.step(scheduler, lease)) throw new Error('Phase 9 job failed');
      if (i >= warmup) {
        const timings = activeReactions
          ? [bulkTimes, sedimentTimes, soluteTimes, phaseTimes]
          : [bulkTimes, phaseTimes];
        timings[index]!.push(performance.now() - stageStart);
      }
    }
    if (i >= warmup) times.push(performance.now() - start);
  }
  times.sort((a, b) => a - b);
  bulkTimes.sort((a, b) => a - b);
  phaseTimes.sort((a, b) => a - b);
  const reactionStages: number[] = [];
  for (const simulation of activeReactions ? [] : [sediment, solute]) {
    scheduler.advanceTick();
    scheduler.enqueue(regions);
    const lease = scheduler.claim();
    const start = performance.now();
    if (!lease || !simulation.step(scheduler, lease)) throw new Error('Reaction job failed');
    reactionStages.push(performance.now() - start);
  }
  const oil = phases.totals(),
    liquidStats = liquid.stats(scheduler);
  const soluteChange = Math.abs(initialSolute - (solute.totals().get(1) ?? 0));
  const sedimentChange = Math.abs(initialSediment - (sediment.totals().get(1) ?? 0));
  const drift = {
    liquid: Math.abs(initial - liquidStats.totalLiquid),
    secondary: Math.abs(initialOil - oil.free - oil.pore),
    ...(!activeReactions ? { solute: soluteChange, sediment: sedimentChange } : {}),
    totalMaterial: Math.max(
      ...ids.map((id) => Math.abs(initialMaterial.get(id)! - totalMaterial(id)))
    )
  };
  if (
    drift.liquid > 1e-5 ||
    drift.secondary > 1e-5 ||
    drift.totalMaterial > 1e-5 ||
    (!activeReactions && (soluteChange > 1e-5 || sedimentChange > 1e-5))
  )
    throw new Error('Phase 9 mass balance failed');
  sedimentTimes.sort((a, b) => a - b);
  soluteTimes.sort((a, b) => a - b);
  return {
    residentCells: world.residentChunks * 4096,
    activeCells: liquidStats.activeCells,
    wetFreeCells: liquidStats.wetFreeCells,
    wetPoreCells: liquidStats.wetPoreCells,
    cycles: times.length,
    activeReactions,
    maxCachedFaces,
    minTransfer,
    reactionChanges: activeReactions
      ? { solute: soluteChange, sediment: sedimentChange }
      : undefined,
    suspendedErodibleMass: sediment.totals().get(2) ?? 0,
    dissolvedSaltMass: solute.totals().get(3) ?? 0,
    p50CycleMs: times[Math.floor(times.length / 2)],
    p95CycleMs: times[Math.ceil(times.length * 0.95) - 1],
    bulkP50Ms: bulkTimes[Math.floor(bulkTimes.length / 2)],
    bulkP95Ms: bulkTimes[Math.ceil(bulkTimes.length * 0.95) - 1],
    separationP50Ms: phaseTimes[Math.floor(phaseTimes.length / 2)],
    separationP95Ms: phaseTimes[Math.ceil(phaseTimes.length * 0.95) - 1],
    sedimentInactiveMs: reactionStages[0],
    soluteInactiveMs: reactionStages[1],
    sedimentActiveP95Ms: sedimentTimes[Math.ceil(sedimentTimes.length * 0.95) - 1],
    soluteActiveP95Ms: soluteTimes[Math.ceil(soluteTimes.length * 0.95) - 1],
    solidArrayBytes: world.residentBytes,
    liquidArrayBytes: liquidStats.residentBytes,
    phaseArrayBytes: phases.stats().residentBytes,
    sedimentBytes: sediment.stats().residentBytes,
    soluteBytes: solute.stats().residentBytes,
    estimatedLiquidWorkArrayBytes: liquidStats.lastTemporaryBytes,
    backlog: scheduler.stats(),
    drift
  };
}
Object.assign(globalThis, { runPhase9Benchmark });
