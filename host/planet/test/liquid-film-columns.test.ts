import { expect, test } from 'bun:test';
import { createFilmColumns } from '../src/liquid-film-columns';
import type { LiquidContact } from '../src/liquid-support';
import type { VoxelCoord } from '../src/types';

test('a wet cell behind an interrupted column belongs to a reachable contact', () => {
  const contacts = new Map<string, LiquidContact>([
    ['0,0,0', { x: 0, y: 0, z: 0, axis: 0, up: 1, floor: -0.5, amount: 0.6, wall: true }],
    ['1,-1,0', { x: 1, y: -1, z: 0, axis: 1, up: 1, floor: -1.5, amount: 0.5, wall: false }]
  ]);
  const amounts = new Map([
    ['0,0,0', 0.6],
    ['1,-1,0', 0.5],
    ['1,0,0', 0.4],
    ['2,0,0', 0.3],
    ['1,-1,1', 0.2],
    ['4,0,0', 0.5]
  ]);
  const normal = ({ axis }: LiquidContact): VoxelCoord => (axis === 0 ? [1, 0, 0] : [0, 1, 0]);
  const isAttached = createFilmColumns(
    0.05,
    (position) => amounts.get(position.join(',')) ?? 0,
    (position) => contacts.get(position.join(',')) ?? null,
    normal,
    (position) => position.join(',') === '1,-1,1'
  );

  expect(isAttached([2, 0, 0])).toBe(true);
  expect(isAttached([1, -1, 1])).toBe(true);
  expect(isAttached([4, 0, 0])).toBe(false);
});
