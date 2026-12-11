use crate::Realm3DContext;
use galfus_physics::types::{RigidBodyDesc3D, RigidBodyType};
use galfus_realm_3d_resources::{
    geometry::{Geometry3D, PrimitiveTopology3D},
    transform::Transform3D,
};
use galfus_realm_core::collision::{Collider3D, ColliderShape3D, Ray3D};
use glam::Vec3;

fn collider(id: u32, model_id: u32, shape: ColliderShape3D) -> Collider3D {
    Collider3D {
        id,
        model_id,
        shape,
        offset: [0.0; 3],
        local_matrix: None,
        active: true,
        sensor: false,
        layer: 1,
        mask: u32::MAX,
    }
}

fn floor(height: f32) -> Geometry3D {
    let mut geometry = Geometry3D::plane(10.0, 10.0);
    for vertex in &mut geometry.vertices {
        vertex.position[1] = height;
    }
    geometry
}

fn setup(physics_first: bool) -> Realm3DContext {
    let mut realm = Realm3DContext::new(1);
    realm.enable_physics_3d([0.0, -9.81, 0.0]).unwrap();
    realm.create_geometry(1, floor(0.0)).unwrap();
    for (model, x) in [(10, 0.0), (11, 20.0)] {
        realm
            .set_spatial_model_transform_3d(
                model,
                Transform3D::from_position(Vec3::new(x, 0.0, 0.0)),
            )
            .unwrap();
        let desc = RigidBodyDesc3D {
            body_type: RigidBodyType::Fixed,
            friction: 0.9,
            ..Default::default()
        };
        let coll = collider(
            model + 100,
            model,
            ColliderShape3D::TriMesh { geometry_id: 1 },
        );
        if physics_first {
            realm.attach_rigid_body_3d(model, desc.clone()).unwrap();
        }
        realm.create_collider_3d(coll).unwrap();
        if !physics_first {
            realm.attach_rigid_body_3d(model, desc).unwrap();
        }
    }
    realm
        .set_spatial_model_transform_3d(20, Transform3D::from_position(Vec3::new(0.0, 3.0, 0.0)))
        .unwrap();
    realm
        .create_collider_3d(collider(120, 20, ColliderShape3D::Sphere { radius: 0.5 }))
        .unwrap();
    realm
        .attach_rigid_body_3d(
            20,
            RigidBodyDesc3D {
                restitution: 0.0,
                ..Default::default()
            },
        )
        .unwrap();
    realm
}

#[test]
fn replacement_rebuilds_shared_colliders_and_physics_without_stale_shapes() {
    for physics_first in [false, true] {
        let mut realm = setup(physics_first);
        for _ in 0..180 {
            realm.step_physics(1.0 / 60.0);
        }
        let old_height = realm.model_transforms[&20].position.y;
        assert!((0.4..0.7).contains(&old_height), "old height {old_height}");
        let old_handles: Vec<_> = realm
            .physics
            .as_ref()
            .unwrap()
            .collider_set
            .iter()
            .map(|(handle, _)| handle)
            .collect();
        let old_friction: Vec<_> = realm
            .physics
            .as_ref()
            .unwrap()
            .collider_set
            .iter()
            .map(|(_, collider)| collider.friction())
            .collect();
        realm.create_geometry(1, floor(-2.0)).unwrap();
        let new_handles: Vec<_> = realm
            .physics
            .as_ref()
            .unwrap()
            .collider_set
            .iter()
            .map(|(handle, _)| handle)
            .collect();
        assert_eq!(old_handles, new_handles);
        let new_friction: Vec<_> = realm
            .physics
            .as_ref()
            .unwrap()
            .collider_set
            .iter()
            .map(|(_, collider)| collider.friction())
            .collect();
        assert_eq!(old_friction, new_friction);
        let ray = Ray3D::new(Vec3::new(0.0, -0.5, 0.0), Vec3::NEG_Y);
        let hits = realm.raycast_colliders_3d(ray, 5.0, u32::MAX);
        assert!(
            hits.iter()
                .any(|h| h.collider_id == 110 && (h.distance - 1.5).abs() < 0.01)
        );
        let sweep = realm.spherecast_colliders_3d(ray, 0.25, 5.0, u32::MAX);
        assert!(
            sweep
                .iter()
                .any(|h| h.collider_id == 110 && (h.distance - 1.25).abs() < 0.01)
        );
        for _ in 0..180 {
            realm.step_physics(1.0 / 60.0);
        }
        let new_height = realm.model_transforms[&20].position.y;
        assert!(
            (-1.6..-1.3).contains(&new_height),
            "new height {new_height}"
        );
        assert_eq!(realm.physics.as_ref().unwrap().collider_set.len(), 3);
    }
}

