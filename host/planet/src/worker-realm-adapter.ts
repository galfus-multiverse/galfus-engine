import type { Model3DComponent, Realm3D } from '@galfus/engine';
import type { LiquidMeshOptions } from './liquid-mesh';
import type { PlanetMeshOptions } from './mesh';
import { PlanetWorkerClient } from './worker-client';
import type { PlanetWorkerMaterialColor } from './worker-types';
import type { VoxelCoord } from './types';
import { finite, integer } from './validation';

export interface PlanetWorkerRenderOptions {
  readonly surface?: 'solid' | 'primary' | 'secondary';
  readonly origin?: VoxelCoord;
  readonly liquid?: LiquidMeshOptions;
  readonly solid?: PlanetMeshOptions;
  readonly materialColors?: readonly PlanetWorkerMaterialColor[];
}
export interface PlanetWorkerRenderStats {
  readonly pendingRegions: number;
  readonly syncInFlight: boolean;
  /** Time awaiting the latest mesh request, including worker and message latency. */
  readonly lastMeshRoundTripMs: number;
  /** Main-thread SDK geometry preparation and flush time, excluding GPU completion. */
  readonly lastUploadMs: number;
  readonly lastUploadBytes: number;
}
type Region = {
  coord: VoxelCoord;
  geometryId?: number;
  entity?: number;
  collider?: number;
  body: boolean;
  removing: boolean;
  publishedRevision: number | null;
};
const key = (coord: VoxelCoord) => coord.join(',');

