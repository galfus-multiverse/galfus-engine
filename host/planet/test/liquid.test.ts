import { describe, expect, test } from 'bun:test';
import {
  createFlatGenerator,
  LiquidSimulation,
  MaterialRegistry,
  PlanetScheduler,
  VoxelWorld
} from '../src';
import type { LiquidGravity, VoxelCoord } from '../src';

function setup(
  gravity: LiquidGravity = { type: 'constant', vector: [0, -1, 0] },
  maxCellsPerStep = 32,
  viscosity = 1
) {
  const materials = new MaterialRegistry([
    {
      id: 1,
      name: 'soil',
      density: 1,
      hardness: 1,
      porosity: 0.5,
      permeability: 0,
      compaction: { density: 1, hardness: 1, porosity: 1, permeability: 1 }
    }
  ]);
  const world = new VoxelWorld({
    materials,
    generator: createFlatGenerator({ materialId: 1, height: -100, compactionDepth: 4 }),
    chunkSize: 1,
    maxChunks: 8
  });
  const scheduler = new PlanetScheduler(world, { maxPending: 4 });
  const liquid = new LiquidSimulation(world, {
    stepSeconds: 0.05,
    mobility: 20,
    viscosity,
    gravity,
    maxCellsPerStep
  });
  return { world, scheduler, liquid };
}
function run(scheduler: PlanetScheduler, liquid: LiquidSimulation, regions: VoxelCoord[]) {
  scheduler.advanceTick();
  scheduler.enqueue(regions);
  const lease = scheduler.claim();
  if (!lease) throw new Error('Expected a ready step');
  return liquid.step(scheduler, lease);
}
function close(world: VoxelWorld, scheduler: PlanetScheduler, liquid: LiquidSimulation) {
  liquid.dispose({ discard: true });
  scheduler.dispose();
  world.dispose();
}

