import { expect, test } from 'bun:test';
import { buildLiquidMesh, buildPlanetMesh } from '@galfus/planet';
import { ASTEROID_REGIONS, createAsteroidWorld } from '../src/planet/asteroid-world';
import { findDemo } from '../src/catalog';
import { createAsteroidOrbit } from '../src/planet/asteroid-orbit';
import type { PointerEvent } from '@galfus/transport-types';
import { ASTEROID_LIQUID_MESH, facetedAsteroidMesh } from '../src/planet/asteroid-visuals';

test('orbit follows the right button drag and stops on release or cancellation', () => {
  const orbit = createAsteroidOrbit(1);
  const pointer = { kind: 'pointer', windowId: 1, pointerId: 0, pointerType: 'mouse' } as const;
  const button = (
    state: 'pressed' | 'released',
    button: 'primary' | 'secondary'
  ): PointerEvent => ({
    ...pointer,
    type: 'button',
    position: [10, 10],
    button,
    state,
    pressure: 0
  });
  const move = (x: number, y: number): PointerEvent => ({
    ...pointer,
    type: 'move',
    position: [x, y],
    delta: [0, 0],
    pressure: 0
  });
  const initial = orbit.position;
  orbit.pointer(move(20, 20));
  orbit.pointer(button('pressed', 'primary'));
  orbit.pointer(move(30, 30));
  expect(orbit.position).toEqual(initial);
  orbit.pointer(button('pressed', 'secondary'));
  orbit.pointer(move(35, 20));
  expect(orbit.position[0]).not.toBeCloseTo(initial[0]);
  expect(orbit.position[1]).not.toBeCloseTo(initial[1]);
  orbit.pointer(button('released', 'secondary'));
  const released = orbit.position;
  orbit.pointer(move(80, 80));
  expect(orbit.position).toEqual(released);
  orbit.pointer(button('pressed', 'secondary'));
  orbit.cancel();
  orbit.pointer(move(90, 90));
  expect(orbit.position).toEqual(released);
});

test('asteroid meshes, water infiltration, excavation and water sources work together', () => {
  const scene = createAsteroidWorld();
  try {
    expect(ASTEROID_REGIONS.length).toBe(64);
    expect(scene.world.getCell([0, 0, 0]).occupancy).toBe(0);
    expect(scene.world.getCell([7, 0, 0]).occupancy).toBe(255);
    for (const position of [
      [-4, 8, -4],
      [-7, 5, 2],
      [-8, 1, 5],
      [-1, -6, 5],
      [6, -4, -2]
    ] as const)
      expect(scene.world.getCell(position).occupancy).toBe(0);
    expect(scene.world.getCell([0, 9, 0]).occupancy).toBe(255);
    const materials = new Set<number>();
    let vertices = 0;
    for (const region of ASTEROID_REGIONS) {
      const chunk = scene.world.getChunk(region);
      for (const material of chunk.materials) if (material) materials.add(material);
      vertices += buildPlanetMesh(scene.world, region).positions.length / 3;
    }
    expect(materials).toEqual(new Set([1, 2]));
    expect(vertices).toBeGreaterThan(0);
    const initial = scene.liquid.stats().totalLiquid;
    const firstAdded = scene.addWater();
    expect(firstAdded).toBeGreaterThan(4);
    let added = firstAdded;
    for (let i = 0; i < 3; i++) added += scene.addWater();
    for (let i = 0; i < 8; i++) scene.step();
    const stats = scene.liquid.stats();
    expect(stats.poreLiquid).toBeGreaterThan(0);
    expect(stats.totalLiquid).toBeCloseTo(initial + added, 10);
    for (let i = 0; i < 292; i++) scene.step();
    let bendWater = 0;
    for (let x = -2; x <= 0; x++)
      for (let y = -7; y <= -5; y++)
        for (let z = 4; z <= 6; z++) bendWater += scene.liquid.getCell([x, y, z]).amount;
    expect(bendWater).toBeGreaterThan(0.05);
    const bend = [-1, -1, 0] as const;
    expect(
      buildLiquidMesh(scene.liquid, bend, ASTEROID_LIQUID_MESH).indices.length
    ).toBeGreaterThan(0);
    expect(scene.liquid.stats().totalLiquid).toBeCloseTo(initial + added, 10);
    expect(scene.excavate()).toBeGreaterThan(0);
    const newWater = scene.addWater();
    expect(newWater).toBeGreaterThan(0);
    scene.step();
    expect(scene.liquid.stats().totalLiquid).toBeCloseTo(initial + added + newWater, 10);
  } finally {
    scene.dispose();
  }
});

test('asteroid uses flat face normals and discrete colors', () => {
  const scene = createAsteroidWorld();
  try {
    const mesh = facetedAsteroidMesh(
      buildPlanetMesh(scene.world, [0, 0, 0], (id) =>
        id === 2 ? [0.85, 0.3, 0.08, 1] : [0.25, 0.32, 0.4, 1]
      )
    );
    expect(mesh.indices.length).toBeGreaterThan(0);
    for (let i = 0; i < mesh.indices.length; i += 3) {
      const vertices = Array.from(mesh.indices.slice(i, i + 3));
      const normal = (vertex: number) => [...mesh.normals.slice(vertex * 3, vertex * 3 + 3)];
      const color = (vertex: number) => [...mesh.colors.slice(vertex * 4, vertex * 4 + 4)];
      expect(normal(vertices[0]!)).toEqual(normal(vertices[1]!));
      expect(normal(vertices[0]!)).toEqual(normal(vertices[2]!));
      expect(color(vertices[0]!)).toEqual(color(vertices[1]!));
      expect(color(vertices[0]!)).toEqual(color(vertices[2]!));
    }
  } finally {
    scene.dispose();
  }
});

