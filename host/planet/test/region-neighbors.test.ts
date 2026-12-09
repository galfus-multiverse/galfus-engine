import { expect, test } from 'bun:test';
import {
  adjacentOccupiedMask,
  neighborCellIndices,
  occupiedFaceMask,
  positiveRegionNeighbors
} from '../src/region-neighbors';
import type { VoxelCoord } from '../src';

test('positive region neighbors map each cell face to the adjacent world cell or a closed boundary', () => {
  const regions: VoxelCoord[] = [
    [-1, -1, -1],
    [0, -1, -1],
    [-1, 0, -1],
    [-1, -1, 0],
    [0, 0, 0]
  ];
  const regionMap = new Map(regions.map((coord, i) => [coord.join(','), i]));
  const neighbors = positiveRegionNeighbors(regions);
  for (const size of [1, 2, 3, 8]) {
    const count = size ** 3,
      strides = [1, size, size * size];
    for (let r = 0; r < regions.length; r++)
      for (let i = 0; i < count; i++) {
        const local = [i % size, Math.floor(i / size) % size, Math.floor(i / (size * size))];
        const position = local.map((value, axis) => regions[r]![axis]! * size + value);
        for (let axis = 0; axis < 3; axis++) {
          const stride = strides[axis]!;
          let index = r * count + i + stride;
          if (local[axis] === size - 1) {
            const next = neighbors[r * 3 + axis]!;
            index = next < 0 ? -1 : next * count + i - (size - 1) * stride;
          }
          const target = [...position];
          target[axis]!++;
          const region = target.map((value) => Math.floor(value / size));
          const expectedRegion = regionMap.get(region.join(','));
          if (expectedRegion === undefined) {
            expect(index).toBe(-1);
            continue;
          }
          const expectedLocal = target.map((value, a) => value - region[a]! * size);
          const expectedIndex =
            expectedRegion * count +
            expectedLocal[0]! +
            size * (expectedLocal[1]! + size * expectedLocal[2]!);
          expect(index).toBe(expectedIndex);
        }
      }
  }
});

test('sparse neighbors and face owners match dense masks in any lease order', () => {
  const regions: VoxelCoord[] = [
    [0, 0, 0],
    [-1, 0, 0],
    [0, 1, 0],
    [0, 0, -1]
  ];
  const positive = positiveRegionNeighbors(regions);
  for (const size of [1, 2, 4, 8]) {
    const count = size ** 3,
      wet = new Float64Array(count * regions.length);
    const occupied: number[] = [];
    for (let i = 0; i < wet.length; i++)
      if (i % 11 === 0) {
        wet[i] = 1;
        occupied.push(i);
      }
    const expected = adjacentOccupiedMask(size, regions, positive, wet);
    const sparse = neighborCellIndices(size, regions, positive, occupied, false);
    expect(sparse).toEqual([...expected.keys()].filter((i) => !!expected[i]));
    const denseFaces = occupiedFaceMask(size, regions, positive, wet);
    expect(occupiedFaceMask(size, regions, positive, wet, undefined, occupied)).toEqual(denseFaces);
    const owners = neighborCellIndices(size, regions, positive, occupied);
    expect(
      [...denseFaces.keys()].filter((i) => !!denseFaces[i]).every((i) => owners.includes(i))
    ).toBe(true);
  }
});

test('adjacent mask identifies cells touching liquid without crossing closed boundaries', () => {
  const regions: VoxelCoord[] = [
    [-1, 0, 0],
    [0, 0, 0],
    [0, 1, 0]
  ];
  const lookup = new Map(regions.map((p, i) => [p.join(','), i]));
  for (const size of [1, 2, 3, 4]) {
    const count = size ** 3,
      wet = new Float64Array(count * regions.length);
    for (let i = 0; i < wet.length; i++) if (i % 7 === 0) wet[i] = 1;
    const mask = adjacentOccupiedMask(size, regions, positiveRegionNeighbors(regions), wet);
    for (let r = 0; r < regions.length; r++)
      for (let i = 0; i < count; i++) {
        const local = [i % size, Math.floor(i / size) % size, Math.floor(i / (size * size))];
        const position = local.map((value, axis) => regions[r]![axis]! * size + value);
        let adjacent = false;
        for (let axis = 0; axis < 3; axis++)
          for (const direction of [-1, 1]) {
            const neighbor = [...position];
            neighbor[axis]! += direction;
            const region = neighbor.map((value) => Math.floor(value / size));
            const nr = lookup.get(region.join(','));
            if (nr === undefined) continue;
            const p = neighbor.map((value, a) => value - region[a]! * size);
            if (wet[nr * count + p[0]! + size * (p[1]! + size * p[2]!)]) adjacent = true;
          }
        expect(!!mask[r * count + i]).toBe(adjacent);
      }
  }
});

test('occupied face mask includes exactly the faces adjacent to free or pore liquid', () => {
  const regions: VoxelCoord[] = [
    [-1, 0, 0],
    [0, 0, 0],
    [-1, 1, 0],
    [0, 0, 1]
  ];
  const positive = positiveRegionNeighbors(regions);
  for (const size of [1, 2, 3, 4]) {
    const count = size ** 3,
      first = new Float64Array(count * regions.length),
      second = first.slice();
    for (let i = 0; i < first.length; i++) {
      if (i % 7 === 0) first[i] = 0.5;
      if (i % 11 === 0) second[i] = 0.1;
    }
    const mask = occupiedFaceMask(size, regions, positive, first, second);
    const strides = [1, size, size * size];
    for (let r = 0; r < regions.length; r++)
      for (let i = 0; i < count; i++) {
        const coords = [i % size, Math.floor(i / size) % size, Math.floor(i / (size * size))];
        const a = r * count + i;
        for (let axis = 0; axis < 3; axis++) {
          const stride = strides[axis]!;
          let b = a + stride;
          if (coords[axis] === size - 1) {
            const nr = positive[r * 3 + axis]!;
            if (nr < 0) continue;
            b = nr * count + i - (size - 1) * stride;
          }
          const occupied = !!(first[a] || second[a] || first[b] || second[b]);
          expect(!!(mask[a]! & (1 << axis))).toBe(occupied);
        }
      }
  }
});
