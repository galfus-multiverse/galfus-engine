import { describe, expect, test } from 'bun:test';
import {
  CompactionSimulation,
  createFlatGenerator,
  ImmiscibleSimulation,
  LiquidSimulation,
  MaterialRegistry,
  PlanetScheduler,
  VoxelWorld
} from '../src';
import type { CompactionChange, VoxelCoord } from '../src';

function setup(maxChangesPerStep = 4) {
  const materials = new MaterialRegistry([
    {
      id: 1,
      name: 'soil',
      density: 1,
      hardness: 1,
      porosity: 0.5,
      permeability: 1,
      compaction: { density: 2, hardness: 2, porosity: 0.5, permeability: 0.5 }
    }
  ]);
  const world = new VoxelWorld({
    materials,
    generator: createFlatGenerator({ materialId: 1, height: -100, compactionDepth: 1 }),
    chunkSize: 1,
    maxChunks: 8
  });
  const scheduler = new PlanetScheduler(world, { maxPending: 4 });
  const liquid = new LiquidSimulation(world, {
    stepSeconds: 0.1,
    gravity: { type: 'constant', vector: [0, -1, 0] }
  });
  const phases = new ImmiscibleSimulation(liquid, {
    primaryDensity: 1,
    secondaryDensity: 0.5,
    secondaryViscosity: 2,
    separationRate: 1
  });
  const compaction = new CompactionSimulation(world, { maxChangesPerStep });
  return { world, scheduler, liquid, phases, compaction };
}
function claim(scheduler: PlanetScheduler, regions: VoxelCoord[]) {
  scheduler.advanceTick();
  scheduler.enqueue(regions);
  const lease = scheduler.claim();
  if (!lease) throw new Error('Missing lease');
  return lease;
}

describe('conservative compaction', () => {
  test('preserves solid mass and changes bulk and pore capacity across chunks', () => {
    const { world, scheduler, liquid, compaction } = setup();
    const a: VoxelCoord = [-1, 0, 0],
      b: VoxelCoord = [0, 0, 0],
      regions = [a, b];
    regions.forEach((p) => scheduler.setMode(p, 'active'));
    world.addSolid(a, 1, 200);
    world.addSolid(b, 1, 160);
    liquid.addPoreLiquid(a, 0.05);
    const before = liquid.getPoreCell(a).capacity;
    expect(
      compaction.step(
        scheduler,
        claim(scheduler, regions),
        regions.map((position) => ({ position, compaction: 255 }))
      )
    ).toBe(true);
    expect(world.getCell(a)).toEqual({ materialId: 1, occupancy: 100, compaction: 255 });
    expect(world.getCell(b).occupancy).toBe(80);
    expect(liquid.getPoreCell(a).capacity).toBeLessThan(before);
    expect(liquid.getPoreCell(a).amount).toBe(0.05);
    expect(world.getCell(a).occupancy * world.materials.effective(1, 255).density).toBe(200);
    expect(
      compaction.step(
        scheduler,
        claim(scheduler, regions),
        regions.map((position) => ({ position, compaction: 0 }))
      )
    ).toBe(true);
    expect(world.getCell(a).occupancy).toBe(200);
  });
  test('blocked liquid and unrepresentable mass refuse the whole job and preserve all phases', () => {
    const { world, scheduler, liquid, phases, compaction } = setup();
    const a: VoxelCoord = [0, 0, 0],
      b: VoxelCoord = [1, 0, 0],
      regions = [a, b];
    regions.forEach((p) => scheduler.setMode(p, 'active'));
    world.addSolid(a, 1, 200);
    world.addSolid(b, 1, 200);
    liquid.addPoreLiquid(b, 0.1);
    phases.add(b, 0.1, 'pore');
    const job = claim(scheduler, regions),
      changes = regions.map((position) => ({ position, compaction: 255 }));
    expect(() => compaction.step(scheduler, job, changes)).toThrow('pore capacity');
    expect(world.getCell(a).compaction).toBe(0);
    expect(world.getCell(b).compaction).toBe(0);
    expect(liquid.getPoreCell(b).amount).toBe(0.2);
    expect(phases.getCell(b, 'pore').secondary).toBe(0.1);
    expect(scheduler.pendingCount).toBe(1);
    scheduler.cancel(job.jobId);
    const unrepresentable: CompactionChange[] = [{ position: a, compaction: 1 }];
    expect(() => compaction.step(scheduler, claim(scheduler, regions), unrepresentable)).toThrow(
      'represent'
    );
    expect(world.getCell(a).occupancy).toBe(200);
  });
  test('paused regions, stale work, queue bounds and scheduler stats are observable', () => {
    const { world, scheduler, compaction } = setup(1);
    const p: VoxelCoord = [0, 0, 0];
    world.addSolid(p, 1, 200);
    scheduler.setMode(p, 'paused');
    const job = scheduler.enqueue([p]);
    expect(scheduler.claim()).toBeUndefined();
    expect(scheduler.stats()).toMatchObject({ pausedRegions: 1, queuedJobs: 1, inFlightJobs: 0 });
    scheduler.setMode(p, 'active');
    const lease = scheduler.claim()!;
    expect(scheduler.stats()).toMatchObject({ activeRegions: 1, queuedJobs: 0, inFlightJobs: 1 });
    world.setCell(p, { materialId: 1, occupancy: 198, compaction: 0 });
    expect(compaction.step(scheduler, lease, [{ position: p, compaction: 255 }])).toBe(false);
    expect(world.getCell(p).occupancy).toBe(198);
    expect(scheduler.pendingCount).toBe(1);
    const current = scheduler.claim()!;
    expect(compaction.step(scheduler, current, [{ position: p, compaction: 255 }])).toBe(true);
    expect(world.getCell(p).occupancy).toBe(99);
    expect(scheduler.cancel(job)).toBe(false);
  });
  test('round trips do not accumulate mass drift', () => {
    const { world, scheduler, compaction } = setup();
    const p: VoxelCoord = [0, 0, 0];
    scheduler.setMode(p, 'active');
    world.addSolid(p, 1, 200);
    for (let i = 0; i < 10000; i++) {
      const target = i % 2 ? 0 : 255;
      if (!compaction.step(scheduler, claim(scheduler, [p]), [{ position: p, compaction: target }]))
        throw new Error('stale');
    }
    expect(world.getCell(p)).toEqual({ materialId: 1, occupancy: 200, compaction: 0 });
  });
});
