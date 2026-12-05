import { describe, expect, test } from 'bun:test';
import { createBunTransport } from '@galfus/transport-bun';
import { attachPhysics3D, createRuntime } from '../src/index';

const native = process.env.GALFUS_TEST_NATIVE_PHYSICS === '1' ? describe : describe.skip;

native('dynamic geometry physics integration', () => {
  test('syncs edited, removed, and restored collision meshes', async () => {
    const runtime = createRuntime(createBunTransport({ headless: true }));
    try {
      const realm = runtime.createRealm3D();
      const physics = await attachPhysics3D(runtime, realm, { gravity: [0, -9.81, 0] });
      const surface = (height: number) => ({
        positions: new Float32Array([-5, height, -5, 5, height, -5, 0, height, 5]),
        indices: new Uint32Array([0, 2, 1])
      });
      const geometryId = realm.createGeometry(surface(0)).geometryId;
      const ground = realm.createSpatialNode();
      const colliderId = realm.addCollider(ground, { type: 'triMesh', geometryId });
      physics.addRigidBody(ground, { type: 'fixed' });
      const ball = realm.createSpatialNode({ position: [0, 3, 0] });
      realm.addCollider(ball, { type: 'sphere', radius: 0.5 });
      physics.addRigidBody(ball, { type: 'dynamic', restitution: 0 });
      realm.flush();
      for (let i = 0; i < 180; i++) physics.step(1 / 60);
      realm.updateGeometry(geometryId, surface(-2));
      realm.flush();
      const hit = realm
        .raycast([0, -0.5, 0], [0, -1, 0], 5)
        .find((item) => item.colliderId === colliderId);
      expect(hit?.distance).toBeCloseTo(1.5, 2);
      for (let i = 0; i < 180; i++) physics.step(1 / 60);
      const model = realm.world.getComponent<any>(ball, 'Model3D');
      expect(model.localMatrix[13]).toBeGreaterThan(-1.7);
      expect(model.localMatrix[13]).toBeLessThan(-1.3);
      realm.updateGeometry(geometryId, { ...surface(-3), topology: 1 });
      expect(() => realm.flush()).toThrow();
      expect(
        realm.raycast([0, -0.5, 0], [0, -1, 0], 5).find((item) => item.colliderId === colliderId)
          ?.distance
      ).toBeCloseTo(1.5, 2);
      realm.updateGeometry(geometryId, { ...surface(-3), indices: new Uint32Array() });
      realm.flush();
      expect(
        realm.raycast([0, -0.5, 0], [0, -1, 0], 5).some((item) => item.colliderId === colliderId)
      ).toBe(false);
      realm.updateGeometry(geometryId, surface(-3));
      realm.flush();
      expect(
        realm.raycast([0, -0.5, 0], [0, -1, 0], 5).find((item) => item.colliderId === colliderId)
          ?.distance
      ).toBeCloseTo(2.5, 2);
    } finally {
      runtime.dispose();
    }
  });
});
