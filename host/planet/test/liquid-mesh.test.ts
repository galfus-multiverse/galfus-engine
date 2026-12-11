import { describe, expect, test } from 'bun:test';
import {
  buildLiquidMesh,
  createFlatGenerator,
  LiquidSimulation,
  MaterialRegistry,
  PlanetScheduler,
  VoxelWorld
} from '../src';
import type { VoxelCoord } from '../src';

function setup() {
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
    generator: createFlatGenerator({ materialId: 1, height: -100, compactionDepth: 4 }),
    chunkSize: 2,
    maxChunks: 8
  });
  const scheduler = new PlanetScheduler(world, { maxPending: 4 });
  const liquid = new LiquidSimulation(world, {
    stepSeconds: 0.1,
    mobility: 10,
    gravity: { type: 'constant', vector: [1, 0, 0] }
  });
  return { world, scheduler, liquid };
}
describe('liquid surface', () => {
  test('subcell reconstruction approximates the interpolated field more closely', () => {
    const { world, scheduler, liquid } = setup();
    const source = {
      world,
      maxFlow: 1,
      getCell: ([x, y, z]: VoxelCoord) => ({
        amount: Math.max(0, 1 - Math.hypot(x - 0.8, y - 0.6, z - 0.7) / 2.2),
        flow: [0, 0, 0] as VoxelCoord
      })
    };
    const threshold = 0.45;
    const error = (mesh: ReturnType<typeof buildLiquidMesh>) => {
      let sum = 0;
      for (let i = 0; i < mesh.indices.length; i += 3) {
        const p = [0, 0, 0];
        for (let v = 0; v < 3; v++)
          for (let axis = 0; axis < 3; axis++)
            p[axis]! += mesh.positions[mesh.indices[i + v]! * 3 + axis]! / 3;
        const grid = p.map((n) => n - 0.5),
          base = grid.map(Math.floor),
          frac = grid.map((n, j) => n - base[j]!);
        let value = 0;
        for (let z = 0; z < 2; z++)
          for (let y = 0; y < 2; y++)
            for (let x = 0; x < 2; x++) {
              const weight =
                (x ? frac[0]! : 1 - frac[0]!) *
                (y ? frac[1]! : 1 - frac[1]!) *
                (z ? frac[2]! : 1 - frac[2]!);
              value += weight * source.getCell([base[0]! + x, base[1]! + y, base[2]! + z]).amount;
            }
        sum += Math.abs(value - threshold);
      }
      return sum / (mesh.indices.length / 3);
    };
    const refined = buildLiquidMesh(source, [0, 0, 0], { surfaceThreshold: threshold });
    expect(refined.indices.length).toBeGreaterThan(0);
    expect(error(refined)).toBeLessThan(0.02);
    liquid.dispose();
    scheduler.dispose();
    world.dispose();
  });
  test('edge collapse keeps identical contact and edge segments across chunks', () => {
    const { world, scheduler, liquid } = setup();
    try {
      for (let x = 0; x < 4; x++)
        world.setCell([x, -1, 1], { materialId: 1, occupancy: 255, compaction: 255 });
      const source = {
        world,
        maxFlow: 1,
        gravity: { type: 'constant', vector: [0, -1, 0] } as const,
        getCell: ([x, y, z]: VoxelCoord) => ({
          amount: y < 0 ? 0 : Math.max(0, 0.85 - Math.hypot(x - 1.5, y, z - 1) / 1.8),
          flow: [0, 0, 0] as VoxelCoord
        })
      };
      const raw = buildLiquidMesh(source, [0, 0, 0], { simplifyTolerance: 0 });
      const rawRight = buildLiquidMesh(source, [1, 0, 0], { simplifyTolerance: 0 });
      const left = buildLiquidMesh(source, [0, 0, 0]);
      const right = buildLiquidMesh(source, [1, 0, 0]);

      function seam(mesh: typeof raw, plane: number) {
        const edges = new Set<string>();
        const { positions, indices } = mesh;
        for (let i = 0; i < indices.length; i += 3) {
          for (let j = 0; j < 3; j++) {
            const a = indices[i + j]! * 3,
              b = indices[i + ((j + 1) % 3)]! * 3;
            if (positions[a] !== plane || positions[b] !== plane) continue;
            const point = (p: number) =>
              `${positions[p + 1]!.toFixed(5)},${positions[p + 2]!.toFixed(5)}`;
            edges.add([point(a), point(b)].sort().join(':'));
          }
        }
        return [...edges].sort();
      }

      const edge = seam(raw, 2.5);
      expect(edge.length).toBeGreaterThan(0);
      expect(seam(rawRight, 0.5)).toEqual(edge);
      expect(seam(left, 2.5)).toEqual(edge);
      expect(seam(right, 0.5)).toEqual(edge);
      expect(left.indices.length).toBeLessThan(raw.indices.length);
      for (let i = 0; i < left.indices.length; i += 3) {
        const normal = (j: number) =>
          left.normals.subarray(left.indices[i + j]! * 3, left.indices[i + j]! * 3 + 3);
        expect(normal(0)).toEqual(normal(1));
        expect(normal(0)).toEqual(normal(2));
      }
    } finally {
      liquid.dispose();
      scheduler.dispose();
      world.dispose();
    }
  });
  test('optional smoothing joins nearby liquid without changing inventory or crossing solid rock', () => {
    const materials = new MaterialRegistry([
      {
        id: 1,
        name: 'rock',
        density: 1,
        hardness: 1,
        porosity: 0,
        permeability: 0,
        compaction: { density: 1, hardness: 1, porosity: 1, permeability: 1 }
      }
    ]);
    const world = new VoxelWorld({
      materials,
      generator: createFlatGenerator({ materialId: 1, height: -100, compactionDepth: 4 }),
      chunkSize: 8,
      maxChunks: 8
    });
    const liquid = new LiquidSimulation(world, {
      stepSeconds: 0.1,
      gravity: { type: 'constant', vector: [0, -1, 0] }
    });
    liquid.addLiquid([2, 3, 3], 0.5);
    liquid.addLiquid([4, 3, 3], 0.5);
    const components = (mesh: ReturnType<typeof buildLiquidMesh>) => {
      const parents = new Map<string, string>();
      const root = (key: string): string => {
        let current = key;
        while (parents.get(current)! !== current) current = parents.get(current)!;
        return current;
      };
      for (let i = 0; i < mesh.indices.length; i += 3) {
        const keys = [...mesh.indices.slice(i, i + 3)].map((vertex) =>
          [...mesh.positions.slice(vertex * 3, vertex * 3 + 3)].map((v) => v.toFixed(5)).join(',')
        );
        for (const key of keys) if (!parents.has(key)) parents.set(key, key);
        for (const key of keys.slice(1)) parents.set(root(key), root(keys[0]!));
      }
      return new Set([...parents.keys()].map(root)).size;
    };
    const options = { surfaceThreshold: 0.08, smoothing: 1 };
    expect(
      components(buildLiquidMesh(liquid, [0, 0, 0], { surfaceThreshold: 0.08, connectivity: 0 }))
    ).toBe(2);
    expect(components(buildLiquidMesh(liquid, [0, 0, 0], options))).toBe(1);
    expect(liquid.stats().totalLiquid).toBe(1);
    world.addSolid([3, 3, 3], 1, 255);
    expect(components(buildLiquidMesh(liquid, [0, 0, 0], options))).toBe(2);
    expect(liquid.stats().totalLiquid).toBe(1);
    expect(() => buildLiquidMesh(liquid, [0, 0, 0], { smoothing: 1.1 })).toThrow();
    liquid.dispose({ discard: true });
    world.dispose();
  });
  test('empty, threshold and still-water UV channels', () => {
    const { world, scheduler, liquid } = setup();
    expect(buildLiquidMesh(liquid, [0, 0, 0]).indices.length).toBe(0);
    liquid.addLiquid([0, 0, 0], 0.5);
    const mesh = buildLiquidMesh(liquid, [0, 0, 0]);
    expect(mesh.indices.length).toBeGreaterThan(0);
    expect(mesh.uvs.every((v) => v === 0)).toBe(true);
    expect(mesh.uv1.every((v) => v === 0)).toBe(true);
    expect(mesh.colors.every((v) => v === 1)).toBe(true);
    expect(buildLiquidMesh(liquid, [0, 0, 0], { surfaceThreshold: 0.8 }).indices.length).toBe(0);
    expect(() => buildLiquidMesh(liquid, [0, 0, 0], { surfaceThreshold: 0 })).toThrow();
    liquid.dispose({ discard: true });
    scheduler.dispose();
    world.dispose();
  });
  test('curved surfaces project flow tangentially and agree across chunk boundaries', () => {
    const { world, scheduler, liquid } = setup();
    const a: VoxelCoord = [0, 0, 0],
      b: VoxelCoord = [1, 0, 0];
    scheduler.setMode(a, 'active');
    scheduler.setMode(b, 'active');
    for (let z = 0; z < 2; z++) for (let x = 0; x < 4; x++) liquid.addLiquid([x, 0, z], 0.5);
    scheduler.enqueue([a, b]);
    expect(liquid.step(scheduler, scheduler.claim()!)).toBe(true);
    const shading = { flatShading: false };
    const left = buildLiquidMesh(liquid, a, shading),
      right = buildLiquidMesh(liquid, b, shading);
    expect(left.uv1.some((v) => Math.abs(v) > 1e-5)).toBe(true);
    for (const mesh of [left, right])
      for (let i = 0; i < mesh.positions.length; i += 3) {
        const uv = (i / 3) * 2,
          vx = mesh.uv1[uv]!,
          vy = mesh.uv1[uv + 1]!,
          vz = mesh.uvs[uv]!;
        const dot = vx * mesh.normals[i]! + vy * mesh.normals[i + 1]! + vz * mesh.normals[i + 2]!;
        expect(Math.abs(dot)).toBeLessThan(1e-5);
        expect(Math.hypot(vx, vy, vz)).toBeLessThanOrEqual(1.00001);
      }
    function seam(mesh: typeof left, x: number) {
      const points = new Set<string>();
      for (let i = 0; i < mesh.positions.length; i += 3)
        if (Math.abs(mesh.positions[i]! - x) < 1e-5) {
          const u = (i / 3) * 2;
          points.add(
            [
              mesh.positions[i + 1]!,
              mesh.positions[i + 2]!,
              mesh.normals[i]!,
              mesh.normals[i + 1]!,
              mesh.normals[i + 2]!,
              mesh.uv1[u]!,
              mesh.uv1[u + 1]!,
              mesh.uvs[u]!
            ]
              .map((v) => v.toFixed(5))
              .join(',')
          );
        }
      return [...points].sort();
    }
    expect(seam(left, 2.5).length).toBeGreaterThan(0);
    expect(seam(left, 2.5)).toEqual(seam(right, 0.5));
    const smoothLeft = buildLiquidMesh(liquid, a, {
      ...shading,
      smoothing: 1,
      surfaceThreshold: 0.02
    });
    const smoothRight = buildLiquidMesh(liquid, b, {
      ...shading,
      smoothing: 1,
      surfaceThreshold: 0.02
    });
    expect(seam(smoothLeft, 2.5).length).toBeGreaterThan(0);
    expect(seam(smoothLeft, 2.5)).toEqual(seam(smoothRight, 0.5));
    const flat = buildLiquidMesh(liquid, a, { flatShading: true });
    for (let i = 0; i < flat.indices.length; i += 3) {
      const a = flat.indices[i]! * 3,
        b = flat.indices[i + 1]! * 3,
        c = flat.indices[i + 2]! * 3;
      expect([...flat.normals.slice(a, a + 3)]).toEqual([...flat.normals.slice(b, b + 3)]);
      expect([...flat.normals.slice(a, a + 3)]).toEqual([...flat.normals.slice(c, c + 3)]);
    }
    expect(buildLiquidMesh(liquid, a, { flowMode: 'chunk' }).indices).toEqual(left.indices);
    liquid.dispose({ discard: true });
    scheduler.dispose();
    world.dispose();
  });
});
