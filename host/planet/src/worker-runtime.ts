import { CompactionSimulation } from './compaction';
import { createFlatGenerator, createSphereGenerator } from './generators';
import { ImmiscibleSimulation } from './immiscible';
import { buildLiquidMesh, type LiquidMesh } from './liquid-mesh';
import { LiquidSimulation } from './liquid';
import { MaterialRegistry } from './materials';
import { buildPlanetMesh } from './mesh';
import { PlanetScheduler } from './scheduler';
import { SedimentSimulation } from './sediment';
import { SoluteSimulation } from './solute';
import { VoxelWorld } from './world';
import type {
  PlanetWorkerCommand,
  PlanetWorkerConfig,
  PlanetWorkerPort,
  PlanetWorkerRequest,
  PlanetWorkerResponse,
  PlanetWorkerRuntimeOptions
} from './worker-types';

export interface PlanetWorkerState {
  world: VoxelWorld;
  liquid: LiquidSimulation;
  scheduler: PlanetScheduler;
  compaction: CompactionSimulation;
  phase?: ImmiscibleSimulation;
  sediment?: SedimentSimulation;
  primarySolute?: SoluteSimulation;
  secondarySolute?: SoluteSimulation;
}
function required<T>(value: T | undefined, name: string): T {
  if (!value) throw new Error(`${name} is not configured`);
  return value;
}
function initialize(
  config: PlanetWorkerConfig,
  options: PlanetWorkerRuntimeOptions
): PlanetWorkerState {
  const materials = new MaterialRegistry(config.materials);
  const generator =
    config.generator.type === 'flat'
      ? createFlatGenerator(config.generator)
      : config.generator.type === 'sphere'
        ? createSphereGenerator(config.generator)
        : config.generator.type === 'custom' &&
            options.generators &&
            Object.hasOwn(options.generators, config.generator.name)
          ? options.generators[config.generator.name]?.(config.generator.options)
          : undefined;
  if (!generator) throw new Error('Unknown generator');
  const world = new VoxelWorld({
    materials,
    generator,
    chunkSize: config.chunkSize,
    cellSize: config.cellSize,
    maxChunks: config.maxChunks
  });
  try {
    const liquid = new LiquidSimulation(world, config.liquid);
    const phase = config.phase ? new ImmiscibleSimulation(liquid, config.phase) : undefined;
    const sediment = config.sediment ? new SedimentSimulation(liquid, config.sediment) : undefined;
    const primarySolute = config.primarySolute
      ? new SoluteSimulation(liquid, { ...config.primarySolute, phase: 'primary' })
      : undefined;
    const secondarySolute = config.secondarySolute
      ? new SoluteSimulation(liquid, { ...config.secondarySolute, phase: 'secondary' })
      : undefined;
    return {
      world,
      liquid,
      phase,
      sediment,
      primarySolute,
      secondarySolute,
      scheduler: new PlanetScheduler(world, config.scheduler),
      compaction: new CompactionSimulation(world)
    };
  } catch (error) {
    world.dispose();
    throw error;
  }
}

