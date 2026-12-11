import type { Model3DComponent, Realm3D } from '@galfus/engine';
import {
  buildPlanetMesh,
  DEFAULT_MESH_CONNECTIVITY,
  type MaterialColor,
  type PlanetMesh,
  type PlanetMeshOptions
} from './mesh';
import type { VoxelCoord } from './types';
import { VoxelWorld } from './world';

type Region = {
  coord: VoxelCoord;
  geometryId?: number;
  entity?: number;
  collider?: number;
  body: boolean;
  removing: boolean;
  publishedRevision: number | null;
  signature: string | null;
  releaseChunk: () => void;
};
export type PlanetRegionStatus = Readonly<Omit<Region, 'releaseChunk' | 'signature'>>;
const key = (p: VoxelCoord) => p.join(',');

/** Publishes registered chunks through a bound Realm3D; owns its models, geometries and colliders. */
export class PlanetRealmAdapter {
  private readonly regions = new Map<string, Region>();
  private readonly pending = new Set<string>();
  private origin: VoxelCoord;
  private disposed = false;
  constructor(
    readonly world: VoxelWorld,
    readonly realm: Realm3D,
    readonly materialId: number,
    readonly color?: MaterialColor,
    origin: VoxelCoord = [0, 0, 0],
    /** Optional mesh transformation, also reflected in the collider. */
    readonly transformMesh?: (mesh: PlanetMesh, coord: VoxelCoord) => PlanetMesh,
    /** Options used when constructing both render and collider geometry. */
    readonly meshOptions: PlanetMeshOptions = {}
  ) {
    if (!realm.transport) throw new Error('PlanetRealmAdapter requires a bound Realm3D');
    if (!Number.isInteger(materialId) || materialId <= 0 || materialId >= 4294901761)
      throw new RangeError('Invalid material ID');
    this.origin = this.validateOrigin(origin);
  }

