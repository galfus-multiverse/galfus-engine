import { assertValidLogicalId } from '@galfus/transport-types';
import type { EcsWorld } from '../ecs/world';
import type { GeometryResourceEntry, Mesh3DComponent, Model3DComponent } from './components';
import { type GeometryData, packGeometryData, validateGeometryData } from './geometry';

/** Stages a validated replacement while invalidating weights for its dependent models. */
export function replaceGeometryResource(
  geometryId: number,
  data: GeometryData,
  geometries: Map<number, GeometryResourceEntry>,
  world: EcsWorld,
  pendingWeights: Map<number, Float32Array>
): void {
  assertValidLogicalId(geometryId, 'GeometryId');
  const geometry = geometries.get(geometryId);
  if (!geometry) throw new Error(`Geometry ${geometryId} not found`);
  validateGeometryData(data);
  const primitive = { kind: 'custom' as const, ...packGeometryData(data) };
  for (const entityId of world.query('Model3D', 'Mesh3D')) {
    const mesh = world.getComponent<Mesh3DComponent>(entityId, 'Mesh3D');
    if (mesh?.geometryId === geometryId) {
      const model = world.getComponent<Model3DComponent>(entityId, 'Model3D');
      if (model) pendingWeights.delete(model.modelId);
    }
  }
  geometry.primitive = primitive;
  geometry.morphTargets = undefined;
  geometry.isDirty = true;
}
