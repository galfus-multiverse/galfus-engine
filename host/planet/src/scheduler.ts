import type { VoxelCoord } from './types';
import { integer } from './validation';
import { VoxelWorld } from './world';

export type RegionMode = 'active' | 'reduced' | 'paused';
export interface RegionStepLease {
  readonly jobId: number;
  readonly leaseId: number;
  readonly tick: number;
  readonly worldRevision: number;
  readonly regions: readonly VoxelCoord[];
}
export interface PlanetSchedulerOptions {
  readonly maxRegions?: number;
  readonly maxPending: number;
  /** Reduced regions can run at most once on every Nth scheduler tick. */
  readonly reducedInterval?: number;
}
export interface PlanetSchedulerStats {
  readonly activeRegions: number;
  readonly reducedRegions: number;
  readonly pausedRegions: number;
  readonly queuedJobs: number;
  readonly inFlightJobs: number;
  readonly pendingJobs: number;
  readonly maxPending: number;
  readonly tick: number;
}
type Region = {
  coord: VoxelCoord;
  mode: RegionMode;
  lastCompletedTick: number;
  release: () => void;
};
type Job = { id: number; regions: readonly VoxelCoord[] };
const key = (coord: VoxelCoord) => coord.join(',');

/** Bounded scheduler for caller-provided atomic region work; it does not simulate or apply world changes. */
export class PlanetScheduler {
  readonly maxRegions: number;
  readonly maxPending: number;
  readonly reducedInterval: number;
  private readonly regions = new Map<string, Region>();
  private readonly queue: Job[] = [];
  private inFlight: { job: Job; lease: RegionStepLease } | undefined;
  private tickValue = 0;
  private nextJob = 1;
  private nextLease = 1;
  private disposed = false;

  constructor(
    readonly world: VoxelWorld,
    options: PlanetSchedulerOptions
  ) {
    this.maxRegions = options.maxRegions ?? world.maxChunks;
    this.maxPending = options.maxPending;
    this.reducedInterval = options.reducedInterval ?? 4;
    integer(this.maxRegions, 'maxRegions', 1, world.maxChunks);
    integer(this.maxPending, 'maxPending', 1, Number.MAX_SAFE_INTEGER);
    integer(this.reducedInterval, 'reducedInterval', 1, Number.MAX_SAFE_INTEGER);
  }
  private check(): void {
    if (this.disposed) throw new Error('PlanetScheduler is disposed');
  }
  get tick(): number {
    this.check();
    return this.tickValue;
  }
  get pendingCount(): number {
    this.check();
    return this.queue.length + (this.inFlight ? 1 : 0);
  }
  get regionCount(): number {
    this.check();
    return this.regions.size;
  }
  /** Snapshot backlog and region policies without claiming or modifying any job. */
  stats(): PlanetSchedulerStats {
    this.check();
    let activeRegions = 0,
      reducedRegions = 0,
      pausedRegions = 0;
    for (const region of this.regions.values()) {
      if (region.mode === 'active') activeRegions++;
      else if (region.mode === 'reduced') reducedRegions++;
      else pausedRegions++;
    }
    return {
      activeRegions,
      reducedRegions,
      pausedRegions,
      queuedJobs: this.queue.length,
      inFlightJobs: this.inFlight ? 1 : 0,
      pendingJobs: this.pendingCount,
      maxPending: this.maxPending,
      tick: this.tickValue
    };
  }

