import { describe, expect, it } from 'bun:test';
import type { GalfusEngine } from '@galfus/transport-types';
import { Realm3D } from '../src/realm3d/realm';
import type { Model3DComponent } from '../src/realm3d/components';

describe('dynamic geometry', () => {
  it('coalesces updates, copies input buffers, and destroys the stable resource', () => {
    const uploads: { id: number; vertices: Uint8Array; indices: Uint32Array }[] = [];
    const destroyed: number[] = [];
    const engine = {
      realm3dCreate() {},
      realm3dCreateGeometry(
        _realm: number,
        id: number,
        _topology: number,
        vertices: Uint8Array,
        _vertexLength: number,
        indices: Uint32Array
      ) {
        uploads.push({ id, vertices: vertices.slice(), indices: indices.slice() });
      },
      realm3dDestroyGeometry(_realm: number, id: number) {
        destroyed.push(id);
      }
    } as unknown as GalfusEngine;
    const realm = new Realm3D(1);
    realm.bindEngine(engine);
    const initial = { positions: new Float32Array([0, 0, 0, 1, 0, 0, 0, 1, 0]) };
    const { geometryId } = realm.createGeometry(initial);
    realm.flush();
    const positions = new Float32Array([2, 0, 0, 3, 0, 0, 2, 1, 0]);
    const indices = new Uint32Array([0, 1, 2]);
    realm.updateGeometry(geometryId, { positions, indices });
    positions[0] = 4;
    realm.updateGeometry(geometryId, { positions, indices });
    positions[0] = 99;
    indices[0] = 2;
    realm.flush();
    realm.flush();
    expect(uploads).toHaveLength(2);
    expect(uploads[1]!.id).toBe(geometryId);
    expect(new DataView(uploads[1]!.vertices.buffer).getFloat32(0, true)).toBe(4);
    expect([...uploads[1]!.indices]).toEqual([0, 1, 2]);
    realm.destroyGeometry(geometryId);
    realm.flush();
    expect(destroyed).toEqual([geometryId]);
  });

  it('rejects invalid replacements without modifying the previous geometry', () => {
    const realm = new Realm3D(1);
    const { geometryId } = realm.createGeometry({ positions: new Float32Array([1, 2, 3]) });
    const before = [...realm.getGeometries()][0]!.primitive;
    for (const data of [
      { positions: new Float32Array() },
      { positions: new Float32Array([NaN, 0, 0]) },
      { positions: new Float32Array([0, 0, 0]), indices: new Uint32Array([1]) },
      { positions: new Float32Array([0, 0, 0]), topology: 5 },
      { positions: new Float32Array([0, 0, 0]), normals: new Float32Array([1]) }
    ])
      expect(() => realm.updateGeometry(geometryId, data)).toThrow();
    expect(() => realm.updateGeometry(999, { positions: new Float32Array([0, 0, 0]) })).toThrow();
    expect(() =>
      realm.updateGeometry(0xffffffff, { positions: new Float32Array([0, 0, 0]) })
    ).toThrow();
    expect([...realm.getGeometries()][0]!.primitive).toBe(before);
  });

  it('invalidates old morph targets and queued model weights on replacement', () => {
    const realm = new Realm3D(1);
    const data = { positions: new Float32Array([0, 0, 0]) };
    const { geometryId } = realm.createGeometry(data);
    const entity = realm.createModel({ geometryId, materialId: 1 });
    const model = realm.world.getComponent<Model3DComponent>(entity, 'Model3D')!;
    realm.setGeometryMorphTargets(geometryId, [{ positions: new Float32Array([1, 0, 0]) }]);
    realm.setModelMorphWeights(model.modelId, new Float32Array([1]));
    realm.updateGeometry(geometryId, data);
    expect([...realm.getGeometries()][0]!.morphTargets).toBeUndefined();
    const sentWeights: number[] = [];
    const engine = {
      realm3dCreate() {},
      realm3dCreateGeometry() {},
      realm3dCreateModel() {},
      realm3dSetModelMorphWeights(_realm: number, id: number) {
        sentWeights.push(id);
      }
    } as unknown as GalfusEngine;
    realm.bindEngine(engine);
    realm.sync({ frameId: 1, time: 0, dt: 0, engine });
    expect(sentWeights).toEqual([]);
  });

  it('cleans updated and pending resources during reset and dispose', () => {
    const uploaded: number[] = [];
    const removed: number[] = [];
    const engine = {
      realm3dCreate() {},
      realm3dDestroy() {},
      realm3dCreateGeometry(_realm: number, id: number) {
        uploaded.push(id);
      },
      realm3dDestroyGeometry(_realm: number, id: number) {
        removed.push(id);
      }
    } as unknown as GalfusEngine;
    const realm = new Realm3D(1);
    realm.bindEngine(engine);
    const data = { positions: new Float32Array([0, 0, 0]) };
    const first = realm.createGeometry(data).geometryId;
    realm.flush();
    realm.updateGeometry(first, data);
    realm.reset();
    realm.flush();
    expect(uploaded).toEqual([first]);
    expect(removed).toEqual([first]);
    const second = realm.createGeometry(data).geometryId;
    realm.flush();
    realm.updateGeometry(second, data);
    realm.dispose();
    realm.flush();
    expect(uploaded).toEqual([first, second]);
    expect(removed).toEqual([first, second]);
  });
});