/** Single-owner synchronous command processor; instantiate inside a dedicated worker. */
export class PlanetWorkerRuntime {
  private state?: PlanetWorkerState;
  private closed = false;
  constructor(private readonly options: PlanetWorkerRuntimeOptions = {}) {}
  /** @internal The authority publisher runs in the same worker as this state. */
  get publicationState(): PlanetWorkerState {
    return required(this.state, 'Worker');
  }
  handle(request: PlanetWorkerRequest): {
    response: PlanetWorkerResponse;
    transfer: ArrayBuffer[];
  } {
    const transfer: ArrayBuffer[] = [];
    const current = () => this.state?.world.revision ?? null;
    try {
      if (
        !request ||
        !Number.isSafeInteger(request.id) ||
        request.id < 1 ||
        !request.command ||
        typeof request.command.kind !== 'string'
      )
        throw new Error('Invalid request');
      if (this.closed) throw new Error('Worker runtime is closed');
      const command = request.command;
      if (command.kind === 'init') {
        if (this.state) throw new Error('Worker is already initialized');
        this.state = initialize(command.config, this.options);
        return {
          response: { id: request.id, ok: true, revision: current(), result: null },
          transfer
        };
      }
      const state = required(this.state, 'Worker');
      if (command.kind !== 'stats') {
        if (!Number.isSafeInteger(request.expectedRevision) || request.expectedRevision! < 0)
          throw new Error('Expected revision is required');
        if (request.expectedRevision !== state.world.revision)
          return {
            response: {
              id: request.id,
              ok: false,
              revision: current(),
              error: { code: 'stale', message: 'World revision changed' }
            },
            transfer
          };
      }
      const result = this.execute(state, command, transfer);
      return { response: { id: request.id, ok: true, revision: current(), result }, transfer };
    } catch (error) {
      return {
        response: {
          id: request?.id ?? 0,
          ok: false,
          revision: current(),
          error: { code: 'failed', message: error instanceof Error ? error.message : String(error) }
        },
        transfer: []
      };
    }
  }
  private execute(
    state: PlanetWorkerState,
    command: Exclude<PlanetWorkerCommand, { kind: 'init' }>,
    transfer: ArrayBuffer[]
  ): unknown {
    const { world, liquid, scheduler } = state;
    switch (command.kind) {
      case 'mode':
        scheduler.setMode(command.coord, command.mode);
        return null;
      case 'unregister':
        return scheduler.unregister(command.coord);
      case 'releaseChunk':
        return world.releaseChunk(command.coord);
      case 'releaseLiquidChunk': {
        const flowReleased = state.phase?.releaseEmptyFlowChunk(command.coord) ?? false;
        return liquid.releaseEmptyChunk(command.coord) || flowReleased;
      }
      case 'solid':
        if (command.operation === 'set') world.setCell(command.position, command.cell);
        else if (command.operation === 'add')
          world.addSolid(command.position, command.materialId, command.amount, command.compaction);
        else if (command.operation === 'remove')
          world.removeSolid(command.position, command.amount);
        else throw new Error('Unknown solid operation');
        return null;
      case 'liquid': {
        if (command.phase !== 'primary' && command.phase !== 'secondary')
          throw new Error('Unknown liquid phase');
        if (command.compartment !== 'free' && command.compartment !== 'pore')
          throw new Error('Unknown compartment');
        if (command.operation !== 'add' && command.operation !== 'remove')
          throw new Error('Unknown liquid operation');
        if (command.phase === 'secondary') {
          const phase = required(state.phase, 'Secondary phase');
          if (command.operation === 'add')
            phase.add(command.position, command.amount, command.compartment);
          else phase.remove(command.position, command.amount, command.compartment);
        } else if (command.compartment === 'pore') {
          if (command.operation === 'add') liquid.addPoreLiquid(command.position, command.amount);
          else liquid.removePoreLiquid(command.position, command.amount);
        } else if (command.operation === 'add') liquid.addLiquid(command.position, command.amount);
        else liquid.removeLiquid(command.position, command.amount);
        return null;
      }
      case 'agitate':
        required(state.phase, 'Secondary phase').agitate(
          command.position,
          command.intensity,
          command.compartment
        );
        return null;
      case 'component': {
        if (command.operation !== 'add' && command.operation !== 'remove')
          throw new Error('Unknown component operation');
        if (command.component === 'sediment') {
          const sediment = required(state.sediment, 'Sediment');
          if (command.compartment && command.compartment !== 'free')
            throw new Error('Sediment has no pore compartment');
          if (command.operation === 'add')
            sediment.add(command.position, command.materialId, command.mass);
          else sediment.remove(command.position, command.materialId, command.mass);
        } else {
          const solute =
            command.component === 'primarySolute'
              ? required(state.primarySolute, 'Primary solute')
              : command.component === 'secondarySolute'
                ? required(state.secondarySolute, 'Secondary solute')
                : undefined;
          const selected = required(solute, 'Solute');
          if (command.operation === 'add') {
            if (command.compartment && command.compartment !== 'free')
              throw new Error('Solute injection requires free liquid');
            selected.add(command.position, command.materialId, command.mass);
          } else
            selected.remove(
              command.position,
              command.materialId,
              command.mass,
              command.compartment
            );
        }
        return null;
      }
      case 'step':
        return this.step(state, command);
      case 'cell': {
        if (
          command.materialIds &&
          (!Array.isArray(command.materialIds) || command.materialIds.length > 256)
        )
          throw new RangeError('At most 256 material IDs may be requested');
        const components = command.materialIds?.map((materialId) => {
          world.materials.get(materialId);
          const primary = state.primarySolute?.hasMaterial(materialId)
            ? state.primarySolute
            : undefined;
          const secondary = state.secondarySolute?.hasMaterial(materialId)
            ? state.secondarySolute
            : undefined;
          return {
            materialId,
            sediment: state.sediment?.getMass(command.position, materialId),
            primaryFree: primary?.getMass(command.position, materialId),
            primaryPore: primary?.getMass(command.position, materialId, 'pore'),
            secondaryFree: secondary?.getMass(command.position, materialId),
            secondaryPore: secondary?.getMass(command.position, materialId, 'pore')
          };
        });
        return {
          solid: world.getCell(command.position),
          liquid: liquid.getCell(command.position),
          pore: liquid.getPoreCell(command.position),
          phases: state.phase?.getCell(command.position),
          porePhases: state.phase?.getCell(command.position, 'pore'),
          components
        };
      }
      case 'chunk': {
        const chunk = world.getChunk(command.coord);
        transfer.push(
          chunk.materials.buffer as ArrayBuffer,
          chunk.occupancy.buffer as ArrayBuffer,
          chunk.compaction.buffer as ArrayBuffer
        );
        return chunk;
      }
      case 'mesh': {
        if (command.colors && (!Array.isArray(command.colors) || command.colors.length > 65535))
          throw new RangeError('Invalid material color palette');
        const colors = new Map<number, readonly [number, number, number, number]>();
        for (const entry of command.colors ?? []) {
          world.materials.get(entry.materialId);
          if (
            colors.has(entry.materialId) ||
            !Array.isArray(entry.color) ||
            entry.color.length !== 4 ||
            !entry.color.every(Number.isFinite)
          )
            throw new Error('Invalid or duplicate material color');
          colors.set(entry.materialId, entry.color);
        }
        const mesh =
          command.surface === 'solid'
            ? buildPlanetMesh(
                world,
                command.coord,
                (id) => colors.get(id) ?? [1, 1, 1, 1],
                command.solidOptions
              )
            : command.surface === 'primary'
              ? buildLiquidMesh(
                  state.phase?.primarySurface ?? liquid,
                  command.coord,
                  command.options
                )
              : command.surface === 'secondary'
                ? buildLiquidMesh(
                    required(state.phase, 'Secondary phase').secondarySurface,
                    command.coord,
                    command.options
                  )
                : undefined;
        if (!mesh) throw new Error('Unknown surface');
        transfer.push(
          mesh.positions.buffer as ArrayBuffer,
          mesh.normals.buffer as ArrayBuffer,
          mesh.colors.buffer as ArrayBuffer,
          mesh.indices.buffer as ArrayBuffer
        );
        if (command.surface !== 'solid') {
          const liquidMesh = mesh as LiquidMesh;
          transfer.push(liquidMesh.uvs.buffer as ArrayBuffer, liquidMesh.uv1.buffer as ArrayBuffer);
        }
        return mesh;
      }
      case 'stats':
        return {
          scheduler: scheduler.stats(),
          liquid: liquid.stats(scheduler),
          phase: state.phase?.totals(),
          sediment: state.sediment ? [...state.sediment.totals()] : undefined,
          primarySolute: state.primarySolute ? [...state.primarySolute.totals()] : undefined,
          secondarySolute: state.secondarySolute ? [...state.secondarySolute.totals()] : undefined
        };
      case 'dispose':
        this.close();
        return null;
      default:
        throw new Error('Unknown worker command');
    }
  }
  private step(
    state: PlanetWorkerState,
    command: Extract<PlanetWorkerCommand, { kind: 'step' }>
  ): { committed: boolean; blocked: boolean } {
    const simulation =
      command.simulation === 'liquid'
        ? state.liquid
        : command.simulation === 'phase'
          ? required(state.phase, 'Secondary phase')
          : command.simulation === 'sediment'
            ? required(state.sediment, 'Sediment')
            : command.simulation === 'primarySolute'
              ? required(state.primarySolute, 'Primary solute')
              : command.simulation === 'secondarySolute'
                ? required(state.secondarySolute, 'Secondary solute')
                : command.simulation === 'compaction'
                  ? state.compaction
                  : undefined;
    if (!simulation) throw new Error('Unknown simulation');
    const { scheduler } = state;
    const id = scheduler.enqueue(command.regions);
    try {
      scheduler.advanceTick();
      const lease = scheduler.claim();
      if (!lease) {
        scheduler.cancel(id);
        return { committed: false, blocked: true };
      }
      const committed =
        simulation instanceof CompactionSimulation
          ? simulation.step(scheduler, lease, command.changes ?? [])
          : simulation.step(scheduler, lease);
      if (!committed) scheduler.cancel(id);
      return { committed, blocked: false };
    } catch (error) {
      scheduler.cancel(id);
      throw error;
    }
  }
  /** Discard the entire worker-owned world and release its scheduler. */
  close(): void {
    if (this.closed) return;
    this.closed = true;
    if (!this.state) return;
    this.state.scheduler.dispose();
    this.state.world.dispose();
    this.state = undefined;
  }
}

/** Attach one authoritative runtime to a dedicated Worker global scope. */
export function servePlanetWorker(
  port: PlanetWorkerPort,
  options: PlanetWorkerRuntimeOptions = {}
): () => void {
  const runtime = new PlanetWorkerRuntime(options);
  const listener = (event: MessageEvent) => {
    const result = runtime.handle(event.data as PlanetWorkerRequest);
    port.postMessage(result.response, result.transfer);
  };
  port.addEventListener('message', listener);
  port.start?.();
  return () => {
    port.removeEventListener('message', listener);
    runtime.close();
  };
}
