use galfus_realm_3d_resources::geometry::Geometry3D;
use galfus_realm_core::error::RealmResult;

pub(crate) fn validate_geometry(geometry: &Geometry3D) -> RealmResult<()> {
    if geometry.vertices.is_empty()
        || geometry.vertices.iter().any(|v| {
            v.position
                .iter()
                .chain(&v.normal)
                .chain(&v.uv0)
                .chain(&v.uv1)
                .chain(&v.tangent)
                .chain(&v.color)
                .chain(&v.weights0)
                .chain(&v.weights1)
                .any(|value| !value.is_finite())
        })
        || geometry
            .indices
            .iter()
            .any(|&index| index as usize >= geometry.vertices.len())
    {
        return Err(galfus_realm_core::error::RealmError::Internal(
            "Geometry has no vertices, non-finite attributes, or out-of-range indices".into(),
        ));
    }
    if geometry.morph_targets.iter().any(|target| {
        target.deltas.len() != geometry.vertices.len()
            || target.deltas.iter().any(|delta| {
                delta
                    .position
                    .iter()
                    .chain(&delta.normal)
                    .chain(&delta.tangent)
                    .any(|value| !value.is_finite())
            })
    }) {
        return Err(galfus_realm_core::error::RealmError::Internal(
            "Morph targets contain invalid vertex counts or non-finite attributes".into(),
        ));
    }
    Ok(())
}
