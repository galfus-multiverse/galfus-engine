import type { GalfusEngine } from '@galfus/transport-types';
import { Realm3D } from '../../src/realm3d/realm';
import type { Model3DComponent } from '../../src/realm3d/components';

function assert(condition: unknown, message: string): asserts condition {
  if (!condition) throw new Error(message);
}

/** Two adjacent synthetic mesh regions; heights are ordered by increasing X. */
function region(left: number, right: number) {
  const nx = left - right;
  const length = Math.hypot(nx, 2);
  return {
    positions: new Float32Array([0, left, -1, 2, right, -1, 0, left, 1, 2, right, 1]),
    normals: new Float32Array(
      Array(4)
        .fill([nx / length, 2 / length, 0])
        .flat()
    ),
    colors: new Float32Array(Array(4).fill([0.2, 0.6, 0.3, 1]).flat()),
    indices: new Uint32Array([0, 2, 1, 1, 2, 3])
  };
}

/** Runs the same host-level lifecycle against any initialized GalfusEngine transport. */
export function runMeshRegionHandoff(engine: GalfusEngine) {
  const realm = new Realm3D(371);
  realm.bindEngine(engine);
  const physics = realm.physics;
  physics.setGravity([0, 0, 0]);
  try {
    const materialId = realm.createMaterial({ baseColor: [1, 1, 1, 1] }).materialId;
    const initial = region(0, 0);
    const [a, b, c] = initial.indices;
    const positions = initial.positions;
    const ax = positions[b! * 3]! - positions[a! * 3]!;
    const az = positions[b! * 3 + 2]! - positions[a! * 3 + 2]!;
    const bx = positions[c! * 3]! - positions[a! * 3]!;
    const bz = positions[c! * 3 + 2]! - positions[a! * 3 + 2]!;
    assert(
      az * bx - ax * bz > 0 && initial.normals[1]! > 0 && initial.colors.length === 16,
      'Invalid winding, normals, or vertex colors'
    );
    const leftGeometry = realm.createGeometry(initial).geometryId;
    const rightGeometry = realm.createGeometry(region(0, 0)).geometryId;
    const left = realm.createModel(
      { geometryId: leftGeometry, materialId },
      { position: [-2, 0, 0] }
    );
    const right = realm.createModel({ geometryId: rightGeometry, materialId });
    const leftCollider = realm.addCollider(
      left,
      { type: 'triMesh', geometryId: leftGeometry },
      { layer: 1 }
    );
    const rightCollider = realm.addCollider(
      right,
      { type: 'triMesh', geometryId: rightGeometry },
      { layer: 1 }
    );
    physics.addRigidBody(left, { type: 'fixed' });
    physics.addRigidBody(right, { type: 'fixed' });
    realm.flush();

    const hitAt = (x: number, colliderId: number) =>
      realm.raycast([x, 2, 0], [0, -1, 0], 5, 1).find((hit) => hit.colliderId === colliderId);
    assert(
      Math.abs(hitAt(-0.01, leftCollider)!.distance - 2) < 0.01,
      'Initial left surface missing'
    );
    assert(
      Math.abs(hitAt(0.01, rightCollider)!.distance - 2) < 0.01,
      'Initial right surface missing'
    );

    // The host edits both copies of the common edge before publishing either mesh.
    realm.updateGeometry(leftGeometry, region(0, -1));
    realm.updateGeometry(rightGeometry, region(-1, 0));
    assert(
      Math.abs(hitAt(-0.01, leftCollider)!.distance - 2) < 0.01,
      'Staged update became visible before sync'
    );
    realm.flush();
    const leftHit = hitAt(-0.01, leftCollider);
    const rightHit = hitAt(0.01, rightCollider);
    assert(
      leftHit &&
        rightHit &&
        Math.abs(leftHit.distance - 2.995) < 0.02 &&
        Math.abs(rightHit.distance - 2.995) < 0.02,
      'Edited boundary disagrees between regions'
    );
    assert(
      realm
        .spherecast([-1, 2, 0], [0, -1, 0], 0.2, 5, 1)
        .some((hit) => hit.colliderId === leftCollider),
      'Spherecast missed edited terrain'
    );

    // A rejected collision topology must leave the previous core state observable.
    realm.updateGeometry(leftGeometry, { ...region(0, -2), topology: 1 });
    let rejected = false;
    try {
      realm.flush();
    } catch {
      rejected = true;
    }
    assert(
      rejected && Math.abs(hitAt(-0.01, leftCollider)!.distance - 2.995) < 0.02,
      'Rejected update changed collision'
    );
    realm.updateGeometry(leftGeometry, region(0, -1));
    realm.flush();
    let reservedRejected = false;
    try {
      realm.updateGeometry(0xffff0001, region(0, 0));
    } catch {
      reservedRejected = true;
    }
    assert(reservedRejected, 'Reserved geometry ID was accepted');

    // A host-defined radial force, reapplied each step, draws a sphere toward a local centre.
    const body = realm.createSpatialNode({ position: [-1, 3, 0] });
    realm.addCollider(body, { type: 'sphere', radius: 0.3 }, { layer: 2 });
    physics.addRigidBody(body, { type: 'dynamic', mass: 1, restitution: 0 });
    realm.flush();
    const model = realm.world.getComponent<Model3DComponent>(body, 'Model3D')!;
    const centre = [-1, -5, 0];
    for (let step = 0; step < 180; step++) {
      const direction = [
        centre[0]! - model.localMatrix[12]!,
        centre[1]! - model.localMatrix[13]!,
        centre[2]! - model.localMatrix[14]!
      ];
      const length = Math.hypot(...direction);
      physics.applyForce(body, [
        (direction[0]! / length) * 9.81,
        (direction[1]! / length) * 9.81,
        (direction[2]! / length) * 9.81
      ]);
      physics.step(1 / 60);
    }
    const bodyHeight = model.localMatrix[13]!;
    assert(
      bodyHeight > -0.8 && bodyHeight < 1,
      `Body did not contact the edited surface: ${bodyHeight}`
    );

    realm.destroyEntity(left);
    realm.destroyGeometry(leftGeometry);
    realm.flush();
    assert(!hitAt(-1, leftCollider), 'Unloaded collider still responds');
    assert(hitAt(1, rightCollider), 'Unrelated region disappeared');
    const restoredGeometry = realm.createGeometry(region(0, -1)).geometryId;
    const restored = realm.createModel(
      { geometryId: restoredGeometry, materialId },
      { position: [-2, 0, 0] }
    );
    const restoredCollider = realm.addCollider(
      restored,
      { type: 'triMesh', geometryId: restoredGeometry },
      { layer: 1 }
    );
    physics.addRigidBody(restored, { type: 'fixed' });
    realm.flush();
    assert(hitAt(-1, restoredCollider), 'Reloaded region is not queryable');
    assert([...realm.getGeometries()].length === 2, 'Region resource count is incorrect');
    return { editedDistances: [leftHit.distance, rightHit.distance], bodyHeight, geometryCount: 2 };
  } finally {
    realm.dispose();
  }
}
