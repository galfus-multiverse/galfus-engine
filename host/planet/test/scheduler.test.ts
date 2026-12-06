import { describe, expect, test } from 'bun:test';
import { createFlatGenerator, MaterialRegistry, PlanetScheduler, VoxelWorld } from '../src';
import type { VoxelCoord } from '../src';

function setup(maxChunks = 8, maxPending = 8) {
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
    generator: createFlatGenerator({ materialId: 1, height: 0, compactionDepth: 4 }),
    chunkSize: 2,
    maxChunks
  });
  const scheduler = new PlanetScheduler(world, { maxPending, reducedInterval: 2 });
  return { world, scheduler };
}
const a: VoxelCoord = [0, 0, 0],
  b: VoxelCoord = [1, 0, 0],
  c: VoxelCoord = [2, 0, 0];

describe('in-memory residency', () => {
  test('pins and edited chunks prevent release; unedited chunks regenerate identically', () => {
    const { world, scheduler } = setup(2);
    const original = world.getChunk(a);
    scheduler.setMode(a, 'active');
    expect(world.releaseChunk(a)).toBe(false);
    scheduler.unregister(a);
    expect(world.releaseChunk(a)).toBe(true);
    expect(world.residentChunks).toBe(0);
    expect(world.getChunk(a)).toEqual(original);
    world.addSolid([0, 0, 0], 1, 10);
    expect(world.releaseChunk(a)).toBe(false);
    world.getChunk(b);
    expect(() => world.getChunk(c)).toThrow('chunk limit');
    expect(world.getCell([0, 0, 0]).occupancy).toBe(10);
    expect(world.releaseChunk(b)).toBe(true);
    world.getChunk(c);
    expect(world.getCell([0, 0, 0]).occupancy).toBe(10);
    scheduler.dispose();
    world.dispose();
  });
  test('release invalidates loaded neighbors and explicit retains are idempotent', () => {
    const { world, scheduler } = setup();
    world.getChunk(a);
    world.getChunk(b);
    world.takeDirtyChunks();
    const release = world.retainChunk(b);
    expect(world.releaseChunk(b)).toBe(false);
    release();
    release();
    expect(world.releaseChunk(b)).toBe(true);
    expect(world.takeDirtyChunks()).toEqual([a]);
    scheduler.dispose();
    world.dispose();
  });
});

describe('region scheduling', () => {
  test('paused boundary blocks the entire group while independent regions progress', () => {
    const { world, scheduler } = setup();
    scheduler.setMode(a, 'active');
    scheduler.setMode(b, 'paused');
    scheduler.setMode(c, 'active');
    const first = scheduler.enqueue([a, b]);
    const second = scheduler.enqueue([a]);
    const independent = scheduler.enqueue([c]);
    const lease = scheduler.claim()!;
    expect(lease.jobId).toBe(independent);
    expect(lease.regions).toEqual([c]);
    expect(scheduler.complete(lease)).toBe(true);
    expect(scheduler.claim()).toBeUndefined();
    expect(scheduler.pendingCount).toBe(2);
    scheduler.setMode(b, 'active');
    const group = scheduler.claim()!;
    expect(group.jobId).toBe(first);
    expect(group.regions).toEqual([a, b]);
    expect(scheduler.complete(group)).toBe(true);
    expect(scheduler.claim()).toBeUndefined();
    scheduler.advanceTick();
    expect(scheduler.claim()!.jobId).toBe(second);
    scheduler.dispose();
    world.dispose();
  });
  test('reduced mode runs at most once per eligible tick; paused time is not enqueued', () => {
    const { world, scheduler } = setup();
    scheduler.setMode(a, 'reduced');
    scheduler.advanceTick();
    scheduler.enqueue([a]);
    scheduler.enqueue([a]);
    expect(scheduler.claim()).toBeUndefined();
    scheduler.advanceTick();
    expect(scheduler.complete(scheduler.claim()!)).toBe(true);
    expect(scheduler.claim()).toBeUndefined();
    scheduler.advanceTick();
    expect(scheduler.claim()).toBeUndefined();
    scheduler.advanceTick();
    expect(scheduler.complete(scheduler.claim()!)).toBe(true);
    scheduler.setMode(a, 'paused');
    scheduler.advanceTick();
    scheduler.advanceTick();
    expect(scheduler.pendingCount).toBe(0);
    scheduler.dispose();
    world.dispose();
  });
  test('backpressure, retries, stale revisions and pin ownership preserve work', () => {
    const { world, scheduler } = setup(2, 1);
    scheduler.setMode(a, 'active');
    const id = scheduler.enqueue([a]);
    expect(() => scheduler.enqueue([a])).toThrow('pending limit');
    const lease = scheduler.claim()!;
    expect(() => scheduler.advanceTick()).toThrow('in flight');
    expect(() => scheduler.unregister(a)).toThrow('pending');
    expect(() => scheduler.setMode(a, 'paused')).toThrow('in-flight');
    world.addSolid([0, 0, 0], 1, 3);
    expect(scheduler.isCurrent(lease)).toBe(false);
    expect(scheduler.complete(lease)).toBe(false);
    expect(scheduler.pendingCount).toBe(1);
    expect(() => scheduler.complete(lease)).toThrow('expired');
    const retry = scheduler.claim()!;
    expect(retry.jobId).toBe(id);
    expect(retry.leaseId).not.toBe(lease.leaseId);
    scheduler.retry(retry);
    const next = scheduler.claim()!;
    expect(scheduler.complete(next)).toBe(true);
    expect(scheduler.pendingCount).toBe(0);
    expect(scheduler.unregister(a)).toBe(true);
    expect(world.releaseChunk(a)).toBe(false);
    scheduler.dispose();
    world.dispose();
  });
  test('validates queue contents and supports explicit cancellation and disposal', () => {
    const { world, scheduler } = setup(2, 2);
    scheduler.setMode(a, 'active');
    expect(() => scheduler.enqueue([])).toThrow();
    expect(() => scheduler.enqueue([a, a])).toThrow();
    expect(() => scheduler.enqueue([b])).toThrow();
    const id = scheduler.enqueue([a]);
    expect(scheduler.cancel(id)).toBe(true);
    expect(scheduler.cancel(id)).toBe(false);
    expect(scheduler.unregister(a)).toBe(true);
    expect(world.releaseChunk(a)).toBe(true);
    scheduler.dispose();
    scheduler.dispose();
    expect(() => scheduler.claim()).toThrow('disposed');
    world.dispose();
  });
});
