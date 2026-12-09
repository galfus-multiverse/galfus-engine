import { type Realm3D, utils3D } from '@galfus/engine';
import { type LiquidMeshOptions, LiquidRealmAdapter, PlanetRealmAdapter } from '@galfus/planet';
import { type createLakeWorld, lakeTerrainHeight } from './lake-world';

const TERRAIN_MESH = { smoothing: 0.45, connectivity: 0.1 };
export const LAKE_LIQUID_MESH = {
  surfaceThreshold: 0.035,
  smoothing: 0.35,
  connectivity: 0.15,
  simplifyTolerance: 0.055,
  solidMeshOptions: TERRAIN_MESH
} satisfies LiquidMeshOptions;

export const LAKE_TARGET: [number, number, number] = [-0.25, 0.15, -0.35];
export const LAKE_BACKGROUND: [number, number, number, number] = [0.034, 0.058, 0.063, 1];
export const LAKE_ORBIT_SCALE = 0.45;

const terrainColor = (material: number): readonly [number, number, number, number] =>
  material === 3
    ? [0.13, 0.27, 0.09, 1]
    : material === 2
      ? [0.54, 0.38, 0.21, 1]
      : [0.16, 0.21, 0.23, 1];

function dressBanks(realm: Realm3D) {
  const bark = realm.createMaterial({
    baseColor: [0.31, 0.17, 0.09, 1],
    roughness: 0.97
  }).materialId;
  const leaves = realm.createMaterial({
    baseColor: [0.13, 0.32, 0.14, 1],
    roughness: 0.95
  }).materialId;
  const newLeaves = realm.createMaterial({
    baseColor: [0.27, 0.45, 0.14, 1],
    roughness: 0.95
  }).materialId;
  const stone = realm.createMaterial({
    baseColor: [0.38, 0.44, 0.41, 1],
    roughness: 0.95
  }).materialId;
  for (const [x, z, size] of [
    [-5, -2.7, 1.05],
    [-4.2, -4.3, 0.82],
    [-3.1, -5.05, 0.67],
    [3, -5.1, 0.9],
    [5.65, -2.9, 0.7]
  ] as const) {
    const ground = lakeTerrainHeight(x, z) - 0.12;
    realm.createCylinder(size * 0.12, size * 1.38, 6, bark, {
      position: [x, ground + size * 0.68, z]
    });
    realm.createSphere(size * 0.73, 5, 8, leaves, {
      position: [x, ground + size * 1.4, z],
      scale: [1, 0.88, 1]
    });
    realm.createSphere(size * 0.57, 5, 8, newLeaves, {
      position: [x - size * 0.19, ground + size * 1.82, z - size * 0.09],
      scale: [1, 0.9, 0.95]
    });
  }
  for (const [x, z, size] of [
    [-4.35, 1.5, 0.44],
    [1.75, 3.6, 0.34],
    [2.18, 3.7, 0.22],
    [4.45, 1.8, 0.42]
  ] as const)
    realm.createSphere(size, 4, 7, stone, {
      position: [x, lakeTerrainHeight(x, z) + size * 0.18, z],
      scale: [1.15, 0.56, 0.8]
    });
}

export function createLakeVisuals(realm: Realm3D, scene: ReturnType<typeof createLakeWorld>) {
  const camera = realm.createCamera(
    { fovY: 44, near: 0.1, far: 80, cameraSlot: 1 },
    { position: [26 * LAKE_ORBIT_SCALE, 22 * LAKE_ORBIT_SCALE, 32 * LAKE_ORBIT_SCALE] }
  );
  realm.setCameraLookAt(camera, { target: LAKE_TARGET, up: [0, 1, 0] });
  realm.setEnvironment({ ambientColor: [0.37, 0.46, 0.51, 1], exposure: 1.03 });
  const sun: [number, number, number] = [-9, 16, 9];
  realm.createLight(
    { kind: 'directional', color: [1, 0.94, 0.85], intensity: 2.15, castShadow: true },
    { position: sun, rotation: utils3D.quatFromLookAt(sun, LAKE_TARGET) }
  );
  const materialId = realm.createMaterial({ baseColor: [1, 1, 1, 1], roughness: 0.96 }).materialId;
  dressBanks(realm);
  const terrain = new PlanetRealmAdapter(
    scene.world,
    realm,
    materialId,
    terrainColor,
    [0, 0, 0],
    undefined,
    TERRAIN_MESH
  );
  const water = new LiquidRealmAdapter(scene.liquid, realm, {
    ...LAKE_LIQUID_MESH,
    color: [0.047, 0.43, 0.53, 0.92],
    frequency: 1.7,
    contrast: 0.09,
    minIntervalSeconds: 0.2
  });
  return { camera, terrain, water };
}
