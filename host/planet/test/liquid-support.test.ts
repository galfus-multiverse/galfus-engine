import { expect, test } from 'bun:test';
import { buildLiquidMesh, buildPlanetMesh, LiquidSimulation, VoxelWorld } from '../src';
import type { VoxelCoord } from '../src';
import { createLiquidSupport } from '../src/liquid-support';
import {
  boundaryVertices,
  bounds,
  fixture,
  materials,
  rayCrossings,
  verticalCrossings
} from './liquid-support-helpers';

test('liquid contact follows the configured terrain density filters', () => {
  const { world, liquid } = fixture(-100, { type: 'constant', vector: [0, -1, 0] });
  try {
    for (const p of [
      [1, 0, 1],
      [2, 0, 1],
      [2, 1, 1]
    ] as const)
      world.addSolid(p, 1, 255);
    const options = { smoothing: 0.7, connectivity: 0.5 };
    const terrain = buildPlanetMesh(world, [0, 0, 0], undefined, options);
    const raw = createLiquidSupport(world, liquid.gravity, 0.05, [0, 0, 0], 6, () => 0, {
      smoothing: 0,
      connectivity: 0
    });
    const filtered = createLiquidSupport(
      world,
      liquid.gravity,
      0.05,
      [0, 0, 0],
      6,
      () => 0,
      options
    );
    let rawError = 0,
      filteredError = 0;
    for (let i = 0; i < terrain.positions.length; i += 3) {
      const p = [...terrain.positions.slice(i, i + 3)] as [number, number, number];
      rawError += Math.abs(raw.surfaceClearance(p));
      filteredError += Math.abs(filtered.surfaceClearance(p));
    }
    expect(terrain.positions.length).toBeGreaterThan(0);
    expect(filteredError).toBeLessThan(rawError * 0.5);
  } finally {
    liquid.dispose();
    world.dispose();
  }
});

test('small and large quantities form a shallow layer on flat terrain without changing inventory', () => {
  for (const amount of [0.08, 0.2, 0.6]) {
    const { world, liquid } = fixture(0, { type: 'constant', vector: [0, -1, 0] });
    try {
      liquid.addLiquid([1, 0, 1], amount);
      const [bottom, top] = bounds(
        liquid,
        [
          [0, -1, 0],
          [0, 0, 0]
        ],
        1
      );
      expect(bottom).toBeGreaterThan(-0.01);
      expect(bottom).toBeLessThan(0.001);
      expect(top).toBeCloseTo(amount, 1);
      expect(liquid.stats().totalLiquid).toBe(amount);
      expect(world.sampleCell([1, -1, 1]).occupancy).toBe(255);
    } finally {
      liquid.dispose({ discard: true });
      world.dispose();
    }
  }
});

test('excavating the support restores free liquid geometry and an opt-out is available', () => {
  const { world, liquid } = fixture(0, { type: 'constant', vector: [0, -1, 0] });
  try {
    liquid.addLiquid([1, 0, 1], 0.08);
    const regions: VoxelCoord[] = [
      [0, -1, 0],
      [0, 0, 0]
    ];
    const supported = bounds(liquid, regions, 1);
    const free = bounds(liquid, regions, 1, false);
    expect(free[0]).toBeGreaterThan(supported[0] + 0.1);
    world.removeSolid([1, -1, 1], 255);
    const excavated = bounds(liquid, regions, 1);
    expect(excavated[0]).toBeGreaterThan(supported[0] + 0.1);
    expect(excavated[0]).toBeCloseTo(free[0], 4);
  } finally {
    liquid.dispose({ discard: true });
    world.dispose();
  }
});

