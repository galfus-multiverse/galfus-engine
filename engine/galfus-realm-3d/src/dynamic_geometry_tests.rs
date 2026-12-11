use crate::Realm3DContext;
use galfus_realm_3d_resources::{
    geometry::{Geometry3D, MorphTarget3D, MorphVertex3D},
    model::Model3D,
    transform::Transform3D,
};
use glam::Vec3;

#[test]
fn geometry_replacement_updates_bounds_and_rejects_invalid_data() {
    let mut realm = Realm3DContext::new(1);
    realm.create_geometry(1, Geometry3D::cube(1.0)).unwrap();
    realm
        .create_model(2, Model3D::new(1, 1), Transform3D::default())
        .unwrap();
    realm.create_geometry(1, Geometry3D::cube(4.0)).unwrap();
    let (min, max) = realm.get_model_aabb(2).unwrap();
    assert_eq!(min, Vec3::splat(-2.0));
    assert_eq!(max, Vec3::splat(2.0));

    let mut invalid = Geometry3D::cube(1.0);
    invalid.vertices[0].position[0] = f32::NAN;
    assert!(realm.create_geometry(1, invalid).is_err());
    let mut invalid_indices = Geometry3D::cube(1.0);
    invalid_indices.indices[0] = u32::MAX;
    assert!(realm.create_geometry(1, invalid_indices).is_err());
    let mut invalid_morph = Geometry3D::cube(1.0);
    invalid_morph.morph_targets.push(MorphTarget3D::new(vec![]));
    assert!(realm.create_geometry(1, invalid_morph).is_err());
    assert!(
        realm
            .create_geometry(u32::MAX, Geometry3D::cube(1.0))
            .is_err()
    );
    assert!(
        realm
            .create_geometry(1, Geometry3D::new(Vec::new(), Vec::new(), None))
            .is_err()
    );
    let (min, max) = realm.get_model_aabb(2).unwrap();
    assert_eq!(min, Vec3::splat(-2.0));
    assert_eq!(max, Vec3::splat(2.0));
}

#[test]
fn replacing_geometry_clears_morphs_for_models_and_instances() {
    let mut realm = Realm3DContext::new(1);
    let mut geometry = Geometry3D::cube(1.0);
    geometry
        .set_morph_targets(vec![MorphTarget3D::new(vec![
            MorphVertex3D::new(
                [1.0, 0.0, 0.0],
                [0.0; 3],
                [0.0; 3]
            );
            geometry.vertices.len()
        ])])
        .unwrap();
    realm.create_geometry(1, geometry).unwrap();
    realm
        .create_model(2, Model3D::new(1, 1), Transform3D::default())
        .unwrap();
    realm
        .create_instanced_model(
            3,
            galfus_realm_3d_resources::model::InstancedModel3D::new(1, 1, 1),
        )
        .unwrap();
    realm.set_model_morph_weights(2, vec![1.0]).unwrap();
    realm
        .set_instanced_model_morph_weights(3, vec![1.0])
        .unwrap();
    realm.create_geometry(1, Geometry3D::cube(4.0)).unwrap();
    assert!(realm.models[&2].0.morph_weights.is_empty());
    assert!(realm.instanced_models[&3].0.morph_weights.is_empty());
    assert_eq!(realm.get_model_aabb(2).unwrap().1, Vec3::splat(2.0));
    assert_eq!(realm.instanced_models[&3].0.geometry_id, 1);
}
