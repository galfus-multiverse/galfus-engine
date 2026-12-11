import type { VoxelCoord } from './types';

/** Positive-face neighboring leased region indices; -1 denotes a closed boundary. */
export function positiveRegionNeighbors(regions: readonly VoxelCoord[]): Int32Array {
  const lookup = new Map(regions.map((coord, index) => [coord.join(','), index]));
  const result = new Int32Array(regions.length * 3).fill(-1);
  for (let r = 0; r < regions.length; r++) {
    const coord = regions[r]!;
    for (let axis = 0; axis < 3; axis++) {
      const next: [number, number, number] = [coord[0], coord[1], coord[2]];
      next[axis]!++;
      result[r * 3 + axis] = lookup.get(next.join(',')) ?? -1;
    }
  }
  return result;
}

/** Negative-face counterparts of the same leased region links. */
export function negativeRegionNeighbors(positive: Int32Array): Int32Array {
  const negative = new Int32Array(positive.length).fill(-1);
  for (let face = 0; face < positive.length; face++) {
    const next = positive[face]!;
    if (next >= 0) negative[next * 3 + (face % 3)] = Math.floor(face / 3);
  }
  return negative;
}

/** Mark positive faces touching at least one initially occupied cell. */
export function occupiedFaceMask(
  size: number,
  regions: readonly VoxelCoord[],
  positive: Int32Array,
  first: Float64Array,
  second?: Float64Array,
  occupied?: readonly number[]
): Uint8Array {
  const count = size ** 3,
    total = count * regions.length,
    strides = [1, size, size * size];
  const negative = negativeRegionNeighbors(positive);
  const mask = new Uint8Array(total);
  const mark = (a: number) => {
    if (!first[a] && !second?.[a]) return;
    mask[a]! |= 7;
    const r = Math.floor(a / count),
      localIndex = a % count;
    const x = localIndex % size,
      y = Math.floor(localIndex / size) % size,
      z = Math.floor(localIndex / (size * size));
    for (let axis = 0; axis < 3; axis++) {
      const local = axis === 0 ? x : axis === 1 ? y : z,
        stride = strides[axis]!;
      let prior = a - stride;
      if (local === 0) {
        const nr = negative[r * 3 + axis]!;
        if (nr < 0) continue;
        prior = nr * count + localIndex + (size - 1) * stride;
      }
      mask[prior]! |= 1 << axis;
    }
  };
  if (occupied) for (const a of occupied) mark(a);
  else for (let a = 0; a < total; a++) mark(a);
  return mask;
}

/** Occupied cells and their face neighbors, in canonical region/local order. */
export function neighborCellIndices(
  size: number,
  regions: readonly VoxelCoord[],
  positive: Int32Array,
  occupied: readonly number[],
  includeOccupied = true
): number[] {
  const count = size ** 3,
    strides = [1, size, size * size];
  const negative = new Int32Array(regions.length * 3).fill(-1);
  for (let r = 0; r < regions.length; r++)
    for (let axis = 0; axis < 3; axis++) {
      const next = positive[r * 3 + axis]!;
      if (next >= 0) negative[next * 3 + axis] = r;
    }
  const result = new Set<number>(includeOccupied ? occupied : []);
  for (const a of occupied) {
    const region = Math.floor(a / count),
      index = a % count;
    const local = [
      index % size,
      Math.floor(index / size) % size,
      Math.floor(index / (size * size))
    ];
    for (let axis = 0; axis < 3; axis++) {
      const stride = strides[axis]!;
      if (local[axis]! > 0) result.add(a - stride);
      else {
        const prior = negative[region * 3 + axis]!;
        if (prior >= 0) result.add(prior * count + index + (size - 1) * stride);
      }
      if (local[axis]! < size - 1) result.add(a + stride);
      else {
        const next = positive[region * 3 + axis]!;
        if (next >= 0) result.add(next * count + index - (size - 1) * stride);
      }
    }
  }
  return [...result].sort((a, b) => a - b);
}

/** Cells adjacent to occupied inputs, including across leased chunk borders. */
export function adjacentOccupiedMask(
  size: number,
  regions: readonly VoxelCoord[],
  positive: Int32Array,
  occupied: Float64Array
): Uint8Array {
  const count = size ** 3,
    total = count * regions.length,
    strides = [1, size, size * size];
  const negative = negativeRegionNeighbors(positive);
  const mask = new Uint8Array(total);
  for (let a = 0; a < total; a++) {
    if (!occupied[a]) continue;
    const r = Math.floor(a / count),
      index = a % count;
    const x = index % size,
      y = Math.floor(index / size) % size,
      z = Math.floor(index / (size * size));
    for (let axis = 0; axis < 3; axis++) {
      const local = axis === 0 ? x : axis === 1 ? y : z,
        stride = strides[axis]!;
      if (local > 0) mask[a - stride] = 1;
      else {
        const nr = negative[r * 3 + axis]!;
        if (nr >= 0) mask[nr * count + index + (size - 1) * stride] = 1;
      }
      if (local < size - 1) mask[a + stride] = 1;
      else {
        const nr = positive[r * 3 + axis]!;
        if (nr >= 0) mask[nr * count + index - (size - 1) * stride] = 1;
      }
    }
  }
  return mask;
}
