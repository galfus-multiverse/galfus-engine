import { expect, test } from 'bun:test';
import { buildLiquidMesh } from '../src';
import type { VoxelCoord } from '../src';
import { boundaryVertices, fixture, verticalCrossings } from './liquid-support-helpers';

test('adjacent supported liquid forms one flat surface without hidden terrain-contact faces', () => {
  const { world, liquid } = fixture(0, { type: 'constant', vector: [0, -1, 0] });
  try {
    for (let x = 0; x <= 3; x++) for (let z = 0; z <= 3; z++) liquid.addLiquid([x, 0, z], 0.7);
    for (const [x, z] of [
      [1.37, 1.21],
      [2.17, 2.37]
    ] as const) {
      const surfaces = verticalCrossings(liquid, x, z);
      expect(surfaces).toHaveLength(1);
      expect(surfaces[0]).toBeCloseTo(0.7, 3);
    }
  } finally {
    liquid.dispose({ discard: true });
    world.dispose();
  }
});

test('supported and free liquid layers connect without internal horizontal faces', () => {
  const { world, liquid } = fixture(0, { type: 'constant', vector: [0, -1, 0] });
  try {
    for (let x = 0; x <= 3; x++)
      for (let z = 0; z <= 3; z++) for (const y of [0, 1]) liquid.addLiquid([x, y, z], 0.7);
    const surfaces = verticalCrossings(liquid, 1.37, 1.21);
    expect(surfaces).toHaveLength(1);
    expect(surfaces[0]).toBeGreaterThan(1.5);
  } finally {
    liquid.dispose({ discard: true });
    world.dispose();
  }
});

test('clipped supported surfaces retain flow vectors tangent to their normals', () => {
  const { world, liquid } = fixture(0, { type: 'constant', vector: [0, -1, 0] });
  const source = {
    world,
    gravity: liquid.gravity,
    maxFlow: 2,
    getCell: ([x, y, z]: VoxelCoord) => ({
      amount: y === 0 && x >= 1 && x <= 2 && z >= 1 && z <= 2 ? 0.4 : 0,
      flow: [1, 0, 0.4] as const
    })
  };
  try {
    const mesh = buildLiquidMesh(source, [0, -1, 0], { smoothing: 0.5 });
    expect(mesh.indices.length).toBeGreaterThan(0);
    expect(mesh.uv1.some((value) => Math.abs(value) > 1e-5)).toBe(true);
    for (let i = 0; i < mesh.positions.length; i += 3) {
      const uv = (i / 3) * 2;
      const dot =
        mesh.uv1[uv]! * mesh.normals[i]! +
        mesh.uv1[uv + 1]! * mesh.normals[i + 1]! +
        mesh.uvs[uv]! * mesh.normals[i + 2]!;
      expect(Math.abs(dot)).toBeLessThan(1e-5);
    }
  } finally {
    liquid.dispose();
    world.dispose();
  }
});

test('shallow spreading edges do not rise above deeper supported water', () => {
  const { world, liquid } = fixture(0, { type: 'constant', vector: [0, -1, 0] });
  try {
    for (let x = 0; x <= 3; x++)
      for (let z = 0; z <= 3; z++) liquid.addLiquid([x, 0, z], [0.4, 0.15, 0.03, 0.01][x]!);
    const center = verticalCrossings(liquid, 0.87, 1.57, 0.025);
    const edge = verticalCrossings(liquid, 2.61, 1.57, 0.025);
    expect(center).toHaveLength(1);
    expect(edge).toHaveLength(1);
    expect(center[0]).toBeGreaterThan(0.2);
    expect(edge[0]).toBeLessThan(0.06);
    expect(edge[0]).toBeLessThan(center[0]!);
  } finally {
    liquid.dispose({ discard: true });
    world.dispose();
  }
});

test('supported pool rims face outward instead of flipping below the water surface', () => {
  const { world, liquid } = fixture(0, { type: 'constant', vector: [0, -1, 0] });
  try {
    for (let x = 0; x <= 3; x++) for (let z = 0; z <= 3; z++) liquid.addLiquid([x, 0, z], 0.7);
    let checked = 0;
    for (const regionY of [-1, 0]) {
      const mesh = buildLiquidMesh(liquid, [0, regionY, 0], {
        surfaceThreshold: 0.025,
        smoothing: 0.5,
        connectivity: 0.75,
        flatShading: true
      });
      for (let i = 0; i < mesh.indices.length; i += 3) {
        const a = mesh.indices[i]! * 3,
          b = mesh.indices[i + 1]! * 3,
          c = mesh.indices[i + 2]! * 3;
        const height =
          (mesh.positions[a + 1]! + mesh.positions[b + 1]! + mesh.positions[c + 1]!) / 3 +
          regionY * 4;
        if (height <= 0.01) continue;
        checked++;
        expect(mesh.normals[a + 1]!).toBeGreaterThanOrEqual(-1e-6);
      }
    }
    expect(checked).toBeGreaterThan(0);
  } finally {
    liquid.dispose({ discard: true });
    world.dispose();
  }
});

