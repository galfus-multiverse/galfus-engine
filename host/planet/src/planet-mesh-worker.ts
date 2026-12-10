import { type ChunkChanges, PlanetChunkReplica, type ReplicaChunk } from './chunk-replica';
import {
  chunkKey,
  containsChunk,
  type PlanetChunkBatch,
  type PlanetWorldInfo
} from './chunk-stream';
import type { LiquidMesh, LiquidMeshOptions } from './liquid-mesh';
import type { PlanetMesh, PlanetMeshOptions } from './mesh';
import { liquidMeshReach, meshNeighbors, solidMeshReach } from './mesh-dependencies';
import {
  buildMeshJob,
  meshArrays,
  type MeshJobResult,
  requestMeshJobs,
  serveMeshJobs
} from './planet-mesh-job';
import type { VoxelCoord } from './types';

export type PlanetSurface = 'solid' | 'primary' | 'secondary';
export type BufferMode = 'transfer' | 'shared';
type Color = readonly [number, number, number, number];
export interface PlanetMeshWorkerOptions {
  readonly solid?: {
    mesh?: PlanetMeshOptions;
    colors?: Readonly<Record<number, Color>>;
    flatShading?: boolean;
  };
  readonly primary?: LiquidMeshOptions;
  readonly secondary?: LiquidMeshOptions;
}

export interface PlanetMeshResult {
  readonly coord: VoxelCoord;
  readonly surface: PlanetSurface;
  readonly mesh: PlanetMesh | LiquidMesh | null;
}

export type PlanetMeshWorkerInput =
  | {
      kind: 'init';
      world: PlanetWorldInfo;
      options: PlanetMeshWorkerOptions;
      meshIntervalMs: number;
      mode: BufferMode;
      port: MessagePort;
      assistants?: readonly MessagePort[];
    }
  | { kind: 'compute'; world: PlanetWorldInfo; options: PlanetMeshWorkerOptions; port: MessagePort }
  | {
      kind: 'regions';
      visible: readonly VoxelCoord[];
      interest: readonly VoxelCoord[];
      view: number;
    }
  | { kind: 'ack'; id: number; accepted: boolean };

export type PlanetMeshWorkerOutput =
  | {
      kind: 'meshes';
      id: number;
      view: number;
      revision: number;
      meshMs: number;
      receivedAt: number;
      sharedHeader?: Int32Array;
      meshes: PlanetMeshResult[];
    }
  | { kind: 'resync'; coords: readonly VoxelCoord[] }
  | { kind: 'error'; message: string };

interface Job {
  readonly coord: VoxelCoord;
  readonly surface: PlanetSurface;
  readonly halo: ReadonlySet<string>;
  solid?: ReadonlySet<string>;
  liquid?: ReadonlySet<string>;
  cost?: number;
}

interface MeshGroup {
  readonly generation: number;
  readonly jobs: ReadonlySet<Job>;
  readonly output: Omit<Extract<PlanetMeshWorkerOutput, { kind: 'meshes' }>, 'id'>;
}

const surfaces = ['solid', 'primary', 'secondary'] as const;

/** The worker publishes one coherent mesh group at a time. The renderer
 * acknowledges it after staging every geometry, releasing its buffers. */
