use super::*;

#[test]
fn test_realm3d_collider_crud_and_raycast() {
    let mut realm = Realm3DContext::new(1);
    realm
        .create_model(10, Default::default(), Default::default())
        .unwrap();
    let collider = Collider3D {
        id: 1,
        model_id: 10,
        shape: ColliderShape3D::Sphere { radius: 2.0 },
        offset: [0.0, 0.0, 0.0],
        local_matrix: None,
        active: true,
        sensor: false,
        layer: 1,
        mask: u32::MAX,
    };

    assert!(realm.create_collider_3d(collider).is_ok());

    // Hit
    let ray = Ray3D::new(Vec3::new(0.0, 0.0, -10.0), Vec3::new(0.0, 0.0, 1.0));
    let hit = realm.perform_pick_3d(None, ray);
    assert!(hit.is_some());
    let h = hit.unwrap();
    assert_eq!(h.model_id, 10);
    assert_eq!(h.collider_id, 1);
    assert!((h.distance - 8.0).abs() < 1e-4);

    // Destroy
    assert!(realm.destroy_collider_3d(1).is_ok());
    assert!(realm.perform_pick_3d(None, ray).is_none());
}

#[test]
fn raycast_respects_model_rotation_and_nonuniform_scale() {
    let mut realm = Realm3DContext::new(1);
    realm
        .create_model(
            10,
            Default::default(),
            galfus_realm_3d_resources::transform::Transform3D {
                position: Vec3::new(5.0, 0.0, 0.0),
                rotation: glam::Quat::from_rotation_z(std::f32::consts::FRAC_PI_2),
                scale: Vec3::new(2.0, 1.0, 1.0),
            },
        )
        .unwrap();
    realm
        .create_collider_3d(Collider3D {
            id: 1,
            model_id: 10,
            shape: ColliderShape3D::Box {
                half_extents: [1.0, 1.0, 1.0],
            },
            offset: [1.0, 0.0, 0.0],
            local_matrix: None,
            active: true,
            sensor: false,
            layer: 1,
            mask: u32::MAX,
        })
        .unwrap();
    let ray = Ray3D::new(Vec3::new(5.0, -5.0, 0.0), Vec3::Y);
    let hit = realm.perform_pick_3d(None, ray).unwrap();
    assert!((hit.distance - 5.0).abs() < 1e-4);
    assert!((hit.normal - Vec3::NEG_Y).length() < 1e-4);
    realm.destroy_model(10).unwrap();
    assert!(realm.perform_pick_3d(None, ray).is_none());
}

#[test]
fn spatial_model_colliders_follow_transform_and_are_removed_with_model() {
    let mut realm = Realm3DContext::new(1);
    let collider = Collider3D {
        id: 1,
        model_id: 10,
        shape: ColliderShape3D::Sphere { radius: 1.0 },
        offset: [0.0; 3],
        local_matrix: None,
        active: true,
        sensor: false,
        layer: 1,
        mask: u32::MAX,
    };
    assert!(realm.create_collider_3d(collider.clone()).is_err());
    realm
        .set_spatial_model_transform_3d(
            10,
            galfus_realm_3d_resources::transform::Transform3D::from_position(Vec3::new(
                0.0, 0.0, 4.0,
            )),
        )
        .unwrap();
    realm.create_collider_3d(collider).unwrap();
    let ray = Ray3D::new(Vec3::ZERO, Vec3::Z);
    assert!((realm.perform_pick_3d(None, ray).unwrap().distance - 3.0).abs() < 1e-5);
    realm.destroy_spatial_model_3d(10).unwrap();
    assert!(realm.colliders.is_empty());
    assert!(realm.perform_pick_3d(None, ray).is_none());
}