test('supported radial rims point outward on both sides of the gravity center', () => {
  for (const side of [-1, 1]) {
    const { world, liquid } = fixture(-100, { type: 'radial', center: [0, 0, 0], strength: 1 });
    try {
      const solidX = side > 0 ? 0 : -1,
        waterX = side > 0 ? 1 : -2;
      for (const y of [-1, 0, 1])
        for (const z of [-1, 0, 1]) world.addSolid([solidX, y, z], 1, 255);
      liquid.addLiquid([waterX, 0, 0], 0.2);
      const regionX = side > 0 ? 0 : -1;
      const mesh = buildLiquidMesh(liquid, [regionX, 0, 0], { flatShading: true });
      let checked = 0;
      for (let i = 0; i < mesh.indices.length; i += 3) {
        const a = mesh.indices[i]! * 3,
          b = mesh.indices[i + 1]! * 3,
          c = mesh.indices[i + 2]! * 3;
        const x = (mesh.positions[a]! + mesh.positions[b]! + mesh.positions[c]!) / 3 + regionX * 4;
        if (side * (x - side) <= 0.01) continue;
        checked++;
        expect(side * mesh.normals[a]!).toBeGreaterThanOrEqual(-1e-6);
      }
      expect(checked).toBeGreaterThan(0);
    } finally {
      liquid.dispose({ discard: true });
      world.dispose();
    }
  }
});

test('supported liquid slopes toward lower adjacent amounts and tapers to dry terrain', () => {
  const { world, liquid } = fixture(0, { type: 'constant', vector: [0, -1, 0] });
  try {
    for (let x = 0; x <= 2; x++)
      for (let z = 0; z <= 3; z++) liquid.addLiquid([x, 0, z], [0.7, 0.5, 0.2][x]!);
    const samples = [0.75, 1.25, 1.75, 2.25, 2.75, 3.1, 3.3].map((x) => {
      const crossings = verticalCrossings(liquid, x, 1.57, 0.025);
      expect(crossings).toHaveLength(1);
      return crossings[0]!;
    });
    for (let i = 1; i < samples.length; i++) expect(samples[i]!).toBeLessThan(samples[i - 1]!);
    expect(samples[0]).toBeCloseTo(0.65, 1);
    expect(samples[4]).toBeCloseTo(0.15, 1);
    expect(samples[5]).toBeCloseTo(0.08, 1);
    expect(samples[6]).toBeCloseTo(0.04, 1);
  } finally {
    liquid.dispose({ discard: true });
    world.dispose();
  }
});

test('a descending liquid surface continues across chunk boundaries to a dry neighbor', () => {
  const { world, liquid } = fixture(0, { type: 'constant', vector: [0, -1, 0] });
  try {
    for (let x = 2; x <= 4; x++)
      for (let z = 0; z <= 3; z++) liquid.addLiquid([x, 0, z], [0.7, 0.5, 0.2][x - 2]!);
    const expected = [
      [3.6, 0.47],
      [4, 0.35],
      [4.4, 0.23],
      [4.8, 0.14],
      [5.3, 0.04]
    ] as const;
    for (const [x, height] of expected) {
      const crossings = verticalCrossings(liquid, x, 1.57, 0.025);
      expect(crossings).toHaveLength(1);
      expect(crossings[0]).toBeCloseTo(height, 1);
    }
  } finally {
    liquid.dispose({ discard: true });
    world.dispose();
  }
});

test('liquid ramps down toward a dry neighbor along the other horizontal axis', () => {
  const { world, liquid } = fixture(0, { type: 'constant', vector: [0, -1, 0] });
  try {
    for (let z = 0; z <= 2; z++)
      for (let x = 0; x <= 3; x++) liquid.addLiquid([x, 0, z], [0.7, 0.5, 0.2][z]!);
    for (const [z, height] of [
      [1.75, 0.425],
      [2.25, 0.275],
      [2.75, 0.15],
      [3.1, 0.08],
      [3.3, 0.04]
    ] as const) {
      const crossings = verticalCrossings(liquid, 1.57, z, 0.025);
      expect(crossings).toHaveLength(1);
      expect(crossings[0]).toBeCloseTo(height, 1);
    }
  } finally {
    liquid.dispose({ discard: true });
    world.dispose();
  }
});

test('a detached liquid droplet preserves the air gap above a supported pool', () => {
  const { world, liquid } = fixture(0, { type: 'constant', vector: [0, -1, 0] });
  try {
    for (let x = 0; x <= 3; x++) for (let z = 0; z <= 3; z++) liquid.addLiquid([x, 0, z], 0.5);
    liquid.addLiquid([1, 3, 1], 0.7);
    const surfaces = verticalCrossings(liquid, 1.37, 1.27, 0.025);
    expect(surfaces).toHaveLength(3);
    expect(surfaces[0]).toBeCloseTo(0.5, 3);
    expect(surfaces[1]! - surfaces[0]!).toBeGreaterThan(0.5);
    expect(surfaces[2]!).toBeGreaterThan(surfaces[1]!);
  } finally {
    liquid.dispose({ discard: true });
    world.dispose();
  }
});

