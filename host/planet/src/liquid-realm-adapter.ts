import type { Model3DComponent, Realm3D } from '@galfus/engine';
import { LIQUID_FLOW_EFFECT } from './liquid-effect';
import { buildLiquidMesh, type LiquidFlowMode, type LiquidSurfaceSource } from './liquid-mesh';
import type { VoxelCoord } from './types';
import { finite } from './validation';

export interface LiquidRenderOptions {
  readonly color?: readonly [number, number, number, number];
  readonly frequency?: number;
  readonly speed?: number;
  readonly contrast?: number;
  readonly surfaceThreshold?: number;
  readonly smoothing?: number;
  readonly flatShading?: boolean;
  readonly flowMode?: LiquidFlowMode;
  /** Minimum time between chunk uploads; overdue work bypasses this interval. */
  readonly minIntervalSeconds?: number;
  /** Lag warning threshold, not a guarantee under an insufficient work budget. */
  readonly maxLagSeconds?: number;
  readonly origin?: VoxelCoord;
}
type Region = {
  coord: VoxelCoord;
  geometryId?: number;
  entity?: number;
  release: () => void;
  removing: boolean;
  lastPublishedAt?: number;
  publishedRevision: number | null;
};
export interface LiquidRenderStats {
  readonly pendingRegions: number;
  readonly oldestPendingSeconds: number;
  readonly overdue: boolean;
  readonly lastMeshMs: number;
  readonly lastUploadMs: number;
  readonly lastUploadBytes: number;
}
const key = (coord: VoxelCoord) => coord.join(',');

/** Liquid-only render resources; no collision shapes are created. */
export class LiquidRealmAdapter {
  readonly materialId: number;
  readonly flowMode: LiquidFlowMode;
  readonly surfaceThreshold: number;
  readonly smoothing: number;
  readonly flatShading: boolean;
  readonly minIntervalSeconds: number;
  readonly maxLagSeconds: number;
  private readonly regions = new Map<string, Region>();
  private readonly pending = new Map<string, number | undefined>();
  private lastObservedRevision: number;
  private lastNow = 0;
  private origin: VoxelCoord;
  private disposed = false;
  private lastMeshMs = 0;
  private lastUploadMs = 0;
  private lastUploadBytes = 0;

