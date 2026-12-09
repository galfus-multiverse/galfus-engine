import { expect, test } from 'bun:test';
import {
  buildLiquidMesh,
  buildPlanetMesh,
  createFlatGenerator,
  LiquidSimulation,
  MaterialRegistry,
  VoxelWorld
} from '../src';
import type { PlanetMesh, VoxelCoord } from '../src';

const materials = new MaterialRegistry(
  [1, 2].map((id) => ({
    id,
    name: `material${id}`,
    density: 1,
    hardness: 1,
    porosity: 0,
    permeability: 0,
    compaction: { density: 1, hardness: 1, porosity: 1, permeability: 1 }
  }))
);
function createWorld() {
  return new VoxelWorld({
    materials,
    generator: createFlatGenerator({ materialId: 1, height: -100, compactionDepth: 1 }),
    chunkSize: 8,
    maxChunks: 8
  });
}
function components(mesh: PlanetMesh): number {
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
}
function seam(mesh: PlanetMesh, x: number): string[] {
  const values = new Set<string>();
  for (let i = 0; i < mesh.positions.length; i += 3)
    if (Math.abs(mesh.positions[i]! - x) < 1e-5)
      values.add(
        [
          mesh.positions[i + 1]!,
          mesh.positions[i + 2]!,
          mesh.normals[i]!,
          mesh.normals[i + 1]!,
          mesh.normals[i + 2]!
        ]
          .map((v) => v.toFixed(5))
          .join(',')
      );
  return [...values].sort();
}
test('shared connectivity bridges a narrow terrain gap without changing cells or blending material colors', () => {
  const world = createWorld();
  try {
    world.addSolid([2, 3, 3], 1, 255);
    world.addSolid([4, 3, 3], 2, 255);
    const color = (id: number) => (id === 1 ? ([1, 0, 0, 1] as const) : ([0, 1, 0, 1] as const));
    expect(components(buildPlanetMesh(world, [0, 0, 0], color, { connectivity: 0 }))).toBe(2);
    const connected = buildPlanetMesh(world, [0, 0, 0], color, { connectivity: 1 });
    expect(components(connected)).toBe(1);
    expect(components(buildPlanetMesh(world, [0, 0, 0], color))).toBe(1);
    expect(world.getCell([3, 3, 3]).occupancy).toBe(0);
    for (let i = 0; i < connected.colors.length; i += 4)
      expect([connected.colors[i], connected.colors[i + 1]]).toSatisfy(
        ([r, g]) => (r === 1 && g === 0) || (r === 0 && g === 1)
      );
    expect(() => buildPlanetMesh(world, [0, 0, 0], color, { connectivity: 2 })).toThrow();
  } finally {
    world.dispose();
  }
});
test('shared connectivity joins liquid but does not connect it through an impermeable cell', () => {
  const world = createWorld();
  const liquid = new LiquidSimulation(world, {
    stepSeconds: 0.1,
    gravity: { type: 'constant', vector: [0, -1, 0] }
  });
  try {
    liquid.addLiquid([2, 3, 3], 0.5);
    liquid.addLiquid([4, 3, 3], 0.5);
    const options = { surfaceThreshold: 0.1, connectivity: 1 };
    expect(
      components(buildLiquidMesh(liquid, [0, 0, 0], { surfaceThreshold: 0.1, connectivity: 0 }))
    ).toBe(2);
    expect(components(buildLiquidMesh(liquid, [0, 0, 0], options))).toBe(1);
    expect(components(buildLiquidMesh(liquid, [0, 0, 0], { surfaceThreshold: 0.1 }))).toBe(1);
    world.addSolid([3, 3, 3], 1, 255);
    expect(components(buildLiquidMesh(liquid, [0, 0, 0], options))).toBe(2);
    expect(liquid.stats().totalLiquid).toBe(1);
  } finally {
    liquid.dispose({ discard: true });
    world.dispose();
  }
});
test('filtered terrain and liquid meshes match on chunk seams', () => {
  const world = createWorld();
  const liquid = new LiquidSimulation(world, {
    stepSeconds: 0.1,
    gravity: { type: 'constant', vector: [0, -1, 0] }
  });
  const left: VoxelCoord = [0, 0, 0],
    right: VoxelCoord = [1, 0, 0];
  try {
    for (const x of [6, 7, 8, 9])
      for (const z of [2, 3, 4]) {
        world.addSolid([x, 2, z], 1, 255);
        liquid.addLiquid([x, 5, z], 0.5);
      }
    const options = { connectivity: 1, smoothing: 1 };
    for (const [a, b] of [
      [
        buildPlanetMesh(world, left, undefined, options),
        buildPlanetMesh(world, right, undefined, options)
      ],
      [
        buildLiquidMesh(liquid, left, { ...options, surfaceThreshold: 0.02, flatShading: false }),
        buildLiquidMesh(liquid, right, { ...options, surfaceThreshold: 0.02, flatShading: false })
      ]
    ]) {
      expect(seam(a!, 8.5).length).toBeGreaterThan(0);
      expect(seam(a!, 8.5)).toEqual(seam(b!, 0.5));
    }
  } finally {
    liquid.dispose({ discard: true });
    world.dispose();
  }
});