/** Publish worker-generated geometry through the SDK; the caller owns the material and worker. */
export class PlanetWorkerRealmAdapter {
  private readonly regions = new Map<string, Region>();
  private readonly pending = new Set<string>();
  private readonly surface: 'solid' | 'primary' | 'secondary';
  private readonly liquid?: LiquidMeshOptions;
  private readonly solid?: PlanetMeshOptions;
  private readonly materialColors?: readonly PlanetWorkerMaterialColor[];
  private readonly scale: number;
  private origin: VoxelCoord;
  private observed: number | null;
  private disposed = false;
  private syncing = false;
  private lastMeshRoundTripMs = 0;
  private lastUploadMs = 0;
  private lastUploadBytes = 0;
  constructor(
    readonly client: PlanetWorkerClient,
    readonly realm: Realm3D,
    readonly materialId: number,
    chunkSize: number,
    cellSize: number,
    options: PlanetWorkerRenderOptions = {}
  ) {
    if (!realm.transport) throw new Error('PlanetWorkerRealmAdapter requires a bound Realm3D');
    integer(materialId, 'materialId', 1, 4294901760);
    integer(chunkSize, 'chunkSize', 1, 128);
    finite(cellSize, 'cellSize', Number.MIN_VALUE);
    this.scale = chunkSize * cellSize;
    if (!Number.isFinite(this.scale)) throw new RangeError('Invalid chunk scale');
    this.surface = options.surface ?? 'solid';
    if (!['solid', 'primary', 'secondary'].includes(this.surface))
      throw new Error('Invalid surface');
    this.liquid = options.liquid ? { ...options.liquid } : undefined;
    this.solid = options.solid ? { ...options.solid } : undefined;
    this.materialColors = options.materialColors?.map((entry) => ({
      materialId: entry.materialId,
      color: [...entry.color] as [number, number, number, number]
    }));
    this.origin = this.validateOrigin(options.origin ?? [0, 0, 0]);
    this.observed = client.revision;
  }
  private check(): void {
    if (this.disposed) throw new Error('PlanetWorkerRealmAdapter is disposed');
  }
  private validateOrigin(origin: VoxelCoord): VoxelCoord {
    if (origin.length !== 3 || origin.some((v) => !Number.isFinite(v)))
      throw new Error('Invalid origin');
    return [...origin] as VoxelCoord;
  }
  private position(coord: VoxelCoord): [number, number, number] {
    const position: [number, number, number] = [
      coord[0] * this.scale - this.origin[0],
      coord[1] * this.scale - this.origin[1],
      coord[2] * this.scale - this.origin[2]
    ];
    if (position.some((value) => !Number.isFinite(Math.fround(value))))
      throw new RangeError('Region position exceeds f32 range');
    return position;
  }
  addRegion(coord: VoxelCoord): void {
    this.check();
    if (coord.length !== 3 || coord.some((n) => !Number.isSafeInteger(n)))
      throw new Error('Invalid chunk coordinate');
    this.position(coord);
    const id = key(coord),
      existing = this.regions.get(id);
    if (existing?.removing) throw new Error('Region removal is pending');
    if (!existing)
      this.regions.set(id, {
        coord: [...coord] as VoxelCoord,
        body: false,
        removing: false,
        publishedRevision: null
      });
    this.pending.add(id);
  }
  get pendingCount(): number {
    this.check();
    return this.pending.size;
  }
  stats(): PlanetWorkerRenderStats {
    this.check();
    return {
      pendingRegions: this.pending.size,
      syncInFlight: this.syncing,
      lastMeshRoundTripMs: this.lastMeshRoundTripMs,
      lastUploadMs: this.lastUploadMs,
      lastUploadBytes: this.lastUploadBytes
    };
  }
  getRegion(coord: VoxelCoord): Readonly<Region> | undefined {
    this.check();
    const region = this.regions.get(key(coord));
    return region ? { ...region, coord: [...region.coord] as VoxelCoord } : undefined;
  }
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
  /** Publish at most maxRegions; stale or concurrently superseded meshes remain pending. */
  async sync(maxRegions = Infinity): Promise<number> {
    this.check();
    if (this.syncing) throw new Error('An adapter sync is already in progress');
    if (maxRegions !== Infinity && (!Number.isSafeInteger(maxRegions) || maxRegions < 0))
      throw new RangeError('maxRegions must be a nonnegative integer or Infinity');
    if (this.client.revision === null) throw new Error('Worker is not initialized');
    if (this.client.revision !== this.observed) {
      for (const id of this.regions.keys()) this.pending.add(id);
      this.observed = this.client.revision;
    }
    if (this.client.inFlight) return 0;
    this.syncing = true;
    let processed = 0;
    try {
      for (const id of this.pending) {
        if (processed >= maxRegions || this.client.inFlight) break;
        const region = this.regions.get(id)!;
        if (region.removing) {
          this.realm.flush();
          this.regions.delete(id);
          this.pending.delete(id);
          processed++;
          continue;
        }
        const meshStart = performance.now();
        const result = await this.client.request({
          kind: 'mesh',
          surface: this.surface,
          coord: region.coord,
          options: this.liquid,
          solidOptions: this.solid,
          colors: this.materialColors
        });
        this.lastMeshRoundTripMs = performance.now() - meshStart;
        if (
          region.removing ||
          result.revision === null ||
          result.value.revision !== result.revision ||
          !this.client.isCurrent(result.revision)
        )
          break;
        const mesh = result.value;
        const data = mesh.positions.length
          ? mesh
          : { positions: new Float32Array([0, 0, 0]), indices: new Uint32Array(0) };
        const position = this.position(region.coord),
          uploadStart = performance.now();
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
        if (this.surface === 'solid') {
          if (region.collider === undefined)
            region.collider = this.realm.addCollider(region.entity, {
              type: 'triMesh',
              geometryId: region.geometryId
            });
          if (!region.body) {
            this.realm.physics.addRigidBody(region.entity, { type: 'fixed' });
            region.body = true;
          }
        }
        this.realm.flush();
        this.lastUploadMs = performance.now() - uploadStart;
        this.lastUploadBytes = (data.positions.length / 3) * 136 + (data.indices?.byteLength ?? 0);
        region.publishedRevision = result.revision;
        this.pending.delete(id);
        processed++;
      }
      return processed;
    } catch (error) {
      for (const [id, region] of this.regions) {
        this.pending.add(id);
        region.publishedRevision = null;
      }
      throw error;
    } finally {
      this.syncing = false;
    }
  }
  removeRegion(coord: VoxelCoord): void {
    this.check();
    const id = key(coord),
      region = this.regions.get(id);
    if (!region) return;
    if (!region.removing) {
      if (region.entity !== undefined) this.realm.destroyEntity(region.entity);
      if (region.geometryId !== undefined) this.realm.destroyGeometry(region.geometryId);
      region.removing = true;
    }
    this.pending.add(id);
  }
  /** Flushes pending removals; cannot be called while sync is in flight. */
  dispose(): void {
    if (this.disposed) return;
    if (this.syncing) throw new Error('Cannot dispose while adapter sync is in flight');
    for (const region of this.regions.values()) this.removeRegion(region.coord);
    this.realm.flush();
    this.regions.clear();
    this.pending.clear();
    this.disposed = true;
  }
}
