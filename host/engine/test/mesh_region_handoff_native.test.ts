import { describe, expect, test } from 'bun:test';
import { createBunTransport } from '@galfus/transport-bun';
import { runMeshRegionHandoff } from './fixtures/mesh-region-handoff';

const native = process.env.GALFUS_TEST_NATIVE_PHYSICS === '1' ? describe : describe.skip;
native('mesh region handoff', () => {
  test('edits and reloads adjacent collidable regions under host-defined radial force', () => {
    const transport = createBunTransport({ headless: true });
    try {
      const result = runMeshRegionHandoff(transport.engine);
      expect(result.geometryCount).toBe(2);
      expect(result.editedDistances[0]).toBeCloseTo(result.editedDistances[1], 3);
    } finally {
      transport.dispose();
    }
  });
});
