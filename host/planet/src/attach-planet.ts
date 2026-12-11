import type {
  Collider3DComponent,
  Mesh3DComponent,
  MultiverseRuntime,
  Realm3D
} from '@galfus/engine';
import {
  chunkKey,
  containsChunk,
  type PlanetCommand,
  type PlanetConnection,
  type PlanetConnectionState,
  type PlanetSession,
  validateChunkCoord
} from './chunk-stream';
import { LIQUID_FLOW_EFFECT } from './liquid-effect';
import { liquidMeshReach, meshNeighbors, solidMeshReach } from './mesh-dependencies';
import type {
  BufferMode,
  PlanetMeshResult,
  PlanetMeshWorkerInput,
  PlanetMeshWorkerOptions,
  PlanetMeshWorkerOutput,
  PlanetSurface
} from './planet-mesh-worker';
import type { LiquidMeshOptions } from './liquid-mesh';
import { finite, integer } from './validation';
import type { VoxelCoord } from './types';

interface LiquidSurfaceOptions {
  mesh?: LiquidMeshOptions;
  color?: readonly [number, number, number, number];
  materialId?: number;
  frequency?: number;
  speed?: number;
  contrast?: number;
}

export interface PlanetAttachmentOptions {
  readonly connection: PlanetConnection;
  readonly surfaces: {
    solid?: NonNullable<PlanetMeshWorkerOptions['solid']> & {
      materialId: number;
      colliders?: boolean;
    };
    primary?: LiquidSurfaceOptions;
    secondary?: LiquidSurfaceOptions;
  };
  readonly origin?: VoxelCoord;
  readonly maxUploadsPerFrame?: number;
  readonly maxUploadMsPerFrame?: number;
  readonly meshBuffers?: BufferMode;
  /** Maximum mesh updates per second. Defaults to 5. Zero runs without a rate limit. */
  readonly meshUpdatesPerSecond?: number;
  /** Maximum number of workers sharing each coherent mesh group. */
  readonly meshWorkers?: number;
  readonly createMeshWorker?: () => Worker;
}

interface StagedGroup {
  readonly batch: Extract<PlanetMeshWorkerOutput, { kind: 'meshes' }>;
  readonly geometries: (number | undefined)[];
}

const terrainKey = (entry: Pick<PlanetMeshResult, 'surface' | 'coord'>) =>
  `${entry.surface}:${chunkKey(entry.coord)}`;

/** Attaches streaming and meshing to the Realm3D pre-render stage. */
export async function attachPlanet(
  runtime: MultiverseRuntime,
  realm: Realm3D,
  options: PlanetAttachmentOptions
) {
  if (!realm.transport || runtime.multiverse.getRealm(realm.realmId) !== realm)
    throw new Error('Planet requires a Realm3D belonging to the runtime');
  const maxUploads = options.maxUploadsPerFrame ?? 8;
  const maxMs = options.maxUploadMsPerFrame ?? 2;
  if (!Number.isSafeInteger(maxUploads) || maxUploads < 1 || !Number.isFinite(maxMs) || maxMs <= 0)
    throw new RangeError('Invalid Planet publication budget');
  const meshUpdatesPerSecond = options.meshUpdatesPerSecond ?? 5;
  finite(meshUpdatesPerSecond, 'Planet mesh updates per second', 0);
  const meshIntervalMs = meshUpdatesPerSecond === 0 ? 0 : 1000 / meshUpdatesPerSecond;
  finite(meshIntervalMs, 'Planet mesh interval', 0);
  const cores = globalThis.navigator?.hardwareConcurrency ?? 2;
  const meshWorkers = options.meshWorkers ?? Math.min(4, Math.max(1, Math.floor(cores / 2)));
  integer(meshWorkers, 'Planet mesh workers', 1, 8);
  const controller = new AbortController();
  const channel = new MessageChannel();
  const workers: Worker[] = [];
  let session: PlanetSession | undefined;
  const ownedMaterials = new Set<number>();
  try {
    session = await options.connection.connect({
      updatesPort: channel.port1,
      signal: controller.signal
    });
    for (let i = 0; i < meshWorkers; i++) {
      const worker =
        options.createMeshWorker?.() ??
        new Worker(new URL('./mesh-worker-entry.ts', import.meta.url), { type: 'module' });
      workers.push(worker);
    }
    return installPlanet(
      realm,
      options,
      workers,
      session,
      channel.port2,
      controller,
      ownedMaterials,
      maxUploads,
      maxMs,
      meshIntervalMs
    );
  } catch (error) {
    controller.abort();
    channel.port1.close();
    channel.port2.close();
    for (const worker of workers) worker.terminate();
    await session?.close();
    for (const material of ownedMaterials) realm.destroyMaterial(material);
    throw error;
  }
}