#[test]
fn failed_and_empty_replacements_and_unload_are_coherent() {
    use galfus_realm_core::realm::Realm;
    let mut realm = setup(true);
    let mut invalid = floor(-1.0);
    invalid.topology = PrimitiveTopology3D::Lines;
    assert!(realm.create_geometry(1, invalid).is_err());
    let mut incomplete = floor(-1.0);
    incomplete.indices.pop();
    assert!(realm.create_geometry(1, incomplete).is_err());
    assert_eq!(realm.geometries[&1].0.vertices[0].position[1], 0.0);
    assert_eq!(realm.physics.as_ref().unwrap().collider_set.len(), 3);
    let mut empty = floor(0.0);
    empty.indices.clear();
    realm.create_geometry(1, empty).unwrap();
    assert_eq!(realm.physics.as_ref().unwrap().collider_set.len(), 1);
    realm.create_geometry(1, floor(-2.0)).unwrap();
    assert_eq!(realm.physics.as_ref().unwrap().collider_set.len(), 3);
    realm.destroy_geometry(1).unwrap();
    assert_eq!(realm.physics.as_ref().unwrap().collider_set.len(), 1);
    assert!(realm.colliders.contains_key(&110));
    realm.create_geometry(1, floor(-3.0)).unwrap();
    assert_eq!(realm.physics.as_ref().unwrap().collider_set.len(), 3);
    realm.clear().unwrap();
    assert!(realm.colliders.is_empty());
    assert_eq!(realm.physics.as_ref().unwrap().collider_set.len(), 0);
}

#[test]
fn missing_collision_geometry_is_restored_and_visual_geometry_is_independent() {
    use galfus_realm_3d_resources::model::Model3D;
    let mut realm = Realm3DContext::new(1);
    realm.enable_physics_3d([0.0, -9.81, 0.0]).unwrap();
    realm.create_geometry(2, floor(5.0)).unwrap();
    let mut transform = Transform3D::from_position(Vec3::new(0.0, 1.0, 0.0));
    transform.scale = Vec3::new(2.0, 2.0, 2.0);
    realm
        .create_model(10, Model3D::new(2, 1), transform)
        .unwrap();
    realm
        .attach_rigid_body_3d(
            10,
            RigidBodyDesc3D {
                body_type: RigidBodyType::Fixed,
                ..Default::default()
            },
        )
        .unwrap();
    let mut collision = collider(110, 10, ColliderShape3D::TriMesh { geometry_id: 1 });
    collision.offset = [0.0, 1.0, 0.0];
    realm.create_collider_3d(collision).unwrap();
    assert_eq!(realm.physics.as_ref().unwrap().collider_set.len(), 0);
    realm.create_geometry(1, floor(0.0)).unwrap();
    assert_eq!(realm.physics.as_ref().unwrap().collider_set.len(), 1);
    realm.create_geometry(1, floor(-1.0)).unwrap();
    let hits = realm.raycast_colliders_3d(
        Ray3D::new(Vec3::new(0.0, 4.0, 0.0), Vec3::NEG_Y),
        10.0,
        u32::MAX,
    );
    assert!((hits[0].distance - 3.0).abs() < 0.01, "{hits:?}");
    assert_eq!(realm.geometries[&2].0.vertices[0].position[1], 5.0);
    assert_eq!(realm.models[&10].0.geometry_id, 2);
    realm
        .set_spatial_model_transform_3d(20, Transform3D::from_position(Vec3::new(0.0, 4.0, 0.0)))
        .unwrap();
    realm
        .create_collider_3d(collider(120, 20, ColliderShape3D::Sphere { radius: 0.5 }))
        .unwrap();
    realm
        .attach_rigid_body_3d(
            20,
            RigidBodyDesc3D {
                restitution: 0.0,
                ..Default::default()
            },
        )
        .unwrap();
    for _ in 0..180 {
        realm.step_physics(1.0 / 60.0);
    }
    let height = realm.model_transforms[&20].position.y;
    assert!(
        (1.4..1.7).contains(&height),
        "scaled collider height {height}"
    );
}

#[test]
fn shared_collider_preparation_failure_does_not_commit_anything() {
    let mut realm = Realm3DContext::new(1);
    realm.enable_physics_3d([0.0, -9.81, 0.0]).unwrap();
    for model in [10, 11] {
        realm
            .set_spatial_model_transform_3d(model, Transform3D::default())
            .unwrap();
        realm
            .attach_rigid_body_3d(
                model,
                RigidBodyDesc3D {
                    body_type: RigidBodyType::Fixed,
                    ..Default::default()
                },
            )
            .unwrap();
        let mut item = collider(
            model + 100,
            model,
            ColliderShape3D::TriMesh { geometry_id: 1 },
        );
        if model == 11 {
            item.local_matrix =
                Some(glam::Mat4::from_scale(Vec3::new(1.0, 0.0, 1.0)).to_cols_array());
        }
        realm.create_collider_3d(item).unwrap();
    }
    assert!(realm.create_geometry(1, floor(0.0)).is_err());
    assert!(!realm.geometries.contains_key(&1));
    assert_eq!(realm.physics.as_ref().unwrap().collider_set.len(), 0);
    realm.destroy_collider_3d(111).unwrap();
    realm.create_geometry(1, floor(0.0)).unwrap();
    assert_eq!(realm.physics.as_ref().unwrap().collider_set.len(), 1);
}