#[test]
fn spatial_query_supports_shapes_filters_and_local_transforms() {
    let mut realm = Realm3DContext::new(1);
    realm
        .set_spatial_model_transform_3d(10, Default::default())
        .unwrap();
    let mut collider = Collider3D {
        id: 1,
        model_id: 10,
        shape: ColliderShape3D::Cylinder {
            radius: 1.0,
            half_height: 2.0,
        },
        offset: [0.0; 3],
        local_matrix: Some(glam::Mat4::from_translation(Vec3::new(0., 0., 4.)).to_cols_array()),
        active: true,
        sensor: true,
        layer: 4,
        mask: u32::MAX,
    };
    realm.create_collider_3d(collider.clone()).unwrap();
    let ray = Ray3D::new(Vec3::ZERO, Vec3::Z);
    assert!(realm.query_ray_3d(ray, 10., 2).is_empty());
    let hit = &realm.query_ray_3d(ray, 10., 4)[0];
    assert!((hit.distance - 3.).abs() < 1e-5 && hit.sensor);
    collider.shape = ColliderShape3D::Capsule {
        radius: 1.,
        half_height: 2.,
    };
    realm.create_collider_3d(collider.clone()).unwrap();
    assert!((realm.query_ray_3d(ray, 10., 4)[0].distance - 3.).abs() < 1e-5);
    collider.shape = ColliderShape3D::Rectangle {
        half_extents: [2., 2.],
    };
    realm.create_collider_3d(collider.clone()).unwrap();
    assert!((realm.query_ray_3d(ray, 10., 4)[0].distance - 4.).abs() < 1e-5);
    collider.active = false;
    realm.create_collider_3d(collider).unwrap();
    assert!(realm.query_ray_3d(ray, 10., 4).is_empty());
}

#[test]
fn viewport_ray_uses_camera_and_clip_planes() {
    use galfus_realm_core::Realm;
    let mut realm = Realm3DContext::new(1);
    realm
        .create_camera(
            1,
            galfus_realm_3d_resources::camera::Camera3D::perspective(60., 1., 10., 0),
            Default::default(),
        )
        .unwrap();
    let (ray, max) = realm
        .viewport_ray_3d(None, glam::Vec2::splat(50.), glam::Vec2::splat(100.))
        .unwrap();
    assert!((ray.origin.z + 1.).abs() < 1e-4);
    assert!((ray.direction - Vec3::NEG_Z).length() < 1e-5);
    assert!((max - 9.).abs() < 1e-3);
}

#[test]
fn spatial_and_visual_transforms_stay_in_sync() {
    use galfus_realm_3d_resources::transform::Transform3D;
    let mut realm = Realm3DContext::new(1);
    realm
        .set_spatial_model_transform_3d(10, Transform3D::default())
        .unwrap();
    realm
        .create_model(10, Default::default(), Transform3D::from_position(Vec3::X))
        .unwrap();
    realm
        .set_spatial_model_transform_3d(10, Transform3D::from_position(Vec3::Y))
        .unwrap();
    assert_eq!(realm.get_model_transform(10).unwrap().position, Vec3::Y);
    realm
        .set_model_transform(10, Transform3D::from_position(Vec3::Z))
        .unwrap();
    assert_eq!(realm.model_transforms[&10].position, Vec3::Z);
}

#[test]
fn a_model_supports_zero_and_multiple_independent_colliders() {
    let mut realm = Realm3DContext::new(1);
    realm
        .set_spatial_model_transform_3d(10, Default::default())
        .unwrap();
    let ray = Ray3D::new(Vec3::new(0.0, 0.0, -5.0), Vec3::Z);
    assert!(realm.query_ray_3d(ray, 10.0, u32::MAX).is_empty());
    for id in [1, 2] {
        realm
            .create_collider_3d(Collider3D {
                id,
                model_id: 10,
                shape: ColliderShape3D::Sphere { radius: 1.0 },
                offset: [0.0; 3],
                local_matrix: None,
                active: true,
                sensor: false,
                layer: 1,
                mask: u32::MAX,
            })
            .unwrap();
    }
    assert_eq!(realm.query_ray_3d(ray, 10.0, u32::MAX).len(), 2);
    realm.destroy_collider_3d(1).unwrap();
    assert_eq!(realm.query_ray_3d(ray, 10.0, u32::MAX)[0].collider_id, 2);
    realm.destroy_spatial_model_3d(10).unwrap();
    assert!(realm.colliders.is_empty());
}