  constructor(
    readonly liquid: LiquidSurfaceSource,
    readonly realm: Realm3D,
    options: LiquidRenderOptions = {}
  ) {
    if (!realm.transport) throw new Error('LiquidRealmAdapter requires a bound Realm3D');
    const color = options.color ?? [0.05, 0.35, 0.7, 0.75];
    if (color.length !== 4) throw new Error('Liquid color must have four components');
    color.forEach((v) => finite(v, 'color', 0, 1));
    const frequency = options.frequency ?? 4,
      speed = options.speed ?? 3,
      contrast = options.contrast ?? 0.5;
    finite(frequency, 'frequency', 0);
    finite(speed, 'speed', 0);
    finite(contrast, 'contrast', 0, 1);
    this.surfaceThreshold = options.surfaceThreshold ?? 0.05;
    finite(this.surfaceThreshold, 'surfaceThreshold', Number.MIN_VALUE, 1);
    if (this.surfaceThreshold === 1) throw new RangeError('surfaceThreshold must be less than 1');
    this.smoothing = options.smoothing ?? 0;
    finite(this.smoothing, 'smoothing', 0, 1);
    this.flatShading = options.flatShading ?? false;
    if (typeof this.flatShading !== 'boolean') throw new TypeError('Invalid flatShading');
    this.flowMode = options.flowMode ?? 'cell';
    if (this.flowMode !== 'cell' && this.flowMode !== 'chunk')
      throw new Error('Invalid liquid flow mode');
    this.minIntervalSeconds = options.minIntervalSeconds ?? 0;
    this.maxLagSeconds = options.maxLagSeconds ?? 0.25;
    finite(this.minIntervalSeconds, 'minIntervalSeconds', 0);
    finite(this.maxLagSeconds, 'maxLagSeconds', 0);
    this.origin = this.validateOrigin(options.origin ?? [0, 0, 0]);
    this.lastObservedRevision = liquid.world.revision;
    this.materialId = realm.createMaterial({
      baseColor: [...color],
      surfaceType: color[3] < 1 ? 'transparent' : 'opaque',
      side: 'double',
      roughness: 0.2,
      metallic: 0,
      shaderEffect: LIQUID_FLOW_EFFECT,
      customParams: [[frequency, speed, contrast, 0]]
    }).materialId;
  }
  private check(): void {
    if (this.disposed) throw new Error('LiquidRealmAdapter is disposed');
  }
  private validateOrigin(origin: VoxelCoord): VoxelCoord {
    if (origin.length !== 3 || origin.some((v) => !Number.isFinite(v)))
      throw new Error('Invalid origin');
    return [...origin] as VoxelCoord;
  }
  private position(coord: VoxelCoord): [number, number, number] {
    const scale = this.liquid.world.chunkSize * this.liquid.world.cellSize;
    const position: [number, number, number] = [
      coord[0] * scale - this.origin[0],
      coord[1] * scale - this.origin[1],
      coord[2] * scale - this.origin[2]
    ];
    if (position.some((v) => !Number.isFinite(Math.fround(v))))
      throw new RangeError('Region position exceeds f32 range');
    return position;
  }
  private enqueue(id: string): void {
    if (!this.pending.has(id)) this.pending.set(id, undefined);
  }
  addRegion(coord: VoxelCoord): void {
    this.check();
    const id = key(coord),
      existing = this.regions.get(id);
    if (existing?.removing) throw new Error('Region removal is pending');
    if (!existing)
      this.regions.set(id, {
        coord: [...coord] as VoxelCoord,
        release: this.liquid.world.retainChunk(coord),
        removing: false,
        publishedRevision: null
      });
    this.enqueue(id);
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
    for (const id of this.regions.keys()) this.enqueue(id);
  }
  getRegion(coord: VoxelCoord):
    | Readonly<{
        geometryId?: number;
        entity?: number;
        publishedRevision: number | null;
        removing: boolean;
      }>
    | undefined {
    this.check();
    const region = this.regions.get(key(coord));
    return region
      ? {
          geometryId: region.geometryId,
          entity: region.entity,
          publishedRevision: region.publishedRevision,
          removing: region.removing
        }
      : undefined;
  }
  /** Caller supplies monotonic seconds; at most maxRegions are built and published per call. */
  sync(nowSeconds: number, maxRegions = Infinity): number {
    this.check();
    finite(nowSeconds, 'nowSeconds', 0);
    if (nowSeconds < this.lastNow) throw new RangeError('nowSeconds must be monotonic');
    if (maxRegions !== Infinity && (!Number.isSafeInteger(maxRegions) || maxRegions < 0))
      throw new RangeError('Invalid region budget');
    this.lastNow = nowSeconds;
    const revision = this.liquid.world.revision;
    if (revision !== this.lastObservedRevision) {
      for (const id of this.regions.keys()) this.enqueue(id);
      this.lastObservedRevision = revision;
    }
    for (const [id, since] of this.pending)
      if (since === undefined) this.pending.set(id, nowSeconds);
    let processed = 0;
    try {
      for (const [id, since] of this.pending) {
        if (processed >= maxRegions) break;
        const region = this.regions.get(id)!;
        if (
          !region.removing &&
          region.lastPublishedAt !== undefined &&
          nowSeconds - region.lastPublishedAt < this.minIntervalSeconds &&
          nowSeconds - since! < this.maxLagSeconds
        )
          continue;
        if (region.removing) {
          this.realm.flush();
          region.release();
          this.regions.delete(id);
          this.pending.delete(id);
          processed++;
          continue;
        }
        const start = performance.now();
        const mesh = buildLiquidMesh(this.liquid, region.coord, {
          flowMode: this.flowMode,
          surfaceThreshold: this.surfaceThreshold,
          smoothing: this.smoothing,
          flatShading: this.flatShading
        });
        this.lastMeshMs = performance.now() - start;
        if (mesh.revision !== this.liquid.world.revision)
          throw new Error('World changed during liquid meshing');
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
        this.realm.flush();
        this.lastUploadMs = performance.now() - uploadStart;
        this.lastUploadBytes = (data.positions.length / 3) * 136 + (data.indices?.byteLength ?? 0);
        region.lastPublishedAt = nowSeconds;
        region.publishedRevision = mesh.revision;
        this.pending.delete(id);
        processed++;
      }
    } catch (error) {
      for (const [id, region] of this.regions) {
        this.enqueue(id);
        region.publishedRevision = null;
      }
      throw error;
    }
    return processed;
  }
  stats(nowSeconds = this.lastNow): LiquidRenderStats {
    this.check();
    finite(nowSeconds, 'nowSeconds', this.lastNow);
    let oldest = 0;
    for (const since of this.pending.values())
      if (since !== undefined) oldest = Math.max(oldest, nowSeconds - since);
    return {
      pendingRegions: this.pending.size,
      oldestPendingSeconds: oldest,
      overdue: this.pending.size > 0 && oldest >= this.maxLagSeconds,
      lastMeshMs: this.lastMeshMs,
      lastUploadMs: this.lastUploadMs,
      lastUploadBytes: this.lastUploadBytes
    };
  }
  removeRegion(coord: VoxelCoord): void {
    this.check();
    const id = key(coord),
      region = this.regions.get(id);
    if (!region) return;
    this.stageRemoval(id, region);
    this.sync(this.lastNow);
  }
  private stageRemoval(id: string, region: Region): void {
    if (!region.removing) {
      if (region.entity !== undefined) this.realm.destroyEntity(region.entity);
      if (region.geometryId !== undefined) this.realm.destroyGeometry(region.geometryId);
      region.removing = true;
    }
    this.enqueue(id);
  }
  dispose(): void {
    if (this.disposed) return;
    for (const [id, region] of this.regions) this.stageRemoval(id, region);
    this.sync(this.lastNow);
    this.realm.destroyMaterial(this.materialId);
    this.realm.flush();
    this.disposed = true;
  }
}