  private validateOrigin(origin: VoxelCoord): VoxelCoord {
    if (origin.length !== 3 || origin.some((n) => !Number.isFinite(n)))
      throw new RangeError('Origin must have three finite components');
    return [...origin] as VoxelCoord;
  }
  private check(): void {
    if (this.disposed) throw new Error('PlanetRealmAdapter is disposed');
  }
  private position(coord: VoxelCoord): [number, number, number] {
    const scale = this.world.chunkSize * this.world.cellSize;
    const p: [number, number, number] = [
      coord[0] * scale - this.origin[0],
      coord[1] * scale - this.origin[1],
      coord[2] * scale - this.origin[2]
    ];
    if (p.some((v) => !Number.isFinite(Math.fround(v))))
      throw new RangeError('Region position exceeds f32 range');
    return p;
  }
  addRegion(coord: VoxelCoord): void {
    this.check();
    const id = key(coord);
    if (this.regions.get(id)?.removing) throw new Error('Region removal is pending');
    if (!this.regions.has(id))
      this.regions.set(id, {
        coord: [...coord] as VoxelCoord,
        body: false,
        removing: false,
        publishedRevision: null,
        signature: null,
        releaseChunk: this.world.retainChunk(coord)
      });
    this.pending.add(id);
  }
  get pendingCount(): number {
    this.check();
    return this.pending.size;
  }
  getRegion(coord: VoxelCoord): PlanetRegionStatus | undefined {
    this.check();
    const found = this.regions.get(key(coord));
    if (!found) return undefined;
    const { releaseChunk: _releaseChunk, signature: _signature, ...status } = found;
    return { ...status, coord: [...found.coord] as VoxelCoord };
  }
  /** Rebase existing models. Call sync before relying on rendered or collision positions. */
  setOrigin(origin: VoxelCoord): void {
    this.check();
    const previous = this.origin;
    this.origin = this.validateOrigin(origin);
    try {
      for (const region of this.regions.values()) this.position(region.coord);
    } catch (error) {
      this.origin = previous;
      throw error;
    }
    for (const id of this.regions.keys()) this.pending.add(id);
  }
  /** Revisions covering the expanded sampling halo of optional filters. */
  private dependencySignature(coord: VoxelCoord): string {
    const size = this.world.chunkSize;
    const reach =
      1 +
      (this.meshOptions.smoothing ? 1 : 0) +
      ((this.meshOptions.connectivity ?? DEFAULT_MESH_CONNECTIVITY) ? 1 : 0);
    const min = Math.floor(-reach / size),
      max = Math.floor((size + reach) / size);
    const versions: number[] = [];
    for (let z = min; z <= max; z++)
      for (let y = min; y <= max; y++)
        for (let x = min; x <= max; x++)
          versions.push(this.world.solidRevision([coord[0] + x, coord[1] + y, coord[2] + z]));
    return versions.join(',');
  }
  /** Consume the world's dirty queue. One adapter must own this queue. Flushes each region separately. */
  sync(maxRegions = Infinity): number {
    this.check();
    if (maxRegions !== Infinity && (!Number.isSafeInteger(maxRegions) || maxRegions < 0))
      throw new RangeError('maxRegions must be a nonnegative integer or Infinity');
    let processed = 0;
    if (this.meshOptions.smoothing || (this.meshOptions.connectivity ?? DEFAULT_MESH_CONNECTIVITY))
      for (const [id, region] of this.regions)
        if (!region.removing && this.dependencySignature(region.coord) !== region.signature)
          this.pending.add(id);
    for (const coord of this.world.takeDirtyChunks())
      if (this.regions.has(key(coord))) this.pending.add(key(coord));
    try {
      for (const id of this.pending) {
        if (processed >= maxRegions) break;
        const region = this.regions.get(id)!;
        if (region.removing) {
          this.realm.flush();
          region.releaseChunk();
          this.regions.delete(id);
          this.pending.delete(id);
          processed++;
          continue;
        }
        const source = buildPlanetMesh(this.world, region.coord, this.color, this.meshOptions);
        const mesh = this.transformMesh?.(source, region.coord) ?? source;
        if (mesh.revision !== this.world.revision) throw new Error('World changed during meshing');
        const data = mesh.positions.length
          ? mesh
          : { positions: new Float32Array([0, 0, 0]), indices: new Uint32Array(0) };
        const position = this.position(region.coord);
        if (region.geometryId === undefined)
          region.geometryId = this.realm.createGeometry(data).geometryId;
        else this.realm.updateGeometry(region.geometryId, data);
        if (region.entity === undefined)
          region.entity = this.realm.createModel(
            { geometryId: region.geometryId, materialId: this.materialId },
            { position }
          );
        else
          this.realm.world
            .getComponent<Model3DComponent>(region.entity, 'Model3D')!
            .setPosition(...position);
        if (region.collider === undefined)
          region.collider = this.realm.addCollider(region.entity, {
            type: 'triMesh',
            geometryId: region.geometryId
          });
        if (!region.body) {
          this.realm.physics.addRigidBody(region.entity, { type: 'fixed' });
          region.body = true;
        }
        this.realm.flush();
        region.publishedRevision = mesh.revision;
        region.signature = this.dependencySignature(region.coord);
        this.pending.delete(id);
        processed++;
      }
    } catch (error) {
      // A flush may have partially committed unrelated resources: republish every managed region.
      for (const [id, region] of this.regions) {
        this.pending.add(id);
        region.publishedRevision = null;
        region.signature = null;
      }
      throw error;
    }
    return processed;
  }
  removeRegion(coord: VoxelCoord): void {
    this.check();
    const id = key(coord),
      region = this.regions.get(id);
    if (!region) return;
    this.stageRemoval(id, region);
    this.sync();
  }
  private stageRemoval(id: string, region: Region): void {
    if (!region.removing) {
      if (region.entity !== undefined) this.realm.destroyEntity(region.entity);
      if (region.geometryId !== undefined) this.realm.destroyGeometry(region.geometryId);
      region.removing = true;
    }
    this.pending.add(id);
  }
  dispose(): void {
    if (this.disposed) return;
    for (const [id, region] of this.regions) this.stageRemoval(id, region);
    this.sync();
    this.disposed = true;
  }
}
