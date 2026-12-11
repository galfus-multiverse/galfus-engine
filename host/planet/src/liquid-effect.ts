/** Surface effect for liquid meshes: UV1.xy and UV0.x encode world-space flow XYZ. */
export const LIQUID_FLOW_EFFECT = `
fn surface_effect(s: SurfaceInput) -> SurfaceOutput {
    var out: SurfaceOutput;
    let n = normalize(s.world_normal);
    let flow = vec3<f32>(s.uv1.x, s.uv1.y, s.uv.x);
    let tangent = flow - n * dot(flow, n);
    let magnitude = length(tangent);
    var band = 0.5;
    if (magnitude > 0.00001) {
        let direction = tangent / magnitude;
        let phase = dot(s.world_pos, direction) * s.custom.v0.x - s.time * magnitude * s.custom.v0.y;
        band = 0.5 + 0.5 * sin(phase);
    }
    let brightness = mix(1.0 - s.custom.v0.z, 1.0, band);
    out.albedo = vec4<f32>(s.albedo.rgb * brightness, s.albedo.a);
    out.emissive = s.emissive * brightness;
    out.roughness = s.roughness;
    out.metallic = s.metallic;
    out.normal = n;
    return out;
}
`;
