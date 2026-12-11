use galfus_physics::{PhysicsWorld3D, world_3d::PreparedMeshCollider3D};
use galfus_realm_3d_resources::geometry::{Geometry3D, PrimitiveTopology3D};
use galfus_realm_core::{
    Collider3D,
    collision::ColliderShape3D,
    error::{RealmError, RealmResult},
};

use crate::Realm3DContext;

pub(crate) type PreparedCollider = (Collider3D, [f32; 3], PreparedMeshCollider3D);

impl Realm3DContext {
    pub(crate) fn validate_collider_geometry(&self, collider: &Collider3D) -> RealmResult<()> {
        if let ColliderShape3D::TriMesh { geometry_id } = collider.shape
            && let Some((geometry, _)) = self.geometries.get(&geometry_id)
        {
            let vertices = geometry
                .vertices
                .iter()
                .map(|v| v.position)
                .collect::<Vec<_>>();
            self.prepare_geometry_collider(collider, geometry, &vertices)?;
        }
        Ok(())
    }

    pub(crate) fn prepare_geometry_colliders(
        &self,
        id: u32,
        geometry: &Geometry3D,
    ) -> RealmResult<Vec<PreparedCollider>> {
        let mut colliders = self
            .colliders
            .values()
            .filter(|collider| {
                matches!(
                    collider.shape, ColliderShape3D::TriMesh { geometry_id } if geometry_id == id
                )
            })
            .peekable();
        if colliders.peek().is_none() {
            return Ok(Vec::new());
        }
        let vertices: Vec<[f32; 3]> = geometry
            .vertices
            .iter()
            .map(|vertex| vertex.position)
            .collect();
        colliders
            .map(|collider| self.prepare_geometry_collider(collider, geometry, &vertices))
            .collect()
    }

    pub(crate) fn prepare_geometry_collider(
        &self,
        collider: &Collider3D,
        geometry: &Geometry3D,
        vertices: &[[f32; 3]],
    ) -> RealmResult<PreparedCollider> {
        if geometry.topology != PrimitiveTopology3D::Triangles
            || !geometry.indices.len().is_multiple_of(3)
        {
            return Err(RealmError::Internal(
                "TriMesh requires triangle-list geometry with complete triangles".into(),
            ));
        }
        let scale = self
            .model_transforms
            .get(&collider.model_id)
            .map(|tf| tf.scale)
            .or_else(|| {
                self.models
                    .get(&collider.model_id)
                    .map(|entry| entry.1.scale)
            })
            .unwrap_or(glam::Vec3::ONE)
            .to_array();
        let prepared =
            PhysicsWorld3D::prepare_mesh_collider(collider, scale, vertices, &geometry.indices)
                .map_err(|err| RealmError::Internal(err.into()))?;
        Ok((collider.clone(), scale, prepared))
    }

    pub(crate) fn commit_geometry_colliders(&mut self, colliders: Vec<PreparedCollider>) {
        if let Some(physics) = self.physics.as_mut() {
            for (collider, scale, prepared) in colliders {
                physics.apply_mesh_collider(&collider, scale, prepared);
            }
        }
    }

    pub(crate) fn remove_geometry_collider_shapes(&mut self, id: u32) {
        if let Some(physics) = self.physics.as_mut() {
            for collider in self.colliders.values() {
                if matches!(collider.shape, ColliderShape3D::TriMesh { geometry_id } if geometry_id == id)
                {
                    physics.remove_collider(collider.id);
                }
            }
        }
    }
}
