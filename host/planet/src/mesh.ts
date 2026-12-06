import type { VoxelCoord } from './types';
import { VoxelWorld } from './world';

export interface PlanetMesh {
  readonly positions: Float32Array;
  readonly normals: Float32Array;
  readonly colors: Float32Array;
  readonly indices: Uint32Array;
  /** World revision at the time the mesh was generated. */
  readonly revision: number;
}

export type MaterialColor = (materialId: number) => readonly [number, number, number, number];
export interface PlanetMeshOptions {
  /** Optional density filter strength from 0 to 1; does not mutate voxel state. */
  readonly smoothing?: number;
}
export interface ScalarSample {
  readonly value: number;
  readonly materialId: number;
}
type Vec = [number, number, number];
type Point = { position: Vec; normal: Vec; materialId: number };
const corners: Vec[] = [
  [0, 0, 0],
  [1, 0, 0],
  [1, 1, 0],
  [0, 1, 0],
  [0, 0, 1],
  [1, 0, 1],
  [1, 1, 1],
  [0, 1, 1]
];
const tetrahedra = [
  [0, 5, 1, 6],
  [0, 1, 2, 6],
  [0, 2, 3, 6],
  [0, 3, 7, 6],
  [0, 7, 4, 6],
  [0, 4, 5, 6]
];
const edges = [
  [0, 1],
  [0, 2],
  [0, 3],
  [1, 2],
  [1, 3],
  [2, 3]
];
const cross = (a: Vec, b: Vec): Vec => [
  a[1] * b[2] - a[2] * b[1],
  a[2] * b[0] - a[0] * b[2],
  a[0] * b[1] - a[1] * b[0]
];
const subtract = (a: Vec, b: Vec): Vec => [a[0] - b[0], a[1] - b[1], a[2] - b[2]];
const dot = (a: Vec, b: Vec) => a[0] * b[0] + a[1] * b[1] + a[2] * b[2];
function normalize(v: Vec, fallback: Vec): Vec {
  const length = Math.hypot(...v);
  return length > 1e-12 ? [v[0] / length, v[1] / length, v[2] / length] : fallback;
}

/** Reconstruct a chunk surface with consistent tetrahedral subdivision and a two-cell sampling halo. */
export function buildPlanetMesh(
  world: VoxelWorld,
  coord: VoxelCoord,
  color: MaterialColor = () => [1, 1, 1, 1],
  options: PlanetMeshOptions = {}
): PlanetMesh {
  const smoothing = options.smoothing ?? 0;
  if (!Number.isFinite(smoothing) || smoothing < 0 || smoothing > 1)
    throw new RangeError('Mesh smoothing must be between 0 and 1');
  const offsets: readonly VoxelCoord[] = [
    [-1, 0, 0],
    [1, 0, 0],
    [0, -1, 0],
    [0, 1, 0],
    [0, 0, -1],
    [0, 0, 1]
  ];
  return buildScalarMesh(
    world,
    coord,
    (position) => {
      const cell = world.sampleCell(position);
      if (!smoothing) return { value: cell.occupancy, materialId: cell.materialId };
      let weighted = cell.occupancy * 4;
      let materialId = cell.materialId;
      for (const [x, y, z] of offsets) {
        const neighbor = world.sampleCell([position[0] + x, position[1] + y, position[2] + z]);
        weighted += neighbor.occupancy;
        if (!materialId && neighbor.occupancy) materialId = neighbor.materialId;
      }
      return { value: cell.occupancy * (1 - smoothing) + (weighted / 10) * smoothing, materialId };
    },
    127.5,
    color
  );
}