test('radial gravity supports liquid toward the center on both sides', () => {
  for (const side of [-1, 1]) {
    const { world, liquid } = fixture(-100, { type: 'radial', center: [0, 0, 0], strength: 1 });
    try {
      const solidX = side > 0 ? 0 : -1,
        waterX = side > 0 ? 1 : -2;
      for (const y of [-1, 0, 1])
        for (const z of [-1, 0, 1]) world.addSolid([solidX, y, z], 1, 255);
      liquid.addLiquid([waterX, 0, 0], 0.2);
      const [lo, hi] = bounds(
        liquid,
        [
          [-1, 0, 0],
          [0, 0, 0]
        ],
        0
      );
      const floor = side > 0 ? 1 : -1;
      if (side > 0) {
        expect(lo).toBeCloseTo(floor, 2);
        expect(hi).toBeCloseTo(floor + 0.2, 2);
      } else {
        expect(hi).toBeCloseTo(floor, 2);
        expect(lo).toBeCloseTo(floor - 0.2, 2);
      }
    } finally {
      liquid.dispose({ discard: true });
      world.dispose();
    }
  }
});

test('the unified surface grows with connected layers but stops at an air gap', () => {
  const { world, liquid } = fixture(0, { type: 'constant', vector: [0, -1, 0] });
  const options = { connectivity: 0, solidMeshOptions: { connectivity: 0 } };
  try {
    const surfacesAtCentre = () => verticalCrossings(liquid, 1.47, 1.53, 0.05, options);
    liquid.addLiquid([1, 0, 1], 0.6);
    const thin = surfacesAtCentre();
    expect(thin).toHaveLength(1);
    expect(thin[0]).toBeGreaterThan(0.5);
    expect(thin[0]).toBeLessThan(0.65);
    liquid.addLiquid([1, 1, 1], 0.65);
    const thick = surfacesAtCentre();
    expect(thick).toHaveLength(1);
    expect(thick[0]).toBeGreaterThan(thin[0]! + 0.5);
    liquid.addLiquid([1, 3, 1], 0.4);
    const withDroplet = surfacesAtCentre();
    expect(withDroplet).toHaveLength(3);
    expect(withDroplet[0]).toBeCloseTo(thick[0]!, 4);
    expect(withDroplet[1]).toBeGreaterThan(2.5);
  } finally {
    liquid.dispose({ discard: true });
    world.dispose();
  }
});

test('a wall film absorbs wet cells outwards without drawing a second surface', () => {
  const { world, liquid } = fixture(-100, { type: 'constant', vector: [0, -1, 0] });
  try {
    for (let y = 0; y <= 3; y++) {
      for (let z = 0; z <= 2; z++) {
        world.addSolid([0, y, z], 1, 255);
        liquid.addLiquid([1, y, z], 0.55);
        liquid.addLiquid([2, y, z], 0.6);
      }
    }
    const mesh = buildLiquidMesh(liquid, [0, 0, 0], {
      connectivity: 0,
      solidMeshOptions: { connectivity: 0 }
    });
    const xs = rayCrossings(mesh, 0, 2.07, 1.53).filter((x) => x > 1.05);
    expect(xs).toHaveLength(1);
    expect(xs[0]).toBeGreaterThan(2);
    expect(xs[0]).toBeLessThan(3);
  } finally {
    liquid.dispose({ discard: true });
    world.dispose();
  }
});

test('a wall film chamfers a dry corner and stays joined along a chunk seam', () => {
  const { world, liquid } = fixture(-100, { type: 'constant', vector: [0, -1, 0] });
  try {
    for (let y = -1; y <= 4; y++) for (let z = 1; z <= 7; z++) world.addSolid([0, y, z], 1, 255);
    for (let y = 1; y <= 2; y++) for (let z = 3; z <= 5; z++) liquid.addLiquid([1, y, z], 0.6);
    const options = { connectivity: 0, solidMeshOptions: { connectivity: 0 } };
    const left = buildLiquidMesh(liquid, [0, 0, 0], options);
    const right = buildLiquidMesh(liquid, [0, 0, 1], options);

    const seam = boundaryVertices(left, 4.5, 2);
    expect(seam.length).toBeGreaterThan(0);
    expect(boundaryVertices(right, 0.5, 2)).toEqual(seam);

    const thickness = (y: number, z: number) =>
      Math.max(1, ...rayCrossings(right, 0, y, z - 4)) - 1;
    expect(thickness(2.5, 5.5)).toBeCloseTo(0.6, 1);
    expect(thickness(3, 5.5)).toBeCloseTo(0.15, 1);
    expect(thickness(2.5, 6)).toBeGreaterThan(0.1);
    expect(thickness(2.5, 6)).toBeLessThan(0.24);
    expect(thickness(2.9, 5.9)).toBeLessThan(0.03);
    expect(thickness(3, 6)).toBeLessThan(0.01);
  } finally {
    liquid.dispose({ discard: true });
    world.dispose();
  }
});

