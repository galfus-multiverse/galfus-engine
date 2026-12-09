import {
  createFlatGenerator,
  LiquidSimulation,
  MaterialRegistry,
  PlanetScheduler,
  type VoxelCoord,
  VoxelWorld
} from '../../host/planet/src';

/** Compare identical sparse and forced-dense liquid steps on an initially sparse porous workload. */
function createFixture() {
  const materials = new MaterialRegistry([
    {
      id: 1,
      name: 'soil',
      density: 1,
      hardness: 1,
      porosity: 0.4,
      permeability: 0.5,
      compaction: { density: 1, hardness: 1, porosity: 1, permeability: 1 }
    }
  ]);
  const world = new VoxelWorld({
    materials,
    generator: createFlatGenerator({ materialId: 1, height: 8, compactionDepth: 8 }),
    chunkSize: 16,
    maxChunks: 32
  });
  const scheduler = new PlanetScheduler(world, { maxPending: 1, maxRegions: 32 });
  const liquid = new LiquidSimulation(world, {
    stepSeconds: 0.05,
    gravity: { type: 'constant', vector: [0, -1, 0] }
  });
  const regions: VoxelCoord[] = [];
  for (let z = 0; z < 4; z++)
    for (let x = 0; x < 8; x++) {
      const coord: VoxelCoord = [x, 0, z];
      regions.push(coord);
      scheduler.setMode(coord, 'active');
    }
  liquid.addLiquid([8, 8, 8], 0.7);
  // Create empty liquid buffers so the benchmark can force the dense fallback below.
  for (const x of [1, 2]) {
    const p: VoxelCoord = [x * 16 + 8, 8, 8];
    liquid.addLiquid(p, 0.1);
    liquid.removeLiquid(p, 0.1);
  }
  return { world, scheduler, liquid, regions };
}

const sparse = createFixture(),
  dense = createFixture();
const timings = { sparse: [] as number[], dense: [] as number[] };
try {
  for (let tick = 0; tick < 15; tick++)
    for (const [label, fixture] of [
      ['sparse', sparse],
      ['dense', dense]
    ] as const) {
      if (label === 'dense') {
        // Test-only access: mark dry indices active to select the full-scan fallback.
        // This does not add matter; the face mask still checks actual inventory.
        const chunks = (
          fixture.liquid as unknown as { chunks: Map<string, { active: Set<number> }> }
        ).chunks;
        for (const key of ['0,0,0', '1,0,0', '2,0,0'])
          for (let i = 0; i < 3000; i++) chunks.get(key)!.active.add(i);
      }
      fixture.scheduler.advanceTick();
      fixture.scheduler.enqueue(fixture.regions);
      const lease = fixture.scheduler.claim();
      if (!lease) throw new Error('Missing lease');
      const start = performance.now();
      if (!fixture.liquid.step(fixture.scheduler, lease)) throw new Error('Step failed');
      if (tick >= 3) timings[label].push(performance.now() - start);
    }
  let maxDifference = 0;
  for (const coord of sparse.regions) {
    const a = sparse.liquid.snapshotAmounts(coord),
      b = dense.liquid.snapshotAmounts(coord);
    for (let i = 0; i < 4096; i++)
      maxDifference = Math.max(
        maxDifference,
        Math.abs((a.free?.[i] ?? 0) - (b.free?.[i] ?? 0)),
        Math.abs((a.pore?.[i] ?? 0) - (b.pore?.[i] ?? 0))
      );
  }
  const sparseStats = sparse.liquid.stats(),
    denseStats = dense.liquid.stats();
  if (
    maxDifference > 1e-12 ||
    sparseStats.candidateCells >= sparseStats.activeCells ||
    denseStats.candidateCells !== denseStats.activeCells
  )
    throw new Error('Sparse and dense workloads did not behave as expected');
  const percentile = (values: number[], p: number) =>
    [...values].sort((a, b) => a - b)[Math.ceil(values.length * p) - 1];
  console.log(
    JSON.stringify(
      {
        runtime: `Bun ${Bun.version}`,
        cells: sparseStats.activeCells,
        samples: timings.sparse.length,
        sparse: {
          candidates: sparseStats.candidateCells,
          p50Ms: percentile(timings.sparse, 0.5),
          p95Ms: percentile(timings.sparse, 0.95)
        },
        forcedDense: {
          candidates: denseStats.candidateCells,
          p50Ms: percentile(timings.dense, 0.5),
          p95Ms: percentile(timings.dense, 0.95)
        },
        wetFree: sparseStats.wetFreeCells,
        wetPore: sparseStats.wetPoreCells,
        maxDifference
      },
      null,
      2
    )
  );
} finally {
  for (const fixture of [sparse, dense]) {
    fixture.liquid.dispose({ discard: true });
    fixture.scheduler.dispose();
    fixture.world.dispose();
  }
}
