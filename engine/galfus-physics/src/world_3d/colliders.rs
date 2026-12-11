use super::*;

/// A prevalidated replacement shape; an empty mesh has no physical shape.
pub struct PreparedMeshCollider3D(Option<SharedShape>);

impl PhysicsWorld3D {
    /// Builds a mesh collider before modifying the simulation.
    pub fn prepare_mesh_collider(
        collider: &Collider3D,
        scale: [f32; 3],
        vertices: &[[f32; 3]],
        indices: &[u32],
    ) -> Result<PreparedMeshCollider3D, &'static str> {
        if !matches!(
            collider.shape,
            galfus_realm_core::collision::ColliderShape3D::TriMesh { .. }
        ) || !indices.len().is_multiple_of(3)
            || indices
                .iter()
                .any(|&index| index as usize >= vertices.len())
            || vertices.iter().flatten().any(|value| !value.is_finite())
        {
            return Err("Invalid triangle mesh collider data");
        }
        if indices.is_empty() {
            return Ok(PreparedMeshCollider3D(None));
        }
        let local = collider
            .local_matrix
            .map_or(Mat4::IDENTITY, |m| Mat4::from_cols_array(&m));
        if !local.is_finite() || local.determinant() == 0.0 || scale.iter().any(|x| !x.is_finite())
        {
            return Err("Invalid collider transform");
        }
        let (local_scale, _, _) = local.to_scale_rotation_translation();
        let sx = (scale[0] * local_scale.x).abs().max(1e-4);
        let sy = (scale[1] * local_scale.y).abs().max(1e-4);
        let sz = (scale[2] * local_scale.z).abs().max(1e-4);
        if !sx.is_finite() || !sy.is_finite() || !sz.is_finite() {
            return Err("Invalid collider scale");
        }
        if vertices.iter().any(|v| {
            !(v[0] * sx).is_finite() || !(v[1] * sy).is_finite() || !(v[2] * sz).is_finite()
        }) {
            return Err("Scaled collider vertices must be finite");
        }
        shapes::build_rapier_shape_3d(&collider.shape, sx, sy, sz, Some((vertices, indices)))
            .map(|shape| PreparedMeshCollider3D(Some(shape)))
            .ok_or("Could not construct triangle mesh collider")
    }

    /// Commits a previously prepared mesh, preserving an existing Rapier collider's properties.
    pub fn apply_mesh_collider(
        &mut self,
        collider: &Collider3D,
        scale: [f32; 3],
        prepared: PreparedMeshCollider3D,
    ) {
        let Some(shape) = prepared.0 else {
            self.remove_collider(collider.id);
            return;
        };
        let handle = self
            .collider_to_entity
            .iter()
            .find(|(_, (_, id))| *id == collider.id)
            .map(|(&handle, _)| handle);
        if let Some(handle) = handle {
            if let Some(existing) = self.collider_set.get_mut(handle) {
                existing.set_shape(shape);
            }
            if let Some(body_handle) = self.entity_to_body.get(&collider.model_id).copied()
                && let Some(body) = self.rigid_body_set.get_mut(body_handle)
            {
                body.recompute_mass_properties_from_colliders(&self.collider_set);
                body.wake_up(true);
            }
        } else if self.has_rigid_body(collider.model_id) {
            self.insert_collider_shape(collider.model_id, collider, None, scale, shape);
        }
    }

    /// Attaches or synchronizes a canonical 3D collider into Rapier with model scaling.
    pub fn sync_collider(
        &mut self,
        entity_id: u32,
        collider: &Collider3D,
        desc: Option<&RigidBodyDesc3D>,
        scale: [f32; 3],
    ) {
        self.sync_collider_with_mesh(entity_id, collider, desc, scale, None);
    }

    /// Attaches or synchronizes a canonical 3D collider into Rapier with optional triangle mesh data.
    pub fn sync_collider_with_mesh(
        &mut self,
        entity_id: u32,
        collider: &Collider3D,
        desc: Option<&RigidBodyDesc3D>,
        scale: [f32; 3],
        mesh_data: Option<(&[[f32; 3]], &[u32])>,
    ) {
        let local = collider
            .local_matrix
            .map_or(Mat4::IDENTITY, |m| Mat4::from_cols_array(&m));
        if local.determinant() == 0.0 {
            return;
        }
        let (local_scale, _, _) = local.to_scale_rotation_translation();
        let sx = (scale[0] * local_scale.x).abs().max(1e-4);
        let sy = (scale[1] * local_scale.y).abs().max(1e-4);
        let sz = (scale[2] * local_scale.z).abs().max(1e-4);
        let Some(shape) = shapes::build_rapier_shape_3d(&collider.shape, sx, sy, sz, mesh_data)
        else {
            return;
        };

        self.remove_collider(collider.id);
        self.insert_collider_shape(entity_id, collider, desc, scale, shape);
    }

    fn insert_collider_shape(
        &mut self,
        entity_id: u32,
        collider: &Collider3D,
        desc: Option<&RigidBodyDesc3D>,
        scale: [f32; 3],
        shape: SharedShape,
    ) {
        let local = collider
            .local_matrix
            .map_or(Mat4::IDENTITY, |m| Mat4::from_cols_array(&m));
        let (_, rotation, _) = local.to_scale_rotation_translation();
        let position =
            local.transform_point3(Vec3::from_array(collider.offset)) * Vec3::from_array(scale);

        let desc = desc.or_else(|| self.body_descs.get(&entity_id));
        let explicit_mass = desc.and_then(|d| d.mass).is_some();
        let restitution = desc.map(|d| d.restitution).unwrap_or(0.2);
        let friction = desc.map(|d| d.friction).unwrap_or(0.5);

        let builder = ColliderBuilder::new(shape)
            .translation(position)
            .rotation(rotation.to_scaled_axis())
            .restitution(restitution)
            .friction(friction)
            .sensor(collider.sensor)
            .enabled(collider.active)
            .active_events(ActiveEvents::COLLISION_EVENTS)
            .active_collision_types(
                ActiveCollisionTypes::default() | ActiveCollisionTypes::KINEMATIC_FIXED,
            )
            .collision_groups(InteractionGroups::new(
                Group::from_bits_truncate(collider.layer),
                Group::from_bits_truncate(collider.mask),
                InteractionTestMode::default(),
            ));

        let body_handle = self.entity_to_body.get(&entity_id).copied();

        let builder = if explicit_mass {
            builder.density(0.0)
        } else {
            builder
        };

        let col_handle = if let Some(rb_handle) = body_handle {
            self.collider_set.insert_with_parent(
                builder.build(),
                rb_handle,
                &mut self.rigid_body_set,
            )
        } else {
            self.collider_set.insert(builder.build())
        };

        if let Some(handle) = body_handle
            && let Some(body) = self.rigid_body_set.get_mut(handle)
        {
            body.recompute_mass_properties_from_colliders(&self.collider_set);
        }

        self.entity_to_colliders
            .entry(entity_id)
            .or_default()
            .push(col_handle);
        self.collider_to_entity
            .insert(col_handle, (entity_id, collider.id));
    }
}