export function servePlanetMeshWorker(
  scope: Pick<Worker, 'addEventListener' | 'postMessage'>
): void {
  let world: PlanetWorldInfo,
    replica: PlanetChunkReplica,
    options: PlanetMeshWorkerOptions,
    mode: BufferMode;
  let generation = 0,
    view = 0,
    sequence = 0,
    awaiting = 0,
    running = false;
  let meshIntervalMs = 0,
    nextBuildAt = 0;
  let buildTimer: ReturnType<typeof setTimeout> | undefined;
  let receivedAt = performance.timeOrigin + performance.now();
  let interest = new Set<string>();
  const jobs = new Map<string, Job>();
  const dirty = new Set<string>();
  const missing = new Set<string>();
  // Let world and camera messages run between builds without timer clamping.
  const scheduler = new MessageChannel();
  let resume: (() => void) | undefined;
  scheduler.port1.onmessage = () => resume?.();
  const yieldBetweenJobs = () =>
    new Promise<void>((resolve) => {
      resume = resolve;
      scheduler.port2.postMessage(null);
    });
  let shared: SharedArrayBuffer | undefined;
  let awaitingJobs: ReadonlySet<Job> = new Set();
  let pending: MeshGroup | undefined;
  let assistants: readonly MessagePort[] = [];
  const fail = (error: unknown) => {
    scope.postMessage({
      kind: 'error',
      message: error instanceof Error ? error.message : String(error)
    } satisfies PlanetMeshWorkerOutput);
  };

  const invalidate = ({ coord, solid, liquids }: ChunkChanges) => {
    const key = chunkKey(coord);
    for (const [id, job] of jobs) {
      if (
        (solid && (job.solid ?? job.halo).has(key)) ||
        (liquids && job.surface !== 'solid' && (job.liquid ?? job.halo).has(key))
      )
        dirty.add(id);
    }
  };

  const publish = (message: Extract<PlanetMeshWorkerOutput, { kind: 'meshes' }>) => {
    const transfer: ArrayBuffer[] = [];
    if (mode === 'shared') {
      const bytes = message.meshes.reduce(
        (sum, entry) => sum + meshArrays(entry.mesh).reduce((n, array) => n + array.byteLength, 0),
        0
      );
      if (!shared || shared.byteLength < bytes + 4)
        shared = new SharedArrayBuffer(Math.max(bytes + 4, shared ? shared.byteLength * 2 : 4096));
      let offset = 4;
      const copy = <T extends Float32Array | Uint32Array>(values: T): T => {
        const Type = values.constructor as new (
          buffer: SharedArrayBuffer,
          offset: number,
          length: number
        ) => T;
        const view = new Type(shared!, offset, values.length);
        view.set(values);
        offset += values.byteLength;
        return view;
      };
      message.meshes = message.meshes.map((entry) => {
        const mesh = entry.mesh;
        if (!mesh) return entry;
        return {
          ...entry,
          mesh: {
            ...mesh,
            positions: copy(mesh.positions),
            normals: copy(mesh.normals),
            colors: copy(mesh.colors),
            indices: copy(mesh.indices),
            ...('uvs' in mesh && { uvs: copy(mesh.uvs), uv1: copy(mesh.uv1) })
          }
        };
      });
      const header = new Int32Array(shared, 0, 1);
      Atomics.store(header, 0, message.id | 0);
      message.sharedHeader = header;
    } else {
      for (const entry of message.meshes)
        for (const array of meshArrays(entry.mesh)) transfer.push(array.buffer as ArrayBuffer);
    }
    scope.postMessage(message, transfer);
  };

  const requeue = (discarded: ReadonlySet<Job>) => {
    for (const [id, job] of jobs) if (discarded.has(job)) dirty.add(id);
  };

  const flush = () => {
    if (!pending) return;
    if (pending.output.view !== view || pending.generation !== generation) {
      requeue(pending.jobs);
      pending = undefined;
      return;
    }
    if (awaiting) return;
    const group = pending;
    pending = undefined;
    awaiting = ++sequence;
    awaitingJobs = group.jobs;
    publish({ ...group.output, id: awaiting });
  };

  const pump = async () => {
    // With a rate limit, wait for the previous swap as well as the next build
    // slot. A second queued group could otherwise age behind a slower display.
    if (running || pending || (meshIntervalMs > 0 && awaiting) || !dirty.size) return;
    const delay = nextBuildAt - performance.now();
    if (delay > 0) {
      // Cell messages keep updating the replica during the wait. Capture only
      // when it is time to build, so intermediate revisions need no mesh.
      buildTimer ??= setTimeout(
        () => {
          buildTimer = undefined;
          void pump();
        },
        Math.min(Math.ceil(delay), 2_147_483_647)
      );
      return;
    }
    if (buildTimer !== undefined) {
      clearTimeout(buildTimer);
      buildTimer = undefined;
    }
    const plan = [...dirty];
    const snapshot = replica.snapshot();
    const currentView = view;
    const currentGeneration = generation;
    const inputTime = receivedAt;
    // Each connected update is built from one immutable snapshot. Wait for
    // all sampled regions before publishing any replacement on its borders.
    for (const id of plan)
      for (const key of jobs.get(id)!.halo)
        if (missing.has(key) || !snapshot.chunks.has(key)) return;
    running = true;
    const selected = plan.map((id) => jobs.get(id)!);
    for (const id of plan) dirty.delete(id);
    const later = new Map<string, ChunkChanges>();
    duringBuild = (change) => {
      const key = chunkKey(change.coord),
        previous = later.get(key);
      later.set(key, {
        ...change,
        solid: change.solid || !!previous?.solid,
        liquids: change.liquids || !!previous?.liquids
      });
    };
    try {
      const start = performance.now();
      nextBuildAt = start + meshIntervalMs;
      // Every lane reads the same captured revision. Keep one publication group
      // even when neighbouring chunks are reconstructed on different workers.
      const lanes = Array.from(
        { length: Math.min(assistants.length + 1, selected.length) },
        () => ({
          jobs: [] as Job[],
          cost: 0
        })
      );
      for (const job of selected.toSorted((a, b) => (b.cost ?? 1) - (a.cost ?? 1))) {
        const lane = lanes.reduce((best, next) => (next.cost < best.cost ? next : best));
        lane.jobs.push(job);
        lane.cost += job.cost ?? 1;
      }
      const results = new Map<Job, MeshJobResult>();
      const builds = await Promise.allSettled(
        lanes.map(async ({ jobs: lane }, index) => {
          if (index === 0) {
            // Start every remote lane before this worker begins its first build.
            if (lanes.length > 1) await yieldBetweenJobs();
            for (const job of lane) {
              if (currentView !== view || currentGeneration !== generation) break;
              results.set(job, buildMeshJob(options, job, snapshot));
              await yieldBetweenJobs();
            }
            return;
          }
          const chunks = new Map<string, ReplicaChunk>();
          for (const { halo } of lane)
            for (const key of halo) chunks.set(key, snapshot.chunks.get(key)!);
          const output = await requestMeshJobs(assistants[index - 1]!, {
            revision: snapshot.revision,
            chunks,
            jobs: lane.map(({ coord, surface }) => ({ coord, surface }))
          });
          for (const [i, job] of lane.entries()) results.set(job, output[i]!);
        })
      );
      for (const build of builds) if (build.status === 'rejected') throw build.reason;
      if (currentView === view && currentGeneration === generation) {
        const meshes = selected.map((job) => {
          const { result, solid, liquid, elapsedMs } = results.get(job)!;
          job.solid = solid;
          job.liquid = liquid;
          job.cost = Math.max(0.1, ((job.cost ?? elapsedMs) + elapsedMs) / 2);
          return result;
        });
        // Compute one group ahead while the renderer stages the previous one.
        // Only flush after its ACK, which also protects the shared output buffer.
        pending = {
          generation: currentGeneration,
          jobs: new Set(selected),
          output: {
            kind: 'meshes',
            view,
            revision: snapshot.revision,
            meshes,
            meshMs: performance.now() - start,
            receivedAt: inputTime
          }
        };
      } else {
        requeue(new Set(selected));
      }
      for (const change of later.values()) invalidate(change);
      flush();
    } catch (error) {
      fail(error);
    } finally {
      duringBuild = undefined;
      running = false;
    }
    if (!pending && (awaiting || currentView !== view || currentGeneration !== generation))
      void pump();
  };
  let duringBuild: ((change: ChunkChanges) => void) | undefined;
  const receive = ({ data }: MessageEvent<PlanetChunkBatch>) => {
    try {
      if ((data.generation ?? 0) < generation) return;
      if ((data.generation ?? 0) > generation) {
        generation = data.generation!;
        replica = new PlanetChunkReplica(world);
        missing.clear();
        for (const id of jobs.keys()) dirty.add(id);
        flush();
      }
      const { changed, missing: gaps } = replica.apply(data, interest);
      receivedAt = performance.timeOrigin + performance.now();
      for (const update of data.updates)
        if (update.kind !== 'delta') missing.delete(chunkKey(update.coord));
      for (const coord of gaps) missing.add(chunkKey(coord));
      if (gaps.length)
        scope.postMessage({ kind: 'resync', coords: gaps } satisfies PlanetMeshWorkerOutput);
      for (const change of changed) {
        invalidate(change);
        duringBuild?.(change);
      }
    } catch (error) {
      fail(error);
    } finally {
      port?.postMessage({ sequence: data.sequence, generation: data.generation });
    }
    void pump();
  };
  let port: MessagePort | undefined;

  scope.addEventListener('message', ({ data }: MessageEvent<PlanetMeshWorkerInput>) => {
    try {
      if (data.kind === 'compute') {
        serveMeshJobs(data.world, data.options, data.port);
      } else if (data.kind === 'init') {
        world = data.world;
        options = data.options;
        meshIntervalMs = data.meshIntervalMs;
        mode = data.mode;
        assistants = data.assistants ?? [];
        replica = new PlanetChunkReplica(world);
        port = data.port;
        port.onmessage = receive;
      } else if (data.kind === 'regions') {
        view = data.view;
        interest = new Set(data.interest.map(chunkKey));
        replica.prune(interest);
        for (const key of missing) if (!interest.has(key)) missing.delete(key);
        const selected = new Map<string, Job>();
        for (const coord of data.visible)
          for (const surface of surfaces) {
            if (!options[surface] || (surface === 'secondary' && world.phases < 2)) continue;
            const key = `${surface}:${chunkKey(coord)}`;
            const previous = jobs.get(key);
            const reach =
              surface === 'solid'
                ? solidMeshReach(options.solid?.mesh)
                : liquidMeshReach(options[surface]!, world.gravity).full;
            const halo = new Set(
              [...meshNeighbors(coord, world.chunkSize, reach)]
                .filter((p) => containsChunk(world, p))
                .map(chunkKey)
            );
            selected.set(key, previous ?? { coord, surface, halo });
            if (!previous) dirty.add(key);
          }
        jobs.clear();
        for (const [id, job] of selected) jobs.set(id, job);
        for (const id of dirty) if (!jobs.has(id)) dirty.delete(id);
      } else if (data.id === awaiting) {
        awaiting = 0;
        if (!data.accepted) requeue(awaitingJobs);
        awaitingJobs = new Set();
      }
      flush();
      void pump();
    } catch (error) {
      fail(error);
    }
  });
}
