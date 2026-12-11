import { expect, test } from 'bun:test';
import { buildLiquidMesh } from '@galfus/planet';
import { findDemo } from '../src/catalog';
import { LAKE_LIQUID_MESH } from '../src/planet/lake-visuals';
import { createLakeWorld } from '../src/planet/lake-world';

test('the lake starts filled across chunks and retains added water inside its banks', () => {
  const scene = createLakeWorld();
  try {
    const initial = scene.liquid.stats().totalLiquid;
    expect(scene.liquid.getCell([0, -2, 0]).amount).toBeCloseTo(1);
    expect(scene.liquid.getCell([12, -1, 0]).amount).toBe(0);
    for (const x of [-1, 0])
      expect(
        buildLiquidMesh(scene.liquid, [x, -1, 0], LAKE_LIQUID_MESH).indices.length
      ).toBeGreaterThan(0);
    const added = scene.addWater();
    expect(added).toBeGreaterThan(0);
    for (let i = 0; i < 20; i++) scene.step();
    expect(scene.liquid.stats().totalLiquid).toBeCloseTo(initial + added, 8);
    expect(scene.liquid.getCell([14, -1, 0]).amount).toBe(0);
  } finally {
    scene.dispose();
  }
});

test('the lakebed pump sustains a continuous waterfall and preserves water inventory', () => {
  const scene = createLakeWorld();
  try {
    const initial = scene.liquid.stats();
    for (let i = 0; i < 64; i++) scene.step();
    const { totalLiquid, sourceTotal, sinkTotal } = scene.liquid.stats();
    expect(sinkTotal).toBeGreaterThan(5);
    expect(sourceTotal - initial.sourceTotal).toBeCloseTo(sinkTotal, 8);
    expect(totalLiquid).toBeCloseTo(initial.totalLiquid, 8);
    for (let y = 1; y <= 4; y++) {
      const cell = scene.liquid.getCell([-3, y, -6]);
      expect(cell.amount).toBeGreaterThan(LAKE_LIQUID_MESH.surfaceThreshold);
      expect(cell.flow[1]).toBeLessThan(0);
    }

    // Weld both chunks at their shared boundary and verify that the
    // outlet, the falling sheet and the lake belong to one surface.
    const parents = new Map<string, string>();
    const root = (vertex: string) => {
      while (parents.get(vertex) !== vertex) vertex = parents.get(vertex)!;
      return vertex;
    };
    for (const y of [-1, 0]) {
      const mesh = buildLiquidMesh(scene.liquid, [-1, y, -1], LAKE_LIQUID_MESH);
      for (let i = 0; i < mesh.indices.length; i += 3) {
        const vertices = [...mesh.indices.subarray(i, i + 3)].map((index) => {
          const offset = index * 3;
          return [
            mesh.positions[offset]! - 4,
            mesh.positions[offset + 1]! + y * 4,
            mesh.positions[offset + 2]! - 4
          ]
            .map((value) => Math.round(value * 1e4))
            .join(',');
        });
        for (const vertex of vertices) if (!parents.has(vertex)) parents.set(vertex, vertex);
        for (const vertex of vertices.slice(1)) parents.set(root(vertex), root(vertices[0]!));
      }
    }
    const outlets = new Set<string>(),
      falls = new Set<string>(),
      lake = new Set<string>();
    for (const vertex of parents.keys()) {
      const [, y, z] = vertex.split(',').map((value) => Number(value) / 1e4);
      if (y! > 2.55 && z! < -3.05) outlets.add(root(vertex));
      if (y! > 1.25 && y! < 1.75 && Math.abs(z! + 3) < 0.15) falls.add(root(vertex));
      if (y! > -0.4 && y! < 0.2 && z! > -2.6 && z! < -1.9) lake.add(root(vertex));
    }
    expect([...outlets].some((component) => falls.has(component) && lake.has(component))).toBe(
      true
    );
  } finally {
    scene.dispose();
  }
});

test('plnt3 is registered and runs headlessly', async () => {
  const demo = findDemo('plnt3');
  expect(demo?.category).toBe('Planet (plnt)');
  await demo!.run({ headless: true, maxFrames: 2 });
}, 30000);
