import type { LiquidMeshOptions, PlanetMesh, PlanetMeshOptions } from '@galfus/planet';

export const ASTEROID_TERRAIN_MESH = { smoothing: 1, connectivity: 1 } satisfies PlanetMeshOptions;
export const ASTEROID_LIQUID_MESH = {
  surfaceThreshold: 0.012,
  smoothing: 1,
  connectivity: 1,
  solidMeshOptions: ASTEROID_TERRAIN_MESH
} satisfies LiquidMeshOptions;

export const rockColor = [0.25, 0.32, 0.4, 1] as const;
export const mineralColor = [0.85, 0.3, 0.08, 1] as const;
export const asteroidColor = (id: number) => (id === 2 ? mineralColor : rockColor);

/** The mesher emits independent triangle vertices, so each triangle can own its normal and color. */
export function facetedAsteroidMesh(mesh: PlanetMesh): PlanetMesh {
  const normals = mesh.normals.slice(),
    colors = mesh.colors.slice();
  for (let i = 0; i < mesh.indices.length; i += 3) {
    const a = mesh.indices[i]!,
      b = mesh.indices[i + 1]!,
      c = mesh.indices[i + 2]!;
    const p = mesh.positions;
    const ux = p[b * 3]! - p[a * 3]!,
      uy = p[b * 3 + 1]! - p[a * 3 + 1]!,
      uz = p[b * 3 + 2]! - p[a * 3 + 2]!;
    const vx = p[c * 3]! - p[a * 3]!,
      vy = p[c * 3 + 1]! - p[a * 3 + 1]!,
      vz = p[c * 3 + 2]! - p[a * 3 + 2]!;
    const nx = uy * vz - uz * vy,
      ny = uz * vx - ux * vz,
      nz = ux * vy - uy * vx;
    const length = Math.hypot(nx, ny, nz);
    const normal = length > 0 ? [nx / length, ny / length, nz / length] : [0, 1, 0];
    // Two materials are used by this demo; majority vote keeps boundaries discrete.
    const mineralVertices = [a, b, c].filter(
      (vertex) => mesh.colors[vertex * 4] === Math.fround(mineralColor[0])
    ).length;
    const color = mineralVertices >= 2 ? mineralColor : rockColor;
    for (const vertex of [a, b, c]) {
      normals.set(normal, vertex * 3);
      colors.set(color, vertex * 4);
    }
  }
  return { ...mesh, normals, colors };
}