test('a flooded vein thickens without a detached closed bubble and has fewer small faces', () => {
  const scene = createAsteroidWorld();
  try {
    const region = [-1, 1, -1] as const;
    const height = (mesh: ReturnType<typeof buildLiquidMesh>) =>
      mesh.positions.reduce(
        (top, value, i) => (i % 3 === 1 ? Math.max(top, value) : top),
        -Infinity
      );
    const initialHeight = height(buildLiquidMesh(scene.liquid, region, ASTEROID_LIQUID_MESH));
    expect(initialHeight).toBeGreaterThan(0);
    for (let i = 0; i < 4; i++) scene.addWater();
    for (let tick = 0; tick < 80; tick++) {
      if (tick % 5 === 0) for (let pulse = 0; pulse < 4; pulse++) scene.addWater();
      scene.step();
    }
    const mesh = buildLiquidMesh(scene.liquid, region, ASTEROID_LIQUID_MESH);
    expect(height(mesh)).toBeGreaterThan(initialHeight + 0.5 * scene.world.cellSize);
    const raw = buildLiquidMesh(scene.liquid, region, {
      ...ASTEROID_LIQUID_MESH,
      simplifyTolerance: 0
    });
    const smallFaces = (surface: typeof mesh) => {
      let count = 0;
      const { indices, positions } = surface;
      for (let i = 0; i < indices.length; i += 3) {
        const a = indices[i]! * 3,
          b = indices[i + 1]! * 3,
          c = indices[i + 2]! * 3;
        const ux = positions[b]! - positions[a]!,
          uy = positions[b + 1]! - positions[a + 1]!,
          uz = positions[b + 2]! - positions[a + 2]!;
        const vx = positions[c]! - positions[a]!,
          vy = positions[c + 1]! - positions[a + 1]!,
          vz = positions[c + 2]! - positions[a + 2]!;
        const area = Math.hypot(uy * vz - uz * vy, uz * vx - ux * vz, ux * vy - uy * vx) / 2;
        if (area < 0.002 * scene.world.cellSize ** 2) count++;
      }
      return count;
    };
    expect(mesh.indices.length).toBeLessThan(raw.indices.length * 0.7);
    expect(smallFaces(mesh)).toBeLessThan(smallFaces(raw) * 0.5);
    const edges = new Map<string, { count: number; triangle: number }>();
    const vertices = new Map<string, number>();
    const parent: number[] = [];
    const root = (index: number): number => {
      while (parent[index] !== index) index = parent[index]!;
      return index;
    };
    for (let i = 0; i < mesh.indices.length; i += 3) {
      // Weld triangle positions for the topology check. The rendered mesh
      // duplicates vertices to keep face normals flat.
      const ids = [...mesh.indices.subarray(i, i + 3)].map((vertex) => {
        const p = vertex * 3;
        const key = [...mesh.positions.subarray(p, p + 3)]
          .map((n) => Math.round(n * 1e4))
          .join(',');
        let id = vertices.get(key);
        if (id === undefined) {
          id = vertices.size;
          vertices.set(key, id);
        }
        return id;
      });
      if (new Set(ids).size !== 3) continue;
      ids.sort((a, b) => a - b);
      const triangle = parent.length;
      parent.push(triangle);
      for (const [a, b] of [
        [ids[0], ids[1]],
        [ids[0], ids[2]],
        [ids[1], ids[2]]
      ]) {
        const key = `${a},${b}`;
        const edge = edges.get(key);
        if (edge) {
          edge.count++;
          parent[root(triangle)] = root(edge.triangle);
        } else edges.set(key, { count: 1, triangle });
      }
    }
    const open = new Set(
      [...edges.values()].filter((edge) => edge.count === 1).map((edge) => root(edge.triangle))
    );
    const components = new Set(parent.map((_, index) => root(index)));
    expect(open.size).toBeGreaterThan(0);
    expect(components).toEqual(open);
  } finally {
    scene.dispose();
  }
});

test('plnt1 is registered and runs headlessly', async () => {
  const demo = findDemo('plnt1');
  expect(demo?.category).toBe('Planet (plnt)');
  await demo!.run({ headless: true, maxFrames: 2 });
}, 30000);

test('orbit zooms on wheel input, honors window and clamps distance', () => {
  const orbit = createAsteroidOrbit(1);
  const scroll = (
    delta: { lines: [number, number] } | { pixels: [number, number] },
    windowId = 1
  ): PointerEvent => ({
    kind: 'pointer',
    type: 'scroll',
    windowId,
    pointerId: 0,
    pointerType: 'mouse',
    position: [10, 10],
    delta
  });
  const distance = () => Math.hypot(...orbit.position);
  const initial = distance();
  orbit.pointer(scroll({ lines: [0, 1] }, 2));
  expect(distance()).toBeCloseTo(initial);
  orbit.pointer(scroll({ lines: [0, 1] }));
  const closer = distance();
  expect(closer).toBeLessThan(initial);
  orbit.pointer(scroll({ pixels: [0, -40] }));
  expect(distance()).toBeCloseTo(initial);
  orbit.pointer(scroll({ lines: [0, 10000] }));
  expect(distance()).toBeCloseTo(6);
  orbit.pointer(scroll({ lines: [0, -10000] }));
  expect(distance()).toBeCloseTo(80);
  orbit.pointer(scroll({ lines: [0, Number.NaN] }));
  expect(distance()).toBeCloseTo(80);
});
