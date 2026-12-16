/**
 * Regression tests for scoped sub-factory and scene instantiation in @galfus/gltf-loader.
 */

import { describe, expect, it } from 'bun:test';
import { createRuntime } from '@galfus/engine';
import type { GalfusTransport } from '@galfus/transport-types';
import { loadGltfAsset } from '../src/index';

function createMockTransport(): GalfusTransport {
  let nextId = 100;
  const mockEngine = {
    realm3dCreate: () => {},
    realm3dCreateGeometry: () => nextId++,
    realm3dCreateMaterial: () => nextId++,
    realm3dCreateModel: () => nextId++,
    realm3dAttachMesh: () => {},
    realm3dSetModelTransform: () => {},
    realm3dDestroyModel: () => {},
    realm3dDestroyGeometry: () => {},
    realm3dDestroyMaterial: () => {},
    realm3dCreateInstancedModel: () => nextId++,
    realm3dSetInstancedModelData: () => {},
    realm3dDestroyInstancedModel: () => {},
    realm3dUpdateBones: () => {},
    resourceCreateTexture: () => nextId++,
    resourceDestroyTexture: () => {},
    multiverseResolve: () => {},
    multiverseDispatch: () => {}
  };

  return {
    engine: mockEngine as any,
    loop: { start: () => {}, stop: () => {}, isRunning: false } as any,
    capabilities: {} as any,
    isReady: true,
    isDisposed: false,
    startLoop: () => {},
    stopLoop: () => {},
    isRunning: false,
    isInitialized: true,
    dispose: () => {}
  } as unknown as GalfusTransport;
}

function createSyntheticGlb(jsonObj: unknown, binaryData?: Uint8Array): Uint8Array {
  const jsonBytes = new TextEncoder().encode(JSON.stringify(jsonObj));
  const jsonPadding = (4 - (jsonBytes.length % 4)) % 4;
  const jsonChunkLen = jsonBytes.length + jsonPadding;

  const binLen = binaryData ? binaryData.length : 0;
  const binPadding = (4 - (binLen % 4)) % 4;
  const binChunkLen = binLen + binPadding;

  const totalLength = 12 + 8 + jsonChunkLen + (binChunkLen > 0 ? 8 + binChunkLen : 0);
  const out = new Uint8Array(totalLength);
  const dv = new DataView(out.buffer);

  dv.setUint32(0, 0x46546c67, true);
  dv.setUint32(4, 2, true);
  dv.setUint32(8, totalLength, true);

  dv.setUint32(12, jsonChunkLen, true);
  dv.setUint32(16, 0x4e4f534a, true);
  out.set(jsonBytes, 20);
  for (let i = 0; i < jsonPadding; i++) {
    out[20 + jsonBytes.length + i] = 0x20;
  }

  if (binChunkLen > 0 && binaryData) {
    const binHeaderOffset = 20 + jsonChunkLen;
    dv.setUint32(binHeaderOffset, binChunkLen, true);
    dv.setUint32(binHeaderOffset + 4, 0x004e4942, true);
    out.set(binaryData, binHeaderOffset + 8);
  }

  return out;
}