function installPlanet(
  realm: Realm3D,
  options: PlanetAttachmentOptions,
  workers: readonly Worker[],
  session: PlanetSession,
  port: MessagePort,
  controller: AbortController,
  ownedMaterials: Set<number>,
  maxUploads: number,
  maxMs: number,
  meshIntervalMs: number
) {
  const [worker, ...assistants] = workers;
  if (!worker) throw new Error('Planet requires a mesh worker');
  const { world } = session;
  integer(world.chunkSize, 'Planet chunk size', 1, 128);
  finite(world.cellSize, 'Planet cell size', Number.MIN_VALUE);
  finite(world.maxFlow, 'Planet maximum flow', Number.MIN_VALUE);
  if (world.phases !== 1 && world.phases !== 2) throw new RangeError('Invalid Planet phases');
  if (world.bounds) {
    validateChunkCoord(world.bounds.min, world.chunkSize);
    validateChunkCoord(world.bounds.max, world.chunkSize);
    if (world.bounds.min.some((n, axis) => n > world.bounds!.max[axis]!))
      throw new RangeError('Invalid Planet bounds');
  }
  const origin = options.origin ?? [0, 0, 0];
  const scale = world.cellSize * world.chunkSize;
  const solid = options.surfaces.solid;
  const meshOptions: PlanetMeshWorkerOptions = {
    solid: solid && { mesh: solid.mesh, colors: solid.colors, flatShading: solid.flatShading },
    primary: options.surfaces.primary && (options.surfaces.primary.mesh ?? {}),
    secondary: options.surfaces.secondary && (options.surfaces.secondary.mesh ?? {})
  };
  if (!meshOptions.solid && !meshOptions.primary && !(meshOptions.secondary && world.phases === 2))
    throw new Error('Planet attachment requires a configured surface');
  if (origin.length !== 3 || origin.some((value) => !Number.isFinite(Math.fround(value))))
    throw new RangeError('Invalid Planet origin');
  const materialIds = new Map<PlanetSurface, number>();
  if (solid) {
    integer(solid.materialId, 'Planet material id', 1, 4294901760);
    materialIds.set('solid', solid.materialId);
  }
  for (const name of ['primary', 'secondary'] as const) {
    const style = options.surfaces[name];
    if (!style || (name === 'secondary' && world.phases === 1)) continue;
    if (style.materialId !== undefined) {
      integer(style.materialId, 'Planet material id', 1, 4294901760);
      materialIds.set(name, style.materialId);
      continue;
    }
    const color = style.color ?? [0.05, 0.35, 0.7, 0.75];
    if (color.length !== 4) throw new RangeError('Planet color requires four components');
    for (const component of color) finite(component, 'Planet liquid color', 0, 1);
    const frequency = style.frequency ?? 4,
      speed = style.speed ?? 3,
      contrast = style.contrast ?? 0.5;
    finite(frequency, 'Planet liquid frequency', 0);
    finite(speed, 'Planet liquid speed', 0);
    finite(contrast, 'Planet liquid contrast', 0, 1);
    const { materialId } = realm.createMaterial({
      baseColor: [...color],
      surfaceType: color[3] < 1 ? 'transparent' : 'opaque',
      side: 'double',
      roughness: 0.2,
      metallic: 0,
      shaderEffect: LIQUID_FLOW_EFFECT,
      customParams: [[frequency, speed, contrast, 0]]
    });
    ownedMaterials.add(materialId);
    materialIds.set(name, materialId);
  }

  const models = new Map<string, { entity: number; geometry: number; collider?: number }>();
  const seen = new Set<string>();
  const retire = new Set<number>();
  let visible = new Map<string, VoxelCoord>();
  let view = 0,
    receivedView = -1,
    meshMs = 0,
    uploadMs = 0,
    latencyMs = 0,
    revision = -1,
    nextCommitAt = 0;
  let staged: StagedGroup | undefined,
    disposed: Promise<void> | undefined,
    fatal: Error | undefined;
  const listeners = {
    ready: new Set<() => void>(),
    error: new Set<(e: Error) => void>(),
    state: new Set<(state: PlanetConnectionState) => void>()
  };
  const waiters = new Set<ReturnType<typeof Promise.withResolvers<void>>>();
  const post = (message: PlanetMeshWorkerInput) => worker.postMessage(message);
  const settleReady = () => {
    for (const waiter of waiters) waiter.resolve();
    waiters.clear();
  };
  const report = (error: unknown) => {
    fatal = error instanceof Error ? error : new Error(String(error));
    for (const waiter of waiters) waiter.reject(fatal);
    waiters.clear();
    for (const listener of listeners.error) listener(fatal);
  };
  const detachError = session.onError?.(report);
  const detachState = session.onState?.((state) => {
    for (const listener of listeners.state) listener(state);
  });
  const releaseStaged = () => {
    if (!staged) return;
    for (const geometry of staged.geometries)
      if (geometry !== undefined) realm.destroyGeometry(geometry);
    post({ kind: 'ack', id: staged.batch.id, accepted: false });
    staged = undefined;
  };

  worker.addEventListener('message', ({ data }: MessageEvent<PlanetMeshWorkerOutput>) => {
    if (disposed) return;
    if (data.kind === 'error') {
      report(new Error(data.message));
      return;
    }
    if (data.kind === 'resync') {
      session.requestSnapshots(data.coords);
      return;
    }
    if (data.view !== view) {
      post({ kind: 'ack', id: data.id, accepted: false });
      return;
    }
    if (data.sharedHeader && Atomics.load(data.sharedHeader, 0) !== (data.id | 0)) {
      post({ kind: 'ack', id: data.id, accepted: false });
      report(new Error('Planet shared mesh publication is out of sequence'));
      return;
    }
    meshMs = data.meshMs;
    staged = { batch: data, geometries: [] };
    for (const item of data.meshes) seen.add(terrainKey(item));
    const first =
      receivedView !== view &&
      [...visible.values()].every((coord) =>
        [...materialIds.keys()].every(
          (surface) =>
            (surface === 'secondary' && world.phases === 1) ||
            seen.has(terrainKey({ coord, surface }))
        )
      );
    if (first) {
      receivedView = view;
      settleReady();
      for (const listener of listeners.ready) listener();
    }
  });
  const ports: MessagePort[] = [];
  for (const helper of assistants) {
    const { port1, port2 } = new MessageChannel();
    helper.postMessage(
      { kind: 'compute', world, options: meshOptions, port: port1 } satisfies PlanetMeshWorkerInput,
      [port1]
    );
    ports.push(port2);
  }
  for (const activeWorker of workers)
    activeWorker.addEventListener('error', (error) =>
      report(new Error(error.message || 'Planet mesh worker failed'))
    );

  const mode = options.meshBuffers ?? 'transfer';
  worker.postMessage(
    {
      kind: 'init',
      world,
      options: meshOptions,
      meshIntervalMs,
      mode: mode === 'shared' && typeof SharedArrayBuffer === 'function' ? 'shared' : 'transfer',
      port,
      assistants: ports
    } satisfies PlanetMeshWorkerInput,
    [port, ...ports]
  );

  const preRender = () => {
    if (disposed) return;
    for (const id of retire) realm.destroyGeometry(id);
    retire.clear();
    const group = staged;
    if (!group) return;
    const start = performance.now();
    try {
      const { batch, geometries } = group;
      let uploads = 0;
      while (geometries.length < batch.meshes.length) {
        const mesh = batch.meshes[geometries.length]!.mesh;
        if (!mesh) {
          geometries.push(undefined);
          continue;
        }
        if (uploads === maxUploads || (uploads && performance.now() - start >= maxMs)) break;
        geometries.push(realm.createGeometry(mesh).geometryId);
        uploads++;
      }
      // Build durations can differ. Space final group swaps as well as worker starts.
      const commitAt = performance.now();
      if (geometries.length === batch.meshes.length && commitAt >= nextCommitAt) {
        for (let i = 0; i < batch.meshes.length; i++) {
          const item = batch.meshes[i]!;
          const key = terrainKey(item),
            geometry = geometries[i],
            previous = models.get(key);
          if (previous) retire.add(previous.geometry);
          if (geometry === undefined) {
            if (previous) realm.destroyEntity(previous.entity);
            models.delete(key);
          } else if (previous) {
            const mesh = realm.world.getComponent<Mesh3DComponent>(previous.entity, 'Mesh3D')!;
            mesh.geometryId = geometry;
            mesh.isDirty = true;
            previous.geometry = geometry;
            if (previous.collider !== undefined) {
              realm.world
                .getComponent<Collider3DComponent>(previous.entity, 'Collider3D')!
                .set(previous.collider, { type: 'triMesh', geometryId: geometry });
            }
          } else {
            const position = item.coord.map((n, axis) => n * scale - origin[axis]!) as [
              number,
              number,
              number
            ];
            const entity = realm.createModel(
              { geometryId: geometry, materialId: materialIds.get(item.surface)! },
              { position }
            );
            let collider: number | undefined;
            if (item.surface === 'solid' && solid?.colliders) {
              collider = realm.addCollider(entity, { type: 'triMesh', geometryId: geometry });
              realm.physics.addRigidBody(entity, { type: 'fixed' });
            }
            models.set(key, { entity, geometry, collider });
          }
        }
        revision = batch.revision;
        nextCommitAt = commitAt + meshIntervalMs;
        latencyMs = performance.timeOrigin + performance.now() - batch.receivedAt;
        staged = undefined;
        post({ kind: 'ack', id: batch.id, accepted: true });
      }
      uploadMs = performance.now() - start;
    } catch (error) {
      releaseStaged();
      report(error);
    }
  };
  realm.world.addSystem('preRender', preRender);

  return {
    world,
    setRegions(coords: readonly VoxelCoord[]): void {
      if (disposed) throw new Error('Planet attachment is disposed');
      const next = new Map<string, VoxelCoord>();
      for (const p of coords) {
        if (p.some((n, axis) => !Number.isFinite(Math.fround(n * scale - origin[axis]!))))
          throw new RangeError('Planet position exceeds f32 range');
        validateChunkCoord(p, world.chunkSize);
        if (containsChunk(world, p)) next.set(chunkKey(p), [...p]);
      }
      if (visible.size === next.size && [...next.keys()].every((key) => visible.has(key))) return;
      const interest = new Map<string, VoxelCoord>();
      const reach = Math.max(
        0,
        ...(solid ? [solidMeshReach(solid.mesh)] : []),
        ...[meshOptions.primary, meshOptions.secondary].flatMap((mesh) =>
          mesh ? [liquidMeshReach(mesh, world.gravity).full] : []
        )
      );
      for (const coord of next.values())
        for (const neighbor of meshNeighbors(coord, world.chunkSize, reach))
          if (containsChunk(world, neighbor)) interest.set(chunkKey(neighbor), neighbor);
      if (interest.size > 4096) throw new RangeError('Planet interest exceeds 4096 chunks');
      if (staged) {
        for (const item of staged.batch.meshes) seen.delete(terrainKey(item));
        releaseStaged();
      }
      for (const key of visible.keys())
        if (!next.has(key)) {
          for (const surface of materialIds.keys()) {
            const id = `${surface}:${key}`,
              model = models.get(id);
            seen.delete(id);
            if (model) {
              realm.destroyEntity(model.entity);
              retire.add(model.geometry);
              models.delete(id);
            }
          }
        }
      visible = next;
      const required = [...interest.values()];
      post({ kind: 'regions', visible: [...visible.values()], interest: required, view: ++view });
      session.setInterest(required);
      if (!visible.size) settleReady();
    },
    request: (command: PlanetCommand) => session.request(command),
    whenReady(): Promise<void> {
      if (fatal) return Promise.reject(fatal);
      if (disposed) return Promise.reject(new Error('Planet attachment disposed'));
      if (!visible.size || receivedView === view) return Promise.resolve();
      const waiter = Promise.withResolvers<void>();
      waiters.add(waiter);
      return waiter.promise;
    },
    on<K extends keyof typeof listeners>(
      event: K,
      listener: Parameters<(typeof listeners)[K]['add']>[0]
    ) {
      const set = listeners[event] as Set<typeof listener>;
      set.add(listener);
      return () => {
        set.delete(listener);
      };
    },
    stats() {
      return {
        revision,
        meshMs,
        uploadMs,
        latencyMs,
        ready: receivedView === view,
        visibleRegions: visible.size,
        geometries: models.size,
        pendingGeometries: staged ? staged.batch.meshes.length - staged.geometries.length : 0
      };
    },
    dispose(): Promise<void> {
      return (disposed ??= (async () => {
        realm.world.systems.remove('preRender', preRender);
        detachError?.();
        detachState?.();
        for (const waiter of waiters) waiter.reject(new Error('Planet attachment disposed'));
        waiters.clear();
        releaseStaged();
        for (const { entity, geometry } of models.values()) {
          realm.destroyEntity(entity);
          realm.destroyGeometry(geometry);
        }
        for (const id of retire) realm.destroyGeometry(id);
        for (const material of ownedMaterials) realm.destroyMaterial(material);
        for (const activeWorker of workers) activeWorker.terminate();
        controller.abort();
        await session.close();
        realm.flush();
      })());
    }
  };
}

export type PlanetAttachment = Awaited<ReturnType<typeof attachPlanet>>;
