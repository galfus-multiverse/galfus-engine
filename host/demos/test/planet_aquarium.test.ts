import { expect, test } from 'bun:test';
import { buildLiquidMesh, buildPlanetMesh } from '@galfus/planet';
import { findDemo } from '../src/catalog';
import {
  AQUARIUM_LIQUID_MESH,
  AQUARIUM_REGIONS,
  createAquariumWorld
} from '../src/planet/aquarium-world';

type Section = [number, number, number, number];

function cutAtZ(
  mesh: ReturnType<typeof buildLiquidMesh>,
  z: number,
  [xOffset, yOffset, zOffset]: readonly [number, number, number]
): Section[] {
  const sections: Section[] = [];
  const p = mesh.positions;
  for (let i = 0; i < mesh.indices.length; i += 3) {
    const cut: number[] = [];
    for (let edge = 0; edge < 3; edge++) {
      const a = mesh.indices[i + edge]! * 3;
      const b = mesh.indices[i + ((edge + 1) % 3)]! * 3;
      const az = p[a + 2]! + zOffset,
        bz = p[b + 2]! + zOffset;
      if (az < z === bz < z) continue;
      const t = (z - az) / (bz - az);
      cut.push(
        p[a]! + t * (p[b]! - p[a]!) + xOffset,
        p[a + 1]! + t * (p[b + 1]! - p[a + 1]!) + yOffset
      );
    }
    if (cut.length === 4) sections.push(cut as [number, number, number, number]);
  }
  return sections;
}

function crossings(sections: Section[], axis: 0 | 1, value: number): number[] {
  const hits = new Set<number>();
  for (const [x0, y0, x1, y1] of sections) {
    const [a, b, c, d] = axis === 0 ? [x0, y0, x1, y1] : [y0, x0, y1, x1];
    if (a < value === c < value) continue;
    hits.add(Math.round((b + ((d - b) * (value - a)) / (c - a)) * 10000) / 10000);
  }
  return [...hits];
}

test('aquarium layers, walls, water, and excavation work together', () => {
  const scene = createAquariumWorld();
  try {
    expect(AQUARIUM_REGIONS).toHaveLength(32);
    expect(new Set(AQUARIUM_REGIONS.map(([x]) => x)).size).toBe(4);
    expect(new Set(AQUARIUM_REGIONS.map(([, , z]) => z)).size).toBe(4);
    expect(scene.liquid.gravity).toEqual({ type: 'constant', vector: [0, -1, 0] });
    expect(scene.world.sampleCell([0, -7, 0]).materialId).toBe(1);
    expect(scene.world.sampleCell([0, -6, 0]).materialId).toBe(2);
    expect(scene.world.sampleCell([0, -5, 0]).materialId).toBe(3);
    expect(scene.world.sampleCell([-16, 0, 0]).occupancy).toBe(255);
    expect(scene.world.sampleCell([15, 0, 0]).occupancy).toBe(255);
    expect(scene.world.sampleCell([0, 0, 15]).occupancy).toBe(255);
    expect(scene.world.sampleCell([0, 0, -16]).occupancy).toBe(255);
    expect(scene.world.sampleCell([0, 1, 0]).occupancy).toBe(0);
    expect(buildPlanetMesh(scene.world, [-1, -1, -1]).positions.length).toBeGreaterThan(0);
    expect(buildLiquidMesh(scene.liquid, [-2, 0, -1]).positions.length).toBeGreaterThan(0);
    const initial = scene.liquid.stats().totalLiquid;
    const injected = scene.addWater();
    expect(injected).toBeGreaterThan(0);
    for (let i = 0; i < 5; i++) scene.step();
    expect(scene.liquid.getCell([-10, 2, -2]).amount).toBeGreaterThan(0);
    expect(scene.liquid.stats().totalLiquid).toBeCloseTo(initial + injected, 10);
    expect(scene.world.sampleCell([-5, 0, 0]).occupancy).toBe(255);
    expect(scene.excavate()).toBeGreaterThan(0);
    expect(scene.world.sampleCell([-5, 0, 0]).occupancy).toBe(0);
    scene.step();
    expect(scene.liquid.stats().totalLiquid).toBeCloseTo(initial + injected, 10);
  } finally {
    scene.dispose();
  }
});

test('plnt2 is registered and runs headlessly', async () => {
  const demo = findDemo('plnt2');
  expect(demo?.category).toBe('Planet (plnt)');
  expect(findDemo('voxel-aquarium')).toBe(demo);
  await demo!.run({ headless: true, maxFrames: 2 });
}, 30000);

