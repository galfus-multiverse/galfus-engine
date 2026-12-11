import type { EntityId, PhysicsWorld3D, Realm3D } from '@galfus/engine';

const HALF_WIDTH = 6;
const GRID = 20;

/** Builds one region from a shared world-space height function, including border normals. */
export function buildEditableRegion(side: 0 | 1, depth: number) {
  const count = (GRID + 1) ** 2;
  const positions = new Float32Array(count * 3);
  const normals = new Float32Array(count * 3);
  const colors = new Float32Array(count * 4);
  const indices = new Uint32Array(GRID * GRID * 6);
  const left = side === 0 ? -HALF_WIDTH : 0;
  for (let z = 0; z <= GRID; z++) {
    for (let x = 0; x <= GRID; x++) {
      const worldX = left + (x / GRID) * HALF_WIDTH;
      const worldZ = -HALF_WIDTH + (z / GRID) * HALF_WIDTH * 2;
      const height = depth * Math.exp(-0.24 * (worldX * worldX + worldZ * worldZ));
      const nx = 0.48 * worldX * height;
      const nz = 0.48 * worldZ * height;
      const length = Math.hypot(nx, 1, nz);
      const i = z * (GRID + 1) + x;
      positions.set([worldX - left, height, worldZ], i * 3);
      normals.set([nx / length, 1 / length, nz / length], i * 3);
      const tint = Math.min(1, Math.max(0, 0.5 + height * 0.18));
      colors.set([0.08 + 0.12 * tint, 0.2 + 0.18 * tint, 0.11 + 0.08 * tint, 1], i * 4);
    }
  }
  for (let z = 0; z < GRID; z++) {
    for (let x = 0; x < GRID; x++) {
      const a = z * (GRID + 1) + x;
      const b = a + 1;
      const c = a + GRID + 1;
      indices.set([a, c, b, b, c, c + 1], (z * GRID + x) * 6);
    }
  }
  return { positions, normals, colors, indices };
}

interface Region {
  entityId: EntityId;
  geometryId: number;
}

/** Owns only demo meshes; the engine remains unaware of the region/edit policy. */
export function createEditableMeshScene(realm: Realm3D, physics: PhysicsWorld3D) {
  const materialId = realm.createMaterial({ baseColor: [1, 1, 1, 1], roughness: 0.86 }).materialId;
  const regions: [Region | undefined, Region | undefined] = [undefined, undefined];
  let depth = -1.2;

  const load = (side: 0 | 1) => {
    const geometryId = realm.createGeometry(buildEditableRegion(side, depth)).geometryId;
    const entityId = realm.createModel(
      { geometryId, materialId, receiveShadow: true, castShadow: true },
      { position: [side === 0 ? -HALF_WIDTH : 0, 0, 0] }
    );
    realm.addCollider(entityId, { type: 'triMesh', geometryId }, { layer: 1 });
    physics.addRigidBody(entityId, { type: 'fixed', friction: 0.85 });
    regions[side] = { entityId, geometryId };
  };
  load(0);
  load(1);
  realm.flush();

  const setDepth = (value: number) => {
    depth = Math.max(-3, Math.min(2, value));
    for (const side of [0, 1] as const) {
      const region = regions[side];
      if (region) realm.updateGeometry(region.geometryId, buildEditableRegion(side, depth));
    }
    realm.flush();
  };
  const toggleRight = () => {
    const region = regions[1];
    if (region) {
      realm.destroyEntity(region.entityId);
      realm.destroyGeometry(region.geometryId);
      regions[1] = undefined;
    } else {
      load(1);
    }
    realm.flush();
  };
  return {
    get depth() {
      return depth;
    },
    get rightLoaded() {
      return regions[1] !== undefined;
    },
    setDepth,
    toggleRight
  };
}