describe('@galfus/gltf-loader sub-factory scoping', () => {
  it('scopes createSubFactory to the target sub-tree and preserves external skin joints', async () => {
    const runtime = createRuntime(createMockTransport());
    const realm = runtime.createRealm3D(1);

    const positions = new Float32Array([0, 0, 0, 1, 0, 0, 0, 1, 0]);
    const binBuffer = new Uint8Array(positions.buffer);

    const gltfDoc = {
      asset: { version: '2.0', generator: 'PackSubTreeTest' },
      buffers: [{ byteLength: binBuffer.byteLength }],
      bufferViews: [{ buffer: 0, byteOffset: 0, byteLength: binBuffer.byteLength }],
      accessors: [{ bufferView: 0, byteOffset: 0, componentType: 5126, count: 3, type: 'VEC3' }],
      meshes: [{ primitives: [{ attributes: { POSITION: 0 } }] }],
      nodes: [
        { name: 'BotRoot', children: [1] },
        { name: 'BotBody', mesh: 0, skin: 0 },
        { name: 'BotBoneRoot', children: [3] },
        { name: 'BotBoneTip' },
        { name: 'BuildingRoot', children: [5] },
        { name: 'BuildingMesh', mesh: 0 }
      ],
      skins: [{ name: 'BotSkin', skeleton: 2, joints: [2, 3] }],
      scenes: [{ nodes: [0, 2, 4] }],
      scene: 0
    };

    const packFactory = await loadGltfAsset(realm, createSyntheticGlb(gltfDoc, binBuffer));

    const botInstance = packFactory.createSubFactory('BotRoot').instantiate();
    expect(botInstance.getEntityByName('BotRoot')).toBeDefined();
    expect(botInstance.getEntityByName('BotBody')).toBeDefined();
    expect(botInstance.getEntityByName('BotBoneRoot')).toBeDefined();
    expect(botInstance.getEntityByName('BotBoneTip')).toBeDefined();
    expect(botInstance.getEntityByName('BuildingRoot')).toBeUndefined();
    expect(botInstance.getEntityByName('BuildingMesh')).toBeUndefined();
    expect(realm.world.query('Skin3D').length).toBe(1);

    const buildingInstance = packFactory.createSubFactory('BuildingRoot').instantiate();
    expect(buildingInstance.getEntityByName('BuildingRoot')).toBeDefined();
    expect(buildingInstance.getEntityByName('BuildingMesh')).toBeDefined();
    expect(buildingInstance.getEntityByName('BotRoot')).toBeUndefined();
    expect(buildingInstance.getEntityByName('BotBody')).toBeUndefined();
    expect(buildingInstance.entities.length).toBe(3); // Root + BuildingRoot + BuildingMesh

    packFactory.dispose();
  });

  it('scopes createSubFactoryByScene to the requested scene including empty scenes', async () => {
    const runtime = createRuntime(createMockTransport());
    const realm = runtime.createRealm3D(1);

    const positions = new Float32Array([0, 0, 0, 1, 0, 0, 0, 1, 0]);
    const binBuffer = new Uint8Array(positions.buffer);

    const gltfDoc = {
      asset: { version: '2.0', generator: 'MultiSceneTest' },
      buffers: [{ byteLength: binBuffer.byteLength }],
      bufferViews: [{ buffer: 0, byteOffset: 0, byteLength: binBuffer.byteLength }],
      accessors: [{ bufferView: 0, byteOffset: 0, componentType: 5126, count: 3, type: 'VEC3' }],
      meshes: [{ primitives: [{ attributes: { POSITION: 0 } }] }],
      nodes: [
        { name: 'SceneANode', mesh: 0 },
        { name: 'SceneBNode', mesh: 0 }
      ],
      scenes: [
        { name: 'SceneA', nodes: [0] },
        { name: 'SceneB', nodes: [1] },
        { name: 'EmptyScene', nodes: [] }
      ],
      scene: 0
    };

    const factory = await loadGltfAsset(realm, createSyntheticGlb(gltfDoc, binBuffer));

    const sceneBInst = factory.createSubFactoryByScene(1).instantiate();
    expect(sceneBInst.getEntityByName('SceneBNode')).toBeDefined();
    expect(sceneBInst.getEntityByName('SceneANode')).toBeUndefined();
    expect(sceneBInst.entities.length).toBe(2);

    const emptyInst = factory.createSubFactoryByScene(2).instantiate();
    expect(emptyInst.getEntityByName('SceneANode')).toBeUndefined();
    expect(emptyInst.getEntityByName('SceneBNode')).toBeUndefined();
    expect(emptyInst.entities.length).toBe(1); // Only root container

    factory.dispose();
  });
});
