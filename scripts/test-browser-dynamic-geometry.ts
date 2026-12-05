export const BROWSER_DYNAMIC_GEOMETRY_SMOKE = `
        // Dynamic mesh replacement uses the same binary geometry ABI in WebAssembly.
        galfus.realm3dCreate(78);
        const meshBytes = new Uint8Array(136 * 3);
        const meshView = new DataView(meshBytes.buffer);
        meshView.setFloat32(0, -1, true);
        meshView.setFloat32(136, 1, true);
        meshView.setFloat32(272 + 4, 1, true);
        const meshIndices = new Uint32Array([0, 1, 2]);
        galfus.realm3dCreateGeometry(78, 1, 3, meshBytes, meshBytes.length, meshIndices, 3);
        galfus.realm3dCreateModel(78, 1, { geometryId: 1, materialId: 1 }, {});
        galfus.realm3dEnablePhysics(78, 0, -9.81, 0);
        galfus.realm3dAttachRigidbody(78, 1, { bodyType: 'fixed' });
        galfus.realm3dCreateCollider(78, 1, 1, { shape: { type: 'triMesh', geometryId: 1 } });
        meshView.setFloat32(0, -4, true);
        if (galfus.realm3dGetModelAabb(78, 1).min[0] !== -1) throw new Error('WASM geometry retained host memory');
        galfus.realm3dCreateGeometry(78, 1, 3, meshBytes, meshBytes.length, meshIndices, 3);
        if (galfus.realm3dGetModelAabb(78, 1).min[0] !== -4) throw new Error('WASM geometry replacement failed');
        galfus.realm3dCreateGeometry(78, 1, 3, meshBytes, meshBytes.length, new Uint32Array([0, 1, 2, 99]), 3);
        let badMeshLength = false;
        try { galfus.realm3dCreateGeometry(78, 1, 3, meshBytes, meshBytes.length + 1, meshIndices, 3); } catch { badMeshLength = true; }
        if (!badMeshLength) throw new Error('WASM geometry accepted an invalid buffer length');
        for (const offset of [8, 144, 280]) meshView.setFloat32(offset, -2, true);
        galfus.realm3dCreateGeometry(78, 1, 3, meshBytes, meshBytes.length, meshIndices, 3);
        const hit = JSON.parse(galfus.realm3dRaycast(78, 0, 0.1, 2, 0, 0, -1, 10, 0xffffffff));
        if (!hit[0] || Math.abs(hit[0].distance - 4) > 0.001) throw new Error('WASM mesh collider was not updated');
        galfus.realm3dCreateGeometry(78, 1, 3, meshBytes, meshBytes.length, new Uint32Array(), 0);
        galfus.realm3dDestroy(78);
`;