test('the continuous inlet and drain can be switched independently', () => {
  const scene = createAquariumWorld();
  const drainCell = [-4, -4, 0] as const;
  try {
    scene.liquid.addLiquid(drainCell, 0.75);
    const start = scene.liquid.stats();
    expect(scene.toggleInlet()).toBe(false);
    expect(scene.feedInlet()).toBeCloseTo(-0.4, 10);
    expect(scene.liquid.stats().sourceTotal).toBe(start.sourceTotal);
    expect(scene.liquid.getCell(drainCell).amount).toBeCloseTo(0.35, 10);

    expect(scene.toggleDrain()).toBe(false);
    scene.liquid.addLiquid(drainCell, 0.4);
    expect(scene.feedInlet()).toBe(0);
    expect(scene.liquid.getCell(drainCell).amount).toBeCloseTo(0.75, 10);

    expect(scene.toggleInlet()).toBe(true);
    expect(scene.feedInlet()).toBeCloseTo(0.72, 10);
    expect(scene.liquid.getCell(drainCell).amount).toBeCloseTo(0.75, 10);

    expect(scene.toggleDrain()).toBe(true);
    scene.feedInlet();
    expect(scene.liquid.getCell(drainCell).amount).toBeCloseTo(0.35, 10);
  } finally {
    scene.dispose();
  }
});

test('spreading aquarium water stays thin at its outer edge', () => {
  const scene = createAquariumWorld();
  try {
    for (let tick = 0; tick < 15; tick++) scene.step();
    const mesh = buildLiquidMesh(scene.liquid, [1, -1, -1], {
      surfaceThreshold: 0.025,
      smoothing: 0.5,
      connectivity: 0.75
    });
    let points = 0,
      maxHeight = -Infinity;
    for (let i = 0; i < mesh.positions.length; i += 3) {
      const x = mesh.positions[i]! + 8,
        yAboveFloor = mesh.positions[i + 1]! - 4,
        z = mesh.positions[i + 2]! - 8;
      if (x < 9.3 || x > 9.9 || z < -2.8 || z > -2.1) continue;
      points++;
      maxHeight = Math.max(maxHeight, yAboveFloor);
    }
    expect(scene.liquid.getCell([9, -4, -3]).amount).toBeGreaterThan(0.025);
    expect(points).toBeGreaterThan(0);
    expect(maxHeight).toBeLessThan(0.09);
  } finally {
    scene.dispose();
  }
});

test('the inlet maintains visible liquid and downward flow along the shelf', () => {
  const scene = createAquariumWorld();
  try {
    const initial = scene.liquid.stats().totalLiquid;
    let added = 0;
    for (let tick = 0; tick < 20; tick++) {
      added += scene.feedInlet();
      scene.step();
    }
    expect(scene.liquid.stats().totalLiquid).toBeCloseTo(initial + added, 8);
    for (let y = 0; y >= -3; y--) {
      const cells = [-2, -1, 0, 1].map((z) => scene.liquid.getCell([-4, y, z]));
      expect(Math.max(...cells.map((cell) => cell.amount))).toBeGreaterThan(0.04);
      expect(Math.min(...cells.map((cell) => cell.flow[1]))).toBeLessThan(0);
    }
    const mesh = buildLiquidMesh(scene.liquid, [-1, -1, -1], AQUARIUM_LIQUID_MESH);
    let wallVertices = 0,
      furthestFromWall = -Infinity;
    for (let i = 0; i < mesh.positions.length; i += 3) {
      const x = mesh.positions[i]! - 8,
        y = mesh.positions[i + 1]! - 8,
        z = mesh.positions[i + 2]! - 8;
      if (x > -5.05 && x < -2 && y > -2.5 && y < -0.5 && z > -2 && z < 0) {
        wallVertices++;
        furthestFromWall = Math.max(furthestFromWall, x);
      }
    }
    expect(wallVertices).toBeGreaterThan(0);
    expect(furthestFromWall).toBeLessThan(-3.75);
    for (let i = 0; i < mesh.indices.length; i += 3) {
      const [a, b, c] = mesh.indices.subarray(i, i + 3).map((vertex) => vertex * 3);
      expect(mesh.normals.subarray(a!, a! + 3)).toEqual(mesh.normals.subarray(b!, b! + 3));
      expect(mesh.normals.subarray(a!, a! + 3)).toEqual(mesh.normals.subarray(c!, c! + 3));
    }
  } finally {
    scene.dispose();
  }
});

