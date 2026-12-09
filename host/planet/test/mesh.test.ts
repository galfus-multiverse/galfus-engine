import { describe, expect, test } from 'bun:test';
import {
  buildPlanetMesh,
  createFlatGenerator,
  createSphereGenerator,
  MaterialRegistry,
  VoxelWorld
} from '../src';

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
function world(height: number) {
  return new VoxelWorld({
    materials,
    generator: createFlatGenerator({ height, materialId: 1, compactionDepth: 10 }),
    chunkSize: 4,
    maxChunks: 16
  });
}

describe('planet surface meshing', () => {
  test('empty and full regions have no surface or extra chunk allocations', () => {
    const w = world(100);
    expect(buildPlanetMesh(w, [0, 0, 0]).indices.length).toBe(0);
    expect(buildPlanetMesh(w, [0, 30, 0]).indices.length).toBe(0);
    expect(w.residentChunks).toBe(0);
  });
  test('terrain reconstructs a refined surface and bounds its sample allocation', () => {
    const w = new VoxelWorld({
      materials,
      generator: createSphereGenerator({
        materialId: 1,
        center: [0, 0, 0],
        radius: 3,
        compactionDepth: 3
      }),
      chunkSize: 4,
      maxChunks: 8
    });
    const refined = buildPlanetMesh(w, [0, 0, 0]);
    expect(refined.indices.length).toBeGreaterThan(0);
    const large = new VoxelWorld({
      materials,
      generator: createFlatGenerator({ height: 0, materialId: 1, compactionDepth: 1 }),
      chunkSize: 128,
      maxChunks: 1
    });
    expect(() => buildPlanetMesh(large, [0, 0, 0])).toThrow('Mesh sample limit exceeded');
    expect(large.residentChunks).toBe(0);
  });
  test('flat surface has upward unit normals, winding and material colors', () => {
    const mesh = buildPlanetMesh(world(0), [0, -1, 0], () => [0.2, 0.4, 0.6, 1]);
    expect(mesh.indices.length).toBeGreaterThan(0);
    for (let i = 0; i < mesh.positions.length; i += 9) {
      const p = mesh.positions;
      const ab = [p[i + 3]! - p[i]!, p[i + 4]! - p[i + 1]!, p[i + 5]! - p[i + 2]!];
      const ac = [p[i + 6]! - p[i]!, p[i + 7]! - p[i + 1]!, p[i + 8]! - p[i + 2]!];
      expect(ab[2]! * ac[0]! - ab[0]! * ac[2]!).toBeGreaterThan(0);
      expect(mesh.normals[i + 1]).toBeCloseTo(1);
      expect(p[i + 1]).toBeCloseTo(4);
    }
    expect(mesh.colors[0]).toBeCloseTo(0.2);
  });
  test('adjacent chunks have matching boundary vertices and normals after edits', () => {
    const w = world(0);
    w.removeSolid([3, -1, 1], 255);
    w.removeSolid([4, -1, 1], 255);
    const a = buildPlanetMesh(w, [0, -1, 0]);
    const b = buildPlanetMesh(w, [1, -1, 0]);
    function edge(mesh: typeof a, x: number) {
      const values = new Set<string>();
      for (let i = 0; i < mesh.positions.length; i += 3)
        if (Math.abs(mesh.positions[i]! - x) < 1e-6) {
          const vals = [
            mesh.positions[i + 1]!,
            mesh.positions[i + 2]!,
            mesh.normals[i]!,
            mesh.normals[i + 1]!,
            mesh.normals[i + 2]!
          ];
          values.add(vals.map((v) => v.toFixed(5)).join(','));
        }
      return [...values].sort();
    }
    expect(edge(a, 4.5).length).toBeGreaterThan(0);
    expect(edge(a, 4.5)).toEqual(edge(b, 0.5));
  });
  test('optional density smoothing rounds the surface and matches across chunk boundaries', () => {
    const w = world(0);
    w.removeSolid([3, -1, 1], 255);
    w.removeSolid([4, -1, 1], 255);
    const original = buildPlanetMesh(w, [0, -1, 0]);
    const a = buildPlanetMesh(w, [0, -1, 0], undefined, { smoothing: 1 });
    const b = buildPlanetMesh(w, [1, -1, 0], undefined, { smoothing: 1 });
    expect(a.positions).not.toEqual(original.positions);
    expect(w.getCell([3, -1, 1]).occupancy).toBe(0);
    function edge(mesh: typeof a, x: number) {
      const vertices = new Set<string>();
      for (let i = 0; i < mesh.positions.length; i += 3) {
        if (Math.abs(mesh.positions[i]! - x) > 1e-6) continue;
        vertices.add(
          [
            mesh.positions[i + 1]!,
            mesh.positions[i + 2]!,
            mesh.normals[i]!,
            mesh.normals[i + 1]!,
            mesh.normals[i + 2]!
          ]
            .map((value) => value.toFixed(5))
            .join(',')
        );
      }
      return [...vertices].sort();
    }
    expect(edge(a, 4.5).length).toBeGreaterThan(0);
    expect(edge(a, 4.5)).toEqual(edge(b, 0.5));
    expect(() => buildPlanetMesh(w, [0, -1, 0], undefined, { smoothing: 2 })).toThrow();
  });
  test('excavated cavity and overhang generate internal surfaces', () => {
    const w = world(100);
    for (const x of [2, 3])
      for (const y of [2, 3]) for (const z of [2, 3]) w.removeSolid([x, y, z], 255);
    const mesh = buildPlanetMesh(w, [0, 0, 0]);
    expect(mesh.indices.length).toBeGreaterThan(0);
    expect(Math.min(...mesh.positions)).toBeGreaterThan(1);
    expect(Math.max(...mesh.positions)).toBeLessThan(5);
    for (let i = 0; i < mesh.normals.length; i += 3)
      expect(Math.hypot(mesh.normals[i]!, mesh.normals[i + 1]!, mesh.normals[i + 2]!)).toBeCloseTo(
        1
      );
  });
  test('closed sphere mesh approximates occupied cell volume', () => {
    const w = new VoxelWorld({
      materials,
      generator: createSphereGenerator({
        materialId: 1,
        center: [0, 0, 0],
        radius: 3,
        compactionDepth: 3
      }),
      chunkSize: 4,
      maxChunks: 8
    });
    let cellVolume = 0,
      signedVolume = 0;
    for (let z = -1; z <= 0; z++)
      for (let y = -1; y <= 0; y++)
        for (let x = -1; x <= 0; x++) {
          const chunk = w.getChunk([x, y, z]);
          for (const occupancy of chunk.occupancy) cellVolume += occupancy / 255;
          const mesh = buildPlanetMesh(w, [x, y, z]);
          for (let i = 0; i < mesh.positions.length; i += 9) {
            const p = mesh.positions;
            const ax = p[i]! + x * 4,
              ay = p[i + 1]! + y * 4,
              az = p[i + 2]! + z * 4;
            const bx = p[i + 3]! + x * 4,
              by = p[i + 4]! + y * 4,
              bz = p[i + 5]! + z * 4;
            const cx = p[i + 6]! + x * 4,
              cy = p[i + 7]! + y * 4,
              cz = p[i + 8]! + z * 4;
            signedVolume +=
              (ax * (by * cz - bz * cy) + ay * (bz * cx - bx * cz) + az * (bx * cy - by * cx)) / 6;
          }
        }
    expect(cellVolume).toBe(136);
    expect(Math.abs(Math.abs(signedVolume) - cellVolume) / cellVolume).toBeLessThan(0.25);
  });
});