  /** Register or update a region. Registered regions are pinned until unregistered/disposed. */
  setMode(coord: VoxelCoord, mode: RegionMode): void {
    this.check();
    if (mode !== 'active' && mode !== 'reduced' && mode !== 'paused')
      throw new Error('Invalid region mode');
    const id = key(coord);
    const existing = this.regions.get(id);
    if (this.inFlight?.job.regions.some((p) => key(p) === id))
      throw new Error('Region has an in-flight job');
    if (existing) {
      existing.mode = mode;
      return;
    }
    if (this.regions.size >= this.maxRegions) throw new Error('Scheduler region limit reached');
    const release = this.world.retainChunk(coord);
    this.regions.set(id, {
      coord: Object.freeze([...coord]) as VoxelCoord,
      mode,
      lastCompletedTick: -1,
      release
    });
  }
  getMode(coord: VoxelCoord): RegionMode | undefined {
    this.check();
    return this.regions.get(key(coord))?.mode;
  }
  unregister(coord: VoxelCoord): boolean {
    this.check();
    const id = key(coord);
    const region = this.regions.get(id);
    if (!region) return false;
    const references = (job: Job) => job.regions.some((p) => key(p) === id);
    if (this.queue.some(references) || (this.inFlight && references(this.inFlight.job)))
      throw new Error('Region has pending work');
    this.regions.delete(id);
    region.release();
    return true;
  }
  /** Queue a single all-or-nothing region group; callers are responsible for atomic state changes. */
  enqueue(regions: readonly VoxelCoord[]): number {
    this.check();
    if (!regions.length) throw new Error('A job requires at least one region');
    if (this.pendingCount >= this.maxPending) throw new Error('Scheduler pending limit reached');
    if (!Number.isSafeInteger(this.nextJob)) throw new Error('Scheduler job IDs exhausted');
    const unique = new Set<string>();
    const copy = regions.map((coord) => {
      const id = key(coord),
        region = this.regions.get(id);
      if (!region || unique.has(id)) throw new Error('Job regions must be registered and unique');
      unique.add(id);
      return region.coord;
    });
    const id = this.nextJob++;
    this.queue.push({ id, regions: Object.freeze(copy) });
    return id;
  }
  /** Ticks are caller-driven; paused regions do not accumulate implicit time or work. */
  advanceTick(): number {
    this.check();
    if (this.inFlight) throw new Error('Cannot advance while a job is in flight');
    if (this.tickValue === Number.MAX_SAFE_INTEGER) throw new Error('Scheduler ticks exhausted');
    return ++this.tickValue;
  }
  /** Claim one eligible group; earlier blocked jobs cannot be overtaken by jobs sharing a region. */
  claim(): RegionStepLease | undefined {
    this.check();
    if (this.inFlight) throw new Error('A scheduler job is already in flight');
    if (!Number.isSafeInteger(this.nextLease)) throw new Error('Scheduler lease IDs exhausted');
    const blocked = new Set<string>();
    for (let i = 0; i < this.queue.length; i++) {
      const job = this.queue[i]!;
      const allowed = job.regions.every((coord) => {
        const id = key(coord),
          region = this.regions.get(id)!;
        return (
          !blocked.has(id) &&
          region.mode !== 'paused' &&
          region.lastCompletedTick !== this.tickValue &&
          (region.mode !== 'reduced' || this.tickValue % this.reducedInterval === 0)
        );
      });
      if (!allowed) {
        for (const coord of job.regions) blocked.add(key(coord));
        continue;
      }
      this.queue.splice(i, 1);
      const lease: RegionStepLease = Object.freeze({
        jobId: job.id,
        leaseId: this.nextLease++,
        tick: this.tickValue,
        worldRevision: this.world.revision,
        regions: job.regions
      });
      this.inFlight = { job, lease };
      return lease;
    }
    return undefined;
  }
  private current(lease: RegionStepLease): { job: Job; lease: RegionStepLease } {
    this.check();
    if (!this.inFlight || lease !== this.inFlight.lease)
      throw new Error('Invalid or expired scheduler lease');
    return this.inFlight;
  }
  isCurrent(lease: RegionStepLease): boolean {
    this.current(lease);
    return lease.worldRevision === this.world.revision;
  }
  /** Acknowledges scheduling only. Stale leases are put back without losing work. */
  complete(lease: RegionStepLease): boolean {
    const active = this.current(lease);
    if (lease.worldRevision !== this.world.revision) {
      this.inFlight = undefined;
      this.queue.unshift(active.job);
      return false;
    }
    for (const coord of active.job.regions)
      this.regions.get(key(coord))!.lastCompletedTick = lease.tick;
    this.inFlight = undefined;
    return true;
  }
  retry(lease: RegionStepLease): void {
    const active = this.current(lease);
    this.inFlight = undefined;
    this.queue.unshift(active.job);
  }
  /** Explicitly cancel queued work; in-flight work must first be retried. */
  cancel(jobId: number): boolean {
    this.check();
    const index = this.queue.findIndex((job) => job.id === jobId);
    if (index < 0) return false;
    this.queue.splice(index, 1);
    return true;
  }
  dispose(): void {
    if (this.disposed) return;
    for (const region of this.regions.values()) region.release();
    this.regions.clear();
    this.queue.length = 0;
    this.inFlight = undefined;
    this.disposed = true;
  }
}