test('bent wet paths thicken a film on slopes facing different directions', () => {
  for (const up of [1, -1]) {
    const world = new VoxelWorld({
      materials,
      chunkSize: 4,
      maxChunks: 16,
      generator: {
        version: 'inclined-film',
        sample([x, y, z]) {
          const solid = x + 2 * up * (y - 1) + z <= 1;
          return { materialId: solid ? 1 : 0, occupancy: solid ? 255 : 0, compaction: 0 };
        }
      }
    });
    const liquid = new LiquidSimulation(world, {
      stepSeconds: 0.1,
      gravity: { type: 'constant', vector: [0, -1, 0] }
    });
    try {
      liquid.addLiquid([1, 1, 1], 0.6);
      liquid.addLiquid([1, 1 + up, 1], 0.4);
      const options = { connectivity: 0, solidMeshOptions: { connectivity: 0 } };
      const thin = buildLiquidMesh(liquid, [0, 0, 0], options);
      liquid.addLiquid([2, 1 + up, 1], 0.5);
      const thick = buildLiquidMesh(liquid, [0, 0, 0], options);
      expect(thin.positions.length).toBeGreaterThan(0);
      expect(thin.normals.some((value) => Math.abs(value) > 0.2 && Math.abs(value) < 0.8)).toBe(
        true
      );
      expect(thick.positions).not.toEqual(thin.positions);
    } finally {
      liquid.dispose({ discard: true });
      world.dispose();
    }
  }
});

test('a thick film keeps its triangles facing out through a concave corner', () => {
  const { world, liquid } = fixture(0, { type: 'constant', vector: [0, -1, 0] });
  try {
    for (let z = -2; z <= 7; z++) {
      for (let y = 0; y <= 3; y++) world.addSolid([3, y, z], 1, 255);
      for (let x = 0; x <= 2; x++) liquid.addLiquid([x, 0, z], 0.9);
      for (let y = 1; y <= 3; y++) liquid.addLiquid([2, y, z], 0.9);
    }
    const options = {
      connectivity: 0,
      solidMeshOptions: { smoothing: 0.35, connectivity: 0.5 }
    };
    let faces = 0;
    for (const cy of [-1, 0]) {
      const mesh = buildLiquidMesh(liquid, [0, cy, 0], options);
      for (let i = 0; i < mesh.indices.length; i += 3) {
        const corners = [...mesh.indices.subarray(i, i + 3)].map((vertex) => vertex * 3);
        const [a, b, c] = corners.map((vertex) => mesh.positions.subarray(vertex, vertex + 3));
        if (
          !corners.every(
            (v) =>
              mesh.positions[v]! > 1.5 &&
              mesh.positions[v + 1]! + cy * 4 < 1.5 &&
              mesh.positions[v + 2]! > 1 &&
              mesh.positions[v + 2]! < 3
          )
        )
          continue;
        const [ux, uy, uz] = [...b!].map((n, axis) => n - a![axis]!);
        const [vx, vy, vz] = [...c!].map((n, axis) => n - a![axis]!);
        const cross = [uy! * vz! - uz! * vy!, uz! * vx! - ux! * vz!, ux! * vy! - uy! * vx!];
        const facing = cross.reduce(
          (sum, n, axis) =>
            sum + n * corners.reduce((average, v) => average + mesh.normals[v + axis]!, 0),
          0
        );
        expect(facing).toBeGreaterThan(-1e-7);
        faces++;
      }
    }
    expect(faces).toBeGreaterThan(10);
    const a = buildLiquidMesh(liquid, [0, 0, 0], options);
    const b = buildLiquidMesh(liquid, [0, 0, 1], options);
    const seam = boundaryVertices(a, 4.5, 2);
    expect(seam.length).toBeGreaterThan(0);
    expect(seam).toEqual(boundaryVertices(b, 0.5, 2));
  } finally {
    liquid.dispose({ discard: true });
    world.dispose();
  }
});

