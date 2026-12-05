import { describe, expect, test } from 'bun:test';
import { buildEditableRegion } from '../src/realm3d/editable-mesh-scene';

describe('editable mesh demo regions', () => {
  test('keep shared positions and normals continuous across the edited boundary', () => {
    for (const depth of [-3, -1.2, 0, 2]) {
      const left = buildEditableRegion(0, depth);
      const right = buildEditableRegion(1, depth);
      const side = Math.sqrt(left.positions.length / 3);
      for (let row = 0; row < side; row++) {
        const leftIndex = row * side + side - 1;
        const rightIndex = row * side;
        expect(left.positions[leftIndex * 3]! - 6).toBeCloseTo(right.positions[rightIndex * 3]!, 6);
        for (const component of [1, 2]) {
          expect(left.positions[leftIndex * 3 + component]).toBeCloseTo(
            right.positions[rightIndex * 3 + component]!,
            6
          );
        }
        for (const component of [0, 1, 2]) {
          expect(left.normals[leftIndex * 3 + component]).toBeCloseTo(
            right.normals[rightIndex * 3 + component]!,
            6
          );
        }
      }
      expect(Math.max(...left.indices)).toBeLessThan(left.positions.length / 3);
      expect(Math.max(...right.indices)).toBeLessThan(right.positions.length / 3);
    }
  });
});