describe('single-phase liquid', () => {
  test('free-liquid viscosity resists downward and sideways transfers', () => {
    const source: VoxelCoord = [0, 0, 0];
    const transfer = (destination: VoxelCoord, viscosity: number) => {
      const { world, scheduler, liquid } = setup(undefined, 32, viscosity);
      try {
        const regions = [source, destination];
        for (const region of regions) scheduler.setMode(region, 'active');
        liquid.addLiquid(source, 0.5);
        expect(run(scheduler, liquid, regions)).toBe(true);
        expect(liquid.stats().totalLiquid).toBeCloseTo(0.5, 12);
        return liquid.getCell(destination).amount;
      } finally {
        close(world, scheduler, liquid);
      }
    };
    for (const destination of [
      [1, 0, 0],
      [0, -1, 0]
    ] as const) {
      const water = transfer(destination, 1);
      const viscous = transfer(destination, 20);
      expect(viscous).toBeGreaterThan(0);
      expect(water / viscous).toBeCloseTo(20, 10);
    }
  });

  test('a connected column drives lateral flow across chunk boundaries under local gravity', () => {
    const localGravity: readonly [LiquidGravity, VoxelCoord][] = [
      [{ type: 'constant', vector: [0, -1, 0] }, [0, 1, 0]],
      [{ type: 'constant', vector: [0, 1, 0] }, [0, -1, 0]],
      [{ type: 'constant', vector: [0, 0, -1] }, [0, 0, 1]],
      [{ type: 'radial', center: [0.5, -10, 0.5], strength: 1 }, [0, 1, 0]]
    ];
    for (const [gravity, upper] of localGravity) {
      const { world, scheduler, liquid } = setup(gravity);
      const source: VoxelCoord = [0, 0, 0],
        destination: VoxelCoord = [1, 0, 0];
      try {
        const regions = [source, destination, upper];
        for (const region of regions) {
          scheduler.setMode(region, 'active');
          liquid.addLiquid(region, 0.75);
        }
        expect(run(scheduler, liquid, [source, destination])).toBe(true);
        expect(liquid.getCell(destination).amount).toBeLessThanOrEqual(0.75);
        expect(run(scheduler, liquid, regions)).toBe(true);
        expect(liquid.getCell(destination).amount).toBeGreaterThan(0.8);
        expect(liquid.stats().totalLiquid).toBeCloseTo(2.25, 12);
      } finally {
        close(world, scheduler, liquid);
      }
    }
  });

  test('pressure from a falling column stops at an air gap', () => {
    const { world, scheduler, liquid } = setup();
    const left: VoxelCoord = [0, 0, 0],
      right: VoxelCoord = [1, 0, 0],
      gap: VoxelCoord = [0, 1, 0],
      upper: VoxelCoord = [0, 2, 0];
    try {
      const regions = [left, right, gap, upper];
      for (const region of regions) scheduler.setMode(region, 'active');
      for (const region of [left, right, upper]) liquid.addLiquid(region, 0.75);
      expect(run(scheduler, liquid, regions)).toBe(true);
      expect(liquid.getCell(gap).amount).toBeGreaterThan(0);
      expect(liquid.getCell(right).amount).toBe(0.75);
    } finally {
      close(world, scheduler, liquid);
    }
  });

  test('transfers across chunks, conserves mass for 10,000 steps and settles with zero flow', () => {
    const { world, scheduler, liquid } = setup();
    const top: VoxelCoord = [0, 1, 0],
      bottom: VoxelCoord = [0, 0, 0];
    scheduler.setMode(top, 'active');
    scheduler.setMode(bottom, 'active');
    liquid.addLiquid(top, 1);
    run(scheduler, liquid, [top, bottom]);
    expect(liquid.getCell(top).amount).toBeLessThan(1);
    expect(liquid.getCell(bottom).amount).toBeGreaterThan(0);
    expect(liquid.getCell(top).flow[1]).toBeLessThan(0);
    expect(liquid.getCell(bottom).flow[1]).toBeLessThan(0);
    for (let i = 1; i < 10000; i++) run(scheduler, liquid, [top, bottom]);
    const stats = liquid.stats(scheduler);
    expect(Math.abs(stats.totalLiquid - 1)).toBeLessThanOrEqual(1e-6 + 1e-5);
    expect(liquid.getCell(top).flow).toEqual([0, 0, 0]);
    expect(liquid.getCell(bottom).flow).toEqual([0, 0, 0]);
    expect(stats.activeCells).toBe(2);
    expect(stats.pendingJobs).toBe(0);
    expect(stats.lastTemporaryBytes).toBeGreaterThan(0);
    close(world, scheduler, liquid);
  });

  test('radial gravity points toward center on either side and stops at the center', () => {
    for (const sign of [-1, 1]) {
      const { world, scheduler, liquid } = setup({
        type: 'radial',
        center: [0.5, 0.5, 0.5],
        strength: 1
      });
      const outer: VoxelCoord = [sign * 2, 0, 0],
        inner: VoxelCoord = [sign, 0, 0];
      scheduler.setMode(outer, 'active');
      scheduler.setMode(inner, 'active');
      liquid.addLiquid(outer, 1);
      run(scheduler, liquid, [outer, inner]);
      expect(liquid.getCell(inner).amount).toBeGreaterThan(0);
      expect(Math.sign(liquid.getCell(outer).flow[0])).toBe(-sign);
      close(world, scheduler, liquid);
    }
  });

  test('paused or omitted neighbor is a closed boundary; resumed grouped work transfers', () => {
    const { world, scheduler, liquid } = setup();
    const top: VoxelCoord = [0, 1, 0],
      bottom: VoxelCoord = [0, 0, 0];
    scheduler.setMode(top, 'active');
    scheduler.setMode(bottom, 'paused');
    liquid.addLiquid(top, 1);
    scheduler.enqueue([top]);
    expect(liquid.step(scheduler, scheduler.claim()!)).toBe(true);
    expect(liquid.getCell(top).amount).toBe(1);
    expect(liquid.getCell(top).flow).toEqual([0, 0, 0]);
    scheduler.advanceTick();
    scheduler.enqueue([top, bottom]);
    expect(scheduler.claim()).toBeUndefined();
    expect(scheduler.pendingCount).toBe(1);
    expect(liquid.getCell(top).amount).toBe(1);
    scheduler.setMode(bottom, 'active');
    expect(liquid.step(scheduler, scheduler.claim()!)).toBe(true);
    expect(liquid.getCell(bottom).amount).toBeGreaterThan(0);
    close(world, scheduler, liquid);
  });

  test('solid boundaries, capacity, explicit sources/sinks and non-eviction preserve state', () => {
    const { world, scheduler, liquid } = setup();
    const top: VoxelCoord = [0, 1, 0],
      bottom: VoxelCoord = [0, 0, 0];
    scheduler.setMode(top, 'active');
    scheduler.setMode(bottom, 'active');
    world.addSolid(bottom, 1, 255);
    liquid.addLiquid(top, 0.75);
    expect(() => liquid.addLiquid(top, 0.26)).toThrow('capacity');
    expect(() => world.addSolid(top, 1, 64)).toThrow('capacity');
    world.addSolid(top, 1, 63);
    run(scheduler, liquid, [top, bottom]);
    expect(liquid.getCell(top).amount).toBe(0.75);
    expect(liquid.getCell(bottom).amount).toBe(0);
    expect(world.releaseChunk(top)).toBe(false);
    expect(liquid.releaseEmptyChunk(top)).toBe(false);
    expect(() => liquid.dispose()).toThrow('Liquid remains');
    expect(() => liquid.removeLiquid(top, 0.76)).toThrow('Insufficient');
    liquid.removeLiquid(top, 0.75);
    expect(liquid.stats().sourceTotal).toBe(0.75);
    expect(liquid.stats().sinkTotal).toBe(0.75);
    expect(liquid.releaseEmptyChunk(top)).toBe(true);
    liquid.dispose();
    scheduler.dispose();
    world.dispose();
  });

  test('stale leases and excessive workloads do not commit or drop queued work', () => {
    const { world, scheduler, liquid } = setup({ type: 'constant', vector: [0, -1, 0] }, 1);
    const top: VoxelCoord = [0, 1, 0],
      bottom: VoxelCoord = [0, 0, 0];
    scheduler.setMode(top, 'active');
    scheduler.setMode(bottom, 'active');
    liquid.addLiquid(top, 1);
    scheduler.enqueue([top, bottom]);
    const stale = scheduler.claim()!;
    world.addSolid([3, 0, 0], 1, 1);
    expect(liquid.step(scheduler, stale)).toBe(false);
    expect(scheduler.pendingCount).toBe(1);
    const current = scheduler.claim()!;
    expect(() => liquid.step(scheduler, current)).toThrow('cell limit');
    expect(scheduler.pendingCount).toBe(1);
    expect(liquid.getCell(top).amount).toBe(1);
    expect(liquid.getCell(bottom).amount).toBe(0);
    close(world, scheduler, liquid);
  });

  test('mixed occupancy in a multi-chunk volume conserves sources and sinks', () => {
    const { world, scheduler, liquid } = setup({ type: 'constant', vector: [0.3, -1, 0.2] });
    const regions: VoxelCoord[] = [];
    for (let z = 0; z < 2; z++)
      for (let y = 0; y < 2; y++)
        for (let x = 0; x < 2; x++) {
          const coord: VoxelCoord = [x, y, z];
          regions.push(coord);
          scheduler.setMode(coord, 'active');
          if ((x + y + z) % 2 === 0) world.addSolid(coord, 1, 40);
          liquid.addLiquid(coord, 0.1 + (x + 2 * y + 4 * z) * 0.075);
        }
    liquid.removeLiquid([0, 0, 0], 0.05);
    const initial = liquid.stats().totalLiquid;
    for (let i = 0; i < 1000; i++) run(scheduler, liquid, regions);
    const stats = liquid.stats();
    expect(Math.abs(stats.totalLiquid - initial)).toBeLessThanOrEqual(1e-6 + initial * 1e-5);
    expect(Math.abs(stats.totalLiquid - (stats.sourceTotal - stats.sinkTotal))).toBeLessThanOrEqual(
      1e-6 + initial * 1e-5
    );
    for (const coord of regions) {
      const cell = liquid.getCell(coord);
      expect(cell.amount).toBeGreaterThanOrEqual(0);
      expect(cell.amount).toBeLessThanOrEqual(1 - world.getCell(coord).occupancy / 255);
      expect(Math.hypot(...cell.flow)).toBeLessThanOrEqual(1.000001);
    }
    close(world, scheduler, liquid);
  });

  test('non-finite calculation fails atomically and leaves the lease queued for retry', () => {
    const { world, scheduler, liquid: initial } = setup();
    initial.dispose();
    const liquid = new LiquidSimulation(world, {
      stepSeconds: 0.05,
      gravity: { type: 'constant', vector: [0, -2, 0] },
      gravityScale: Number.MAX_VALUE
    });
    const top: VoxelCoord = [0, 1, 0],
      bottom: VoxelCoord = [0, 0, 0];
    scheduler.setMode(top, 'active');
    scheduler.setMode(bottom, 'active');
    liquid.addLiquid(top, 0.75);
    scheduler.enqueue([top, bottom]);
    expect(() => liquid.step(scheduler, scheduler.claim()!)).toThrow('Non-finite');
    expect(scheduler.pendingCount).toBe(1);
    expect(liquid.getCell(top).amount).toBe(0.75);
    expect(liquid.getCell(bottom).amount).toBe(0);
    close(world, scheduler, liquid);
  });

  test('tiny time steps cannot produce non-finite flow vectors', () => {
    const { world, scheduler, liquid: initial } = setup();
    initial.dispose();
    const liquid = new LiquidSimulation(world, {
      stepSeconds: 1e-320,
      mobility: 20,
      gravity: { type: 'constant', vector: [0, -1, 0] },
      flowEpsilon: 0
    });
    const top: VoxelCoord = [0, 1, 0],
      bottom: VoxelCoord = [0, 0, 0];
    scheduler.setMode(top, 'active');
    scheduler.setMode(bottom, 'active');
    liquid.addLiquid(top, 1);
    run(scheduler, liquid, [top, bottom]);
    for (const coord of [top, bottom]) {
      const flow = liquid.getCell(coord).flow;
      expect(flow.every(Number.isFinite)).toBe(true);
      expect(Math.hypot(...flow)).toBeLessThanOrEqual(1.000001);
    }
    close(world, scheduler, liquid);
  });
});
