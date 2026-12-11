import { describe, expect, test } from 'bun:test';
import { createFlatGenerator, createSphereGenerator, MaterialRegistry, VoxelWorld } from '../src';
import type { MaterialDefinition, VoxelCoord, VoxelGenerator } from '../src';

const stone: MaterialDefinition = {
  id: 1,
  name: 'stone',
  density: 2,
  hardness: 3,
  porosity: 0.4,
  permeability: 0.8,
  compaction: { density: 1.5, hardness: 2, porosity: 0.25, permeability: 0.1 }
};
const sand: MaterialDefinition = { ...stone, id: 2, name: 'sand' };
const registry = () => new MaterialRegistry([stone, sand]);
const flat = () => createFlatGenerator({ materialId: 1, height: 0, compactionDepth: 4 });
const world = (size = 4, maxChunks = 32) =>
  new VoxelWorld({ materials: registry(), generator: flat(), chunkSize: size, maxChunks });

describe('materials and procedural generators', () => {
  test('validates and isolates definitions, then applies compaction', () => {
    const definitions = [{ ...stone, compaction: { ...stone.compaction } }];
    const materials = new MaterialRegistry(definitions);
    definitions[0]!.compaction.density = 5;
    expect(materials.effective(1, 0)).toEqual({
      density: 2,
      hardness: 3,
      porosity: 0.4,
      permeability: 0.8
    });
    const full = materials.effective(1, 255);
    expect(full.density).toBe(3);
    expect(full.hardness).toBe(6);
    expect(full.porosity).toBeCloseTo(0.1);
    expect(full.permeability).toBeCloseTo(0.08);
    expect(() => new MaterialRegistry([stone, stone])).toThrow();
    expect(() => new MaterialRegistry([{ ...stone, porosity: 2 }])).toThrow();
    expect(() => materials.get(0)).toThrow();
  });

  test('flat and radial depth are deterministic including planet center', () => {
    const plane = flat();
    expect(plane.sample([0, 0, 0], 1).occupancy).toBe(0);
    expect(plane.sample([0, -4, 0], 1).compaction).toBeGreaterThan(
      plane.sample([0, -1, 0], 1).compaction
    );
    const sphere = createSphereGenerator({
      materialId: 1,
      center: [0.5, 0.5, 0.5],
      radius: 4,
      compactionDepth: 4
    });
    expect(sphere.sample([0, 0, 0], 1)).toEqual({ materialId: 1, occupancy: 255, compaction: 255 });
    expect(sphere.sample([5, 0, 0], 1).occupancy).toBe(0);
    expect(sphere.sample([1, 0, 0], 1)).toEqual(sphere.sample([-1, 0, 0], 1));
    expect(() =>
      createSphereGenerator({ materialId: 1, center: [0, 0, 0], radius: 0, compactionDepth: 1 })
    ).toThrow();
  });
});

describe('in-memory world', () => {
  test('negative coordinates and shared boundaries map to distinct cells', () => {
    const w = world();
    const points: VoxelCoord[] = [
      [-5, 1, 0],
      [-4, 1, 0],
      [-1, 1, 0],
      [0, 1, 0],
      [3, 1, 0],
      [4, 1, 0]
    ];
    points.forEach((p, i) => w.addSolid(p, 1, i + 1));
    expect(points.map((p) => w.getCell(p).occupancy)).toEqual([1, 2, 3, 4, 5, 6]);
    expect(w.getChunk([-1, 0, 0]).occupancy[3 + 4]).toBe(3);
    expect(w.residentChunks).toBe(4);
    expect(w.residentBytes).toBe(4 * 4 ** 3 * 4);
  });

  test('editing invalidates loaded neighbors and snapshots cannot mutate the world', () => {
    const w = world(2);
    w.getChunk([0, 0, 0]);
    w.getChunk([1, 0, 0]);
    w.takeDirtyChunks();
    w.addSolid([1, 0, 0], 1, 10, 42);
    expect(w.takeDirtyChunks()).toEqual([
      [0, 0, 0],
      [1, 0, 0]
    ]);
    const snapshot = w.getChunk([0, 0, 0]);
    snapshot.occupancy[1] = 99;
    expect(w.getCell([1, 0, 0])).toEqual({ materialId: 1, occupancy: 10, compaction: 42 });
    expect(snapshot.edited).toBe(true);
    expect(snapshot.revision).toBe(1);
    w.removeSolid([1, 0, 0], 10);
    expect(w.getCell([1, 0, 0])).toEqual({ materialId: 0, occupancy: 0, compaction: 0 });
    expect(w.revision).toBe(2);
  });

  test('one-cell chunks invalidate both neighbors', () => {
    const w = world(1);
    w.getChunk([-1, 0, 0]);
    w.getChunk([0, 0, 0]);
    w.getChunk([1, 0, 0]);
    w.takeDirtyChunks();
    w.addSolid([0, 0, 0], 1, 1);
    expect(w.takeDirtyChunks()).toEqual([
      [0, 0, 0],
      [-1, 0, 0],
      [1, 0, 0]
    ]);
  });

  test('creation and corner edits invalidate resident diagonal halos', () => {
    const w = world(2);
    w.getChunk([0, 0, 0]);
    w.takeDirtyChunks();
    w.getChunk([1, 1, 1]);
    expect(w.takeDirtyChunks()).toEqual([
      [1, 1, 1],
      [0, 0, 0]
    ]);
    w.addSolid([1, 1, 1], 1, 1);
    expect(w.takeDirtyChunks()).toEqual([
      [0, 0, 0],
      [1, 1, 1]
    ]);
  });

  test('rejects overflow, mixed solids and memory exhaustion without losing edits', () => {
    const w = world(2, 1);
    w.addSolid([0, 0, 0], 1, 100);
    expect(() => w.addSolid([0, 0, 0], 2, 1)).toThrow();
    expect(() => w.addSolid([0, 0, 0], 1, 156)).toThrow();
    expect(() => w.removeSolid([0, 0, 0], 101)).toThrow();
    expect(() => w.getCell([2, 0, 0])).toThrow('chunk limit');
    expect(w.getCell([0, 0, 0]).occupancy).toBe(100);
    expect(w.revision).toBe(1);
    w.dispose();
    w.dispose();
    expect(() => w.getCell([0, 0, 0])).toThrow('disposed');
  });

  test('invalid generation is atomic and invalid positions are rejected', () => {
    const bad: VoxelGenerator = {
      version: 'bad',
      sample: () => ({ materialId: 9, occupancy: 1, compaction: 0 })
    };
    const w = new VoxelWorld({ materials: registry(), generator: bad, maxChunks: 1 });
    expect(() => w.getChunk([0, 0, 0])).toThrow('Unknown material');
    expect(w.residentChunks).toBe(0);
    expect(() => w.getCell([0.5, 0, 0])).toThrow();
    expect(() => w.getChunk([Number.MAX_SAFE_INTEGER, 0, 0])).toThrow();
  });

  test('deterministic generation is independent of chunk request order', () => {
    const a = world();
    const b = world();
    const coords: VoxelCoord[] = [
      [0, -1, 0],
      [-1, -1, 0],
      [0, 0, 0]
    ];
    const snapshots = coords.map((p) => a.getChunk(p));
    for (const p of [...coords].reverse()) b.getChunk(p);
    expect(coords.map((p) => b.getChunk(p))).toEqual(snapshots);
  });
});
