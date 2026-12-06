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

/** Mark positive faces touching at least one initially occupied cell. */
export function occupiedFaceMask(
  size: number,
  regions: readonly VoxelCoord[],
  positive: Int32Array,
  first: Float64Array,
  second?: Float64Array
): Uint8Array {
  const count = size ** 3,
    total = count * regions.length,
    strides = [1, size, size * size];
  const negative = new Int32Array(positive.length).fill(-1);
  for (let r = 0; r < regions.length; r++)
    for (let axis = 0; axis < 3; axis++) {
      const next = positive[r * 3 + axis]!;
      if (next >= 0) negative[next * 3 + axis] = r;
    }
  const mask = new Uint8Array(total);
  for (let a = 0; a < total; a++) {
    if (!first[a] && !second?.[a]) continue;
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
  }
  return mask;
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
  const negative = new Int32Array(positive.length).fill(-1);
  for (let r = 0; r < regions.length; r++)
    for (let axis = 0; axis < 3; axis++) {
      const next = positive[r * 3 + axis]!;
      if (next >= 0) negative[next * 3 + axis] = r;
    }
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
