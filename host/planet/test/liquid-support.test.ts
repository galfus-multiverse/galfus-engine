import { expect, test } from 'bun:test';
import {
  buildLiquidMesh,
  buildPlanetMesh,
  createFlatGenerator,
  LiquidSimulation,
  MaterialRegistry,
  VoxelWorld
} from '../src';
import type { LiquidGravity, VoxelCoord } from '../src';
import { createLiquidSupport } from '../src/liquid-support';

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
function fixture(height: number, gravity: LiquidGravity) {
  const world = new VoxelWorld({
    materials,
    generator: createFlatGenerator({ materialId: 1, height, compactionDepth: 1 }),
    chunkSize: 4,
    maxChunks: 16
  });
  const liquid = new LiquidSimulation(world, { stepSeconds: 0.1, gravity });
  return { world, liquid };
}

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
function bounds(
  liquid: LiquidSimulation,
  regions: readonly VoxelCoord[],
  axis: number,
  surfaceSupport = true
) {
  const points: number[] = [];
  for (const region of regions) {
    const mesh = buildLiquidMesh(liquid, region, {
      connectivity: 0,
      surfaceSupport,
      solidMeshOptions: { connectivity: 0 },
      simplifyTolerance: 0
    });
    for (let i = axis; i < mesh.positions.length; i += 3)
      points.push(mesh.positions[i]! + region[axis]! * 4);
  }
  expect(points.length).toBeGreaterThan(0);
  return [Math.min(...points), Math.max(...points)] as const;
}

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

function boundaryVertices(
  mesh: ReturnType<typeof buildLiquidMesh>,
  plane: number,
  axis = 0,
  includeNormals = false
): string[] {
  const points = new Set<string>();
  const u = (axis + 1) % 3;
  const v = (axis + 2) % 3;
  for (let i = 0; i < mesh.positions.length; i += 3) {
    if (Math.abs(mesh.positions[i + axis]! - plane) > 1e-5) continue;
    points.add(
      [
        mesh.positions[i + u]!,
        mesh.positions[i + v]!,
        ...(includeNormals ? mesh.normals.subarray(i, i + 3) : [])
      ]
        .map((v) => (Math.abs(v) < 0.000005 ? 0 : v).toFixed(5))
        .join(',')
    );
  }
  return [...points].sort();
}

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

/** Sorted and deduplicated intersections along one coordinate axis. */
function rayCrossings(
  mesh: ReturnType<typeof buildLiquidMesh>,
  axis: number,
  uPoint: number,
  vPoint: number
): number[] {
  const uAxis = (axis + 1) % 3,
    vAxis = (axis + 2) % 3;
  const { positions: p, indices } = mesh;
  const hits: number[] = [];
  for (let i = 0; i < indices.length; i += 3) {
    const a = indices[i]! * 3,
      b = indices[i + 1]! * 3,
      c = indices[i + 2]! * 3;
    const au = p[a + uAxis]!,
      av = p[a + vAxis]!,
      bu = p[b + uAxis]!,
      bv = p[b + vAxis]!,
      cu = p[c + uAxis]!,
      cv = p[c + vAxis]!;
    const determinant = (bv - cv) * (au - cu) + (cu - bu) * (av - cv);
    if (Math.abs(determinant) < 1e-9) continue;
    const u = ((bv - cv) * (uPoint - cu) + (cu - bu) * (vPoint - cv)) / determinant;
    const v = ((cv - av) * (uPoint - cu) + (au - cu) * (vPoint - cv)) / determinant;
    const w = 1 - u - v;
    if (u >= -1e-6 && v >= -1e-6 && w >= -1e-6)
      hits.push(p[a + axis]! * u + p[b + axis]! * v + p[c + axis]! * w);
  }
  hits.sort((a, b) => a - b);
  return hits.filter((height, index) => index === 0 || height - hits[index - 1]! > 1e-4);
}

function verticalCrossings(
  liquid: LiquidSimulation,
  x: number,
  z: number,
  surfaceThreshold = 0.05,
  options: Parameters<typeof buildLiquidMesh>[2] = { smoothing: 0.5, connectivity: 0.75 }
): number[] {
  const regionX = Math.floor((x - 0.5) / 4),
    regionZ = Math.floor((z - 0.5) / 4);
  return [-1, 0].flatMap((regionY) => {
    const mesh = buildLiquidMesh(liquid, [regionX, regionY, regionZ], {
      ...options,
      surfaceThreshold
    });
    return rayCrossings(mesh, 1, z - regionZ * 4, x - regionX * 4).map(
      (height) => height + regionY * 4
    );
  });
}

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
