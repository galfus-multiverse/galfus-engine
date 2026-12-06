import { PlanetScheduler, type RegionStepLease } from './scheduler';
import type { VoxelCoord } from './types';
import { integer } from './validation';
import { VoxelWorld } from './world';

export interface CompactionChange {
  readonly position: VoxelCoord;
  /** Target compaction in the inclusive range 0..255. */
  readonly compaction: number;
}
export interface CompactionOptions {
  /** Maximum number of cells in one all-or-nothing job. */
  readonly maxChangesPerStep?: number;
}

/**
 * Applies host-selected compaction without changing solid mass. The bounded policy
 * rejects the entire job if quantization, capacity, or trapped liquid prevents it.
 */
export class CompactionSimulation {
  readonly maxChangesPerStep: number;
  private disposed = false;
  constructor(
    readonly world: VoxelWorld,
    options: CompactionOptions = {}
  ) {
    this.maxChangesPerStep = options.maxChangesPerStep ?? 4096;
    integer(this.maxChangesPerStep, 'maxChangesPerStep', 1, 1_048_576);
  }
  /** Changes must belong to the lease; the caller retains them until the job commits or is cancelled. */
  step(
    scheduler: PlanetScheduler,
    lease: RegionStepLease,
    changes: readonly CompactionChange[]
  ): boolean {
    if (this.disposed) throw new Error('CompactionSimulation is disposed');
    if (scheduler.world !== this.world) throw new Error('Scheduler belongs to a different world');
    if (!scheduler.isCurrent(lease)) {
      scheduler.complete(lease);
      return false;
    }
    let acknowledged = false;
    try {
      if (this.world.revision >= Number.MAX_SAFE_INTEGER)
        throw new Error('World revisions exhausted');
      if (changes.length > this.maxChangesPerStep)
        throw new RangeError('Compaction change limit exceeded');
      const regions = new Set(lease.regions.map((p) => p.join(','))),
        size = this.world.chunkSize;
      const seen = new Set<string>();
      const batch = changes.map(({ position, compaction }) => {
        if (position.length !== 3) throw new RangeError('Expected three coordinates');
        for (const value of position)
          integer(value, 'coordinate', -Number.MAX_SAFE_INTEGER, Number.MAX_SAFE_INTEGER);
        integer(compaction, 'compaction', 0, 255);
        const id = position.join(',');
        if (seen.has(id)) throw new Error('Duplicate compaction cell');
        seen.add(id);
        if (!regions.has(position.map((v) => Math.floor(v / size)).join(',')))
          throw new Error('Compaction cell outside leased regions');
        const old = this.world.sampleCell(position);
        if (!old.occupancy) throw new Error('Cannot compact an empty cell');
        const oldDensity = this.world.materials.effective(old.materialId, old.compaction).density;
        const density = this.world.materials.effective(old.materialId, compaction).density;
        if (!(oldDensity > 0) || !(density > 0))
          throw new Error('Compaction requires positive material density');
        const occupancy = Math.round((old.occupancy * oldDensity) / density);
        if (occupancy < 1 || occupancy > 255)
          throw new RangeError('Compaction exceeds solid capacity');
        const before = old.occupancy * oldDensity,
          after = occupancy * density;
        if (
          !Number.isFinite(before) ||
          !Number.isFinite(after) ||
          Math.abs(before - after) > Math.max(before, after) * Number.EPSILON * 8
        )
          throw new Error('Compaction cannot represent conserved solid mass');
        return { position, cell: { materialId: old.materialId, occupancy, compaction } };
      });
      const commit = this.world.prepareSolidBatch(batch);
      if (!scheduler.complete(lease)) return false;
      acknowledged = true;
      commit();
      return true;
    } catch (error) {
      // complete() is the final synchronous action before commit, which cannot be
      // invalidated by another task within the same JavaScript turn.
      if (!acknowledged) scheduler.retry(lease);
      throw error;
    }
  }
  dispose(): void {
    this.disposed = true;
  }
}