test('a detached droplet remains separate when its pool crosses a chunk boundary', () => {
  const { world, liquid } = fixture(0, { type: 'constant', vector: [0, -1, 0] });
  try {
    for (let x = 2; x <= 5; x++) for (let z = 0; z <= 3; z++) liquid.addLiquid([x, 0, z], 0.5);
    liquid.addLiquid([3, 3, 1], 0.7);
    for (const x of [3.6, 4.1]) {
      const surfaces = verticalCrossings(liquid, x, 1.27, 0.025);
      expect(surfaces).toHaveLength(3);
      expect(surfaces[0]).toBeCloseTo(0.5, 3);
      expect(surfaces[1]! - surfaces[0]!).toBeGreaterThan(0.5);
    }
  } finally {
    liquid.dispose({ discard: true });
    world.dispose();
  }
});

test('a descending liquid column joins a supported pool without an internal air gap', () => {
  const { world, liquid } = fixture(0, { type: 'constant', vector: [0, -1, 0] });
  try {
    for (let x = 0; x <= 3; x++) for (let z = 0; z <= 3; z++) liquid.addLiquid([x, 0, z], 0.5);
    for (const y of [1, 2, 3]) liquid.addLiquid([1, y, 1], 0.2);
    for (let step = 6; step <= 29; step++) {
      const x = step / 10;
      const surfaces = verticalCrossings(liquid, x, 1.27, 0.025);
      expect(surfaces).toHaveLength(1);
    }
  } finally {
    liquid.dispose({ discard: true });
    world.dispose();
  }
});

test('waterfall joins do not project through a solid wall into a separate pool', () => {
  const { world, liquid } = fixture(0, { type: 'constant', vector: [0, -1, 0] });
  try {
    for (let y = 0; y <= 3; y++) for (let z = 0; z <= 3; z++) world.addSolid([2, y, z], 1, 255);
    for (let z = 0; z <= 3; z++) {
      liquid.addLiquid([1, 0, z], 0.5);
      liquid.addLiquid([3, 0, z], 0.5);
    }
    const before = verticalCrossings(liquid, 3.2, 1.57, 0.025);
    expect(before).toHaveLength(1);
    for (const y of [1, 2, 3]) liquid.addLiquid([1, y, 1], 0.2);
    const after = verticalCrossings(liquid, 3.2, 1.57, 0.025);
    expect(after).toHaveLength(1);
    expect(after[0]).toBeCloseTo(before[0]!, 3);
  } finally {
    liquid.dispose({ discard: true });
    world.dispose();
  }
});

test('falling water meets a pool continuously across chunk boundaries', () => {
  const { world, liquid } = fixture(0, { type: 'constant', vector: [0, -1, 0] });
  try {
    for (let x = 2; x <= 5; x++) for (let z = 0; z <= 3; z++) liquid.addLiquid([x, 0, z], 0.5);
    for (const y of [1, 2, 3]) liquid.addLiquid([3, y, 1], 0.2);
    for (const x of [3.1, 3.6, 4.1, 4.4, 4.6, 4.9, 5.1]) {
      const surfaces = verticalCrossings(liquid, x, 1.27, 0.025);
      expect(surfaces).toHaveLength(1);
    }
    for (const y of [1, 2, 3]) liquid.removeLiquid([3, y, 1], 0.2);
    const drained = verticalCrossings(liquid, 3.6, 1.27, 0.025);
    expect(drained).toHaveLength(1);
    expect(drained[0]).toBeCloseTo(0.5, 3);
  } finally {
    liquid.dispose({ discard: true });
    world.dispose();
  }
});

test('a connected pool and wall film form a rounded concave transition', () => {
  const { world, liquid } = fixture(0, { type: 'constant', vector: [0, -1, 0] });
  try {
    for (let z = 0; z <= 5; z++) {
      for (let y = 0; y <= 3; y++) world.addSolid([3, y, z], 1, 255);
      for (let x = 0; x <= 2; x++) liquid.addLiquid([x, 0, z], 0.5);
      for (let y = 1; y <= 3; y++) liquid.addLiquid([2, y, z], 0.2);
    }
    const points = [0.75, 1.25, 1.75, 2.25, 2.65, 2.75, 2.9].map((x) => {
      const hits = verticalCrossings(liquid, x, 1.57, 0.025);
      expect(hits).toHaveLength(1);
      return hits[0]!;
    });
    expect(points[0]).toBeCloseTo(0.5, 1);
    for (let i = 1; i < points.length; i++) {
      expect(points[i]!).toBeGreaterThanOrEqual(points[i - 1]!);
    }
    expect(points[4]).toBeGreaterThan(0.7);
    expect(points[5]).toBeLessThan(1.5);
    expect(points[points.length - 1]).toBeGreaterThan(3);
    const options = { surfaceThreshold: 0.025 };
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