test('supported surfaces share vertices and smooth normals across chunk boundaries', () => {
  const { world, liquid } = fixture(0, { type: 'constant', vector: [0, -1, 0] });
  try {
    liquid.addLiquid([3, 0, 1], 0.2);
    liquid.addLiquid([4, 0, 1], 0.3);
    const a = buildLiquidMesh(liquid, [0, -1, 0], { flatShading: false });
    const b = buildLiquidMesh(liquid, [1, -1, 0], { flatShading: false });
    expect(boundaryVertices(a, 4.5, 0, true).length).toBeGreaterThan(0);
    expect(boundaryVertices(a, 4.5, 0, true)).toEqual(boundaryVertices(b, 0.5, 0, true));
  } finally {
    liquid.dispose({ discard: true });
    world.dispose();
  }
});

test('filtered terrain contact remains consistent across liquid chunk boundaries', () => {
  const { world, liquid } = fixture(0, { type: 'constant', vector: [0, -1, 0] });
  try {
    for (let x = 2; x <= 5; x++) for (let z = 0; z <= 2; z++) liquid.addLiquid([x, 0, z], 0.4);
    world.addSolid([3, 0, 3], 1, 255);
    const options = {
      flatShading: false,
      solidMeshOptions: { smoothing: 0.35, connectivity: 0.5 }
    };
    const a = buildLiquidMesh(liquid, [0, -1, 0], options);
    const b = buildLiquidMesh(liquid, [1, -1, 0], options);
    expect(boundaryVertices(a, 4.5, 0, true).length).toBeGreaterThan(0);
    expect(boundaryVertices(a, 4.5, 0, true)).toEqual(boundaryVertices(b, 0.5, 0, true));
    expect(() =>
      buildLiquidMesh(liquid, [0, 0, 0], { solidMeshOptions: { smoothing: 2 } })
    ).toThrow();
  } finally {
    liquid.dispose({ discard: true });
    world.dispose();
  }
});

test('a falling column uses consistent vertices and normals at a chunk boundary', () => {
  const { world, liquid } = fixture(0, { type: 'constant', vector: [0, -1, 0] });
  try {
    for (let x = 2; x <= 5; x++) for (let z = 0; z <= 3; z++) liquid.addLiquid([x, 0, z], 0.5);
    const options = {
      flatShading: false,
      smoothing: 0.5,
      connectivity: 0.75,
      surfaceThreshold: 0.025
    };
    for (const amount of [0.2, 0.4, 0]) {
      for (const y of [1, 2, 3]) {
        const current = liquid.getCell([3, y, 1]).amount;
        if (amount > current) liquid.addLiquid([3, y, 1], amount - current);
        if (amount < current) liquid.removeLiquid([3, y, 1], current - amount);
      }
      const a = buildLiquidMesh(liquid, [0, 0, 0], options);
      const b = buildLiquidMesh(liquid, [1, 0, 0], options);
      expect(boundaryVertices(a, 4.5, 0, true).length).toBeGreaterThan(0);
      expect(boundaryVertices(a, 4.5, 0, true)).toEqual(boundaryVertices(b, 0.5, 0, true));
    }
  } finally {
    liquid.dispose({ discard: true });
    world.dispose();
  }
});

test('liquid follows a stepped slope without modifying its solid support', () => {
  const { world, liquid } = fixture(0, { type: 'constant', vector: [0, -1, 0] });
  try {
    world.addSolid([2, 0, 1], 1, 255);
    liquid.addLiquid([1, 0, 1], 0.2);
    liquid.addLiquid([2, 1, 1], 0.2);
    const [low, high] = bounds(
      liquid,
      [
        [0, -1, 0],
        [0, 0, 0]
      ],
      1
    );
    expect(low).toBeGreaterThan(-0.01);
    expect(high).toBeGreaterThan(1.1);
    expect(high).toBeLessThan(1.3);
    expect(world.sampleCell([2, 0, 1]).occupancy).toBe(255);
    expect(liquid.stats().totalLiquid).toBe(0.4);
  } finally {
    liquid.dispose({ discard: true });
    world.dispose();
  }
});