test('the waterfall follows the lip and joins the basin without extra surfaces', () => {
  const scene = createAquariumWorld();
  try {
    for (let tick = 0; tick < 55; tick++) {
      scene.feedInlet();
      scene.step();
    }
    const sections = [-1, 0].flatMap((y) =>
      cutAtZ(buildLiquidMesh(scene.liquid, [-1, y, -1], AQUARIUM_LIQUID_MESH), -0.43, [
        -8,
        y * 8,
        -8
      ])
    );
    const wall = [-2.8, -1.8, -0.8, 0.2, 0.8, 1.05].map((y) => {
      const hits = crossings(sections, 1, y).filter((x) => x > -4.5 && x < -2);
      expect(hits).toHaveLength(1);
      expect(hits[0]).toBeLessThan(y < 0.6 ? -3.75 : -3.65);
      return hits[0]!;
    });
    const basin = [-3.63, -3.2, -2.7].map((x) => {
      const hits = crossings(sections, 0, x);
      expect(hits).toHaveLength(1);
      expect(hits[0]).toBeLessThan(-3);
      return hits[0]!;
    });
    expect(basin[0]).toBeGreaterThan(basin[1]!);
    expect(basin[1]).toBeGreaterThan(basin[2]!);
    const lip = crossings(sections, 0, -4.6);
    expect(lip).toHaveLength(1);
    expect(lip[0]).toBeGreaterThan(1.6);
    expect(lip[0]).toBeLessThan(1.9);
    expect(wall[0]).toBeGreaterThan(-4);
    expect(wall[2]).toBeGreaterThan(-3.95);

    // Follow the actual cut edges from the shelf to the floor. Ray hits alone
    // could pass even if a small break separates the film from the basin.
    const key = (x: number, y: number) => `${Math.round(x * 1e4)},${Math.round(y * 1e4)}`;
    const edges = new Map<string, string[]>();
    const top: string[] = [];
    const bottom = new Set<string>();
    for (const [x0, y0, x1, y1] of sections) {
      const a = key(x0, y0),
        b = key(x1, y1);
      edges.set(a, [...(edges.get(a) ?? []), b]);
      edges.set(b, [...(edges.get(b) ?? []), a]);
      if (y0 > 1 && x0 < -4.5) top.push(a);
      if (y0 < -3.5 && x0 > -3.5) bottom.add(a);
    }
    const visited = new Set(top);
    for (const from of top)
      for (const to of edges.get(from) ?? []) {
        if (visited.has(to)) continue;
        visited.add(to);
        top.push(to);
      }
    expect([...bottom].some((point) => visited.has(point))).toBe(true);
  } finally {
    scene.dispose();
  }
});

test('repeated inlet injections raise a single surface above the aquarium shelf', () => {
  const scene = createAquariumWorld();
  try {
    for (let i = 0; i < 6; i++) scene.addWater();
    for (let tick = 0; tick < 10; tick++) {
      scene.feedInlet();
      scene.step();
    }
    const mesh = buildLiquidMesh(scene.liquid, [-2, 0, -1], AQUARIUM_LIQUID_MESH);
    const hits = crossings(cutAtZ(mesh, 6.53, [0, 0, 0]), 0, 6.47);
    expect(hits).toHaveLength(1);
    expect(hits[0]).toBeGreaterThan(2);
  } finally {
    scene.dispose();
  }
});

test('excess beside the curved shelf lip stays part of its film', () => {
  const scene = createAquariumWorld();
  try {
    for (let tick = -30; tick < 30; tick++) {
      if (tick >= 0 && tick % 5 === 0) for (let pulse = 0; pulse < 4; pulse++) scene.addWater();
      scene.feedInlet();
      scene.step();
    }
    // This wet cell sits above and beside the ledge, off both straight
    // contact columns. It used to produce its own isosurface.
    expect(scene.liquid.getCell([-4, 2, 0]).amount).toBeGreaterThan(
      AQUARIUM_LIQUID_MESH.surfaceThreshold
    );
    const parents = new Map<string, string>();
    const root = (vertex: string) => {
      while (parents.get(vertex) !== vertex) vertex = parents.get(vertex)!;
      return vertex;
    };
    for (const x of [-2, -1])
      for (const y of [-1, 0])
        for (const z of [-1, 0]) {
          const mesh = buildLiquidMesh(scene.liquid, [x, y, z], AQUARIUM_LIQUID_MESH);
          for (let i = 0; i < mesh.indices.length; i += 3) {
            const vertices = [...mesh.indices.subarray(i, i + 3)].map((vertex) => {
              const p = vertex * 3;
              return [
                mesh.positions[p]! + x * 8,
                mesh.positions[p + 1]! + y * 8,
                mesh.positions[p + 2]! + z * 8
              ]
                .map((value) => Math.round(value * 1e5))
                .join(',');
            });
            for (const v of vertices) if (!parents.has(v)) parents.set(v, v);
            for (const v of vertices.slice(1)) parents.set(root(v), root(vertices[0]!));
          }
        }
    const shelf = new Set<string>(),
      excess = new Set<string>();
    for (const vertex of parents.keys()) {
      const [x, y, z] = vertex.split(',').map((value) => Number(value) / 1e5);
      if (y! <= 2.1 || Math.abs(z!) >= 2.5) continue;
      if (x! < -4.25 && x! > -8) shelf.add(root(vertex));
      if (x! > -3.75) excess.add(root(vertex));
    }
    expect(shelf.size).toBe(1);
    expect(excess).toEqual(shelf);
  } finally {
    scene.dispose();
  }
});