/** @internal Build a cell-centered scalar field using a shared chunk and halo convention. */
export function buildScalarMesh(
  world: VoxelWorld,
  coord: VoxelCoord,
  field: (position: VoxelCoord) => ScalarSample,
  iso: number,
  color: MaterialColor = () => [1, 1, 1, 1]
): PlanetMesh {
  const revision = world.revision;
  const subdivisions = 2;
  const chunkSize = world.chunkSize;
  const size = chunkSize * subdivisions;
  if (
    coord.length !== 3 ||
    coord.some(
      (n) =>
        !Number.isSafeInteger(n) ||
        !Number.isSafeInteger(n * chunkSize - 1) ||
        !Number.isSafeInteger(n * chunkSize + chunkSize + 1)
    )
  )
    throw new RangeError('Invalid chunk coordinate or halo');
  const side = size + 3;
  if (side ** 3 > 4_194_304) throw new RangeError('Mesh sample limit exceeded; reduce chunk size');
  const samples: ScalarSample[] = new Array(side ** 3);
  const lookup = (x: number, y: number, z: number) => x + 1 + side * (y + 1 + side * (z + 1));
  const baseSamples = new Map<string, ScalarSample>();
  const sampleField = (x: number, y: number, z: number): ScalarSample => {
    const position: VoxelCoord = [
      coord[0] * chunkSize + x,
      coord[1] * chunkSize + y,
      coord[2] * chunkSize + z
    ];
    const key = position.join(',');
    let result = baseSamples.get(key);
    if (!result) {
      result = field(position);
      baseSamples.set(key, result);
    }
    return result;
  };
  for (let z = -1; z <= size + 1; z++)
    for (let y = -1; y <= size + 1; y++)
      for (let x = -1; x <= size + 1; x++) {
        const px = x / subdivisions,
          py = y / subdivisions,
          pz = z / subdivisions;
        const bx = Math.floor(px),
          by = Math.floor(py),
          bz = Math.floor(pz);
        const fx = px - bx,
          fy = py - by,
          fz = pz - bz;
        let value = 0,
          materialId = 0,
          best = -Infinity;
        for (let dz = 0; dz < 2; dz++)
          for (let dy = 0; dy < 2; dy++)
            for (let dx = 0; dx < 2; dx++) {
              const weight = (dx ? fx : 1 - fx) * (dy ? fy : 1 - fy) * (dz ? fz : 1 - fz);
              if (!weight) continue;
              const point = sampleField(bx + dx, by + dy, bz + dz);
              value += point.value * weight;
              const score = point.value * weight;
              if (point.materialId && score > best) {
                best = score;
                materialId = point.materialId;
              }
            }
        samples[lookup(x, y, z)] = { value, materialId };
      }
  const sample = (p: Vec) => samples[lookup(...p)]!;
  const gradient = ([x, y, z]: Vec): Vec => [
    sample([x - 1, y, z]).value - sample([x + 1, y, z]).value,
    sample([x, y - 1, z]).value - sample([x, y + 1, z]).value,
    sample([x, y, z - 1]).value - sample([x, y, z + 1]).value
  ];
  const positions: number[] = [],
    normals: number[] = [],
    colors: number[] = [],
    indices: number[] = [];
  const emit = (a: Point, b: Point, c: Point) => {
    const face = cross(subtract(b.position, a.position), subtract(c.position, a.position));
    if (dot(face, face) < 1e-20) return;
    const direction: Vec = [
      a.normal[0] + b.normal[0] + c.normal[0],
      a.normal[1] + b.normal[1] + c.normal[1],
      a.normal[2] + b.normal[2] + c.normal[2]
    ];
    if (dot(face, direction) < 0) [b, c] = [c, b];
    for (const point of [a, b, c]) {
      indices.push(positions.length / 3);
      positions.push(...point.position);
      normals.push(...point.normal);
      const rgba = color(point.materialId);
      if (rgba.length !== 4 || !rgba.every(Number.isFinite))
        throw new Error('Material color must contain four finite values');
      colors.push(...rgba);
    }
  };
  for (let z = 0; z < size; z++)
    for (let y = 0; y < size; y++)
      for (let x = 0; x < size; x++) {
        const ps = corners.map(([dx, dy, dz]): Vec => [x + dx, y + dy, z + dz]);
        const values = ps.map((p) => sample(p).value);
        if (values.every((v) => v < iso) || values.every((v) => v >= iso)) continue;
        for (const tet of tetrahedra) {
          const polygon: Point[] = [];
          for (const [ea, eb] of edges) {
            const a = tet[ea!]!,
              b = tet[eb!]!,
              va = values[a]!,
              vb = values[b]!;
            if (va >= iso === vb >= iso) continue;
            const pa = ps[a]!,
              pb = ps[b]!;
            const t = (iso - va) / (vb - va);
            const ga = gradient(pa),
              gb = gradient(pb);
            const fallback = normalize(va > vb ? subtract(pb, pa) : subtract(pa, pb), [0, 1, 0]);
            const normal = normalize(
              [
                ga[0] + t * (gb[0] - ga[0]),
                ga[1] + t * (gb[1] - ga[1]),
                ga[2] + t * (gb[2] - ga[2])
              ],
              fallback
            );
            polygon.push({
              position: [
                ((pa[0] + t * (pb[0] - pa[0])) / subdivisions + 0.5) * world.cellSize,
                ((pa[1] + t * (pb[1] - pa[1])) / subdivisions + 0.5) * world.cellSize,
                ((pa[2] + t * (pb[2] - pa[2])) / subdivisions + 0.5) * world.cellSize
              ],
              normal,
              materialId: sample(va >= iso ? pa : pb).materialId
            });
          }
          if (polygon.length < 3) continue;
          if (polygon.length === 4) {
            const center: Vec = [0, 0, 0];
            for (const p of polygon) for (let i = 0; i < 3; i++) center[i]! += p.position[i]! / 4;
            const axis = normalize(subtract(polygon[0]!.position, center), [1, 0, 0]);
            const normal = normalize(
              cross(subtract(polygon[1]!.position, center), axis),
              [0, 1, 0]
            );
            const perpendicular = cross(normal, axis);
            polygon.sort(
              (a, b) =>
                Math.atan2(
                  dot(subtract(a.position, center), perpendicular),
                  dot(subtract(a.position, center), axis)
                ) -
                Math.atan2(
                  dot(subtract(b.position, center), perpendicular),
                  dot(subtract(b.position, center), axis)
                )
            );
          }
          emit(polygon[0]!, polygon[1]!, polygon[2]!);
          if (polygon.length === 4) emit(polygon[0]!, polygon[2]!, polygon[3]!);
        }
      }
  return {
    positions: new Float32Array(positions),
    normals: new Float32Array(normals),
    colors: new Float32Array(colors),
    indices: new Uint32Array(indices),
    revision
  };
}
