import { describe, expect, test } from 'bun:test';
import { PlanetWorkerRuntime } from '../src';
import type {
  LiquidMesh,
  PlanetWorkerCommand,
  PlanetWorkerConfig,
  PlanetWorkerResponse,
  VoxelCoord
} from '../src';

const config: PlanetWorkerConfig = {
  materials: [
    {
      id: 1,
      name: 'soil',
      density: 1,
      hardness: 1,
      porosity: 0.5,
      permeability: 1,
      compaction: { density: 1, hardness: 1, porosity: 1, permeability: 1 }
    }
  ],
  generator: { type: 'flat', materialId: 1, height: -100, compactionDepth: 1 },
  chunkSize: 2,
  maxChunks: 8,
  liquid: { stepSeconds: 0.1, gravity: { type: 'constant', vector: [0, -1, 0] } },
  phase: { primaryDensity: 1, secondaryDensity: 0.5, secondaryViscosity: 1, separationRate: 1 },
  scheduler: { maxPending: 1 },
  sediment: {},
  primarySolute: { rules: [{ materialId: 1, solubility: 1, dissolveRate: 0, precipitateRate: 0 }] }
};
function success(response: PlanetWorkerResponse) {
  if (!response.ok) throw new Error(response.error.message);
  return response;
}

describe('authoritative worker runtime', () => {
  test('supports registered worker-local generators without transferring functions', () => {
    const runtime = new PlanetWorkerRuntime({
      generators: {
        test: (options) => {
          const height = (options as { height: number }).height;
          return {
            version: 'custom-test-v1',
            sample: (position) =>
              position[1] < height
                ? { materialId: 1, occupancy: 255, compaction: 0 }
                : { materialId: 0, occupancy: 0, compaction: 0 }
          };
        }
      }
    });
    const bad = runtime.handle({
      id: 1,
      command: {
        kind: 'init',
        config: { ...config, generator: { type: 'custom', name: 'toString' } }
      }
    }).response;
    expect(bad.ok).toBe(false);
    expect(
      runtime.handle({
        id: 2,
        command: {
          kind: 'init',
          config: { ...config, generator: { type: 'custom', name: 'test', options: { height: 1 } } }
        }
      }).response.ok
    ).toBe(true);
    const cell = success(
      runtime.handle({ id: 3, expectedRevision: 0, command: { kind: 'cell', position: [0, 0, 0] } })
        .response
    );
    expect((cell.result as { solid: { occupancy: number } }).solid.occupancy).toBe(255);
    runtime.close();
  });
  test('retains state, rejects stale edits, and publishes transferable snapshots', () => {
    const runtime = new PlanetWorkerRuntime();
    let id = 0,
      revision = 0;
    const send = (command: PlanetWorkerCommand) => {
      const output = runtime.handle({ id: ++id, expectedRevision: revision, command });
      const response = success(output.response);
      revision = response.revision ?? 0;
      return { value: response.result, transfer: output.transfer, revision };
    };
    send({ kind: 'init', config });
    const region: VoxelCoord = [0, 0, 0],
      top: VoxelCoord = [0, 1, 0],
      bottom: VoxelCoord = [0, 0, 0];
    send({ kind: 'mode', coord: region, mode: 'active' });
    send({ kind: 'solid', operation: 'add', position: bottom, materialId: 1, amount: 128 });
    send({
      kind: 'liquid',
      operation: 'add',
      phase: 'primary',
      compartment: 'free',
      position: top,
      amount: 0.4
    });
    send({
      kind: 'liquid',
      operation: 'add',
      phase: 'secondary',
      compartment: 'free',
      position: top,
      amount: 0.4
    });
    send({
      kind: 'component',
      operation: 'add',
      component: 'primarySolute',
      position: top,
      materialId: 1,
      mass: 0.1
    });
    send({
      kind: 'component',
      operation: 'add',
      component: 'sediment',
      position: top,
      materialId: 1,
      mass: 0.05
    });
    const staleRevision = revision - 1;
    const stale = runtime.handle({
      id: ++id,
      expectedRevision: staleRevision,
      command: { kind: 'solid', operation: 'remove', position: bottom, amount: 1 }
    }).response;
    expect(stale.ok).toBe(false);
    if (!stale.ok) expect(stale.error.code).toBe('stale');
    expect(stale.revision).toBe(revision);
    const snapshot = send({ kind: 'chunk', coord: region });
    expect(snapshot.transfer).toHaveLength(3);
    expect(snapshot.transfer.every((buffer) => buffer instanceof ArrayBuffer)).toBe(true);
    const solidMesh = send({
      kind: 'mesh',
      coord: region,
      surface: 'solid',
      colors: [{ materialId: 1, color: [0.25, 0.5, 0.75, 1] }]
    });
    const colors = (solidMesh.value as { colors: Float32Array }).colors;
    expect(colors.length).toBeGreaterThan(0);
    const smoothedSolid = send({
      kind: 'mesh',
      coord: region,
      surface: 'solid',
      solidOptions: { smoothing: 1 }
    });
    expect((smoothedSolid.value as { positions: Float32Array }).positions).not.toEqual(
      (solidMesh.value as { positions: Float32Array }).positions
    );
    expect([...colors].every((value, index) => value === [0.25, 0.5, 0.75, 1][index % 4])).toBe(
      true
    );
    for (const surface of ['primary', 'secondary'] as const) {
      const mesh = send({ kind: 'mesh', coord: region, surface });
      const { indices, normals, revision: meshRevision } = mesh.value as LiquidMesh;
      expect(mesh.transfer).toHaveLength(6);
      expect(meshRevision).toBe(revision);
      expect(indices.length).toBeGreaterThan(0);
      for (let i = 0; i < indices.length; i += 3) {
        const [a, b, c] = indices.subarray(i, i + 3).map((vertex) => vertex * 3);
        expect(normals.subarray(a!, a! + 3)).toEqual(normals.subarray(b!, b! + 3));
        expect(normals.subarray(a!, a! + 3)).toEqual(normals.subarray(c!, c! + 3));
      }
    }
    const result = send({ kind: 'step', simulation: 'liquid', regions: [region] });
    expect(result.value).toEqual({ committed: true, blocked: false });
    expect(revision).toBeGreaterThan(staleRevision + 1);
    const stats = send({ kind: 'stats' }).value as {
      liquid: { totalLiquid: number };
      phase: { free: number; pore: number };
      primarySolute: [number, number][];
      sediment: [number, number][];
    };
    expect(stats.liquid.totalLiquid).toBeCloseTo(0.8, 12);
    expect(stats.phase.free + stats.phase.pore).toBeCloseTo(0.4, 12);
    expect(new Map(stats.primarySolute).get(1)).toBeCloseTo(0.1, 12);
    expect(new Map(stats.sediment).get(1)).toBeCloseTo(0.05, 12);
    const cell = send({ kind: 'cell', position: top, materialIds: [1] }).value as {
      components: { primaryFree: number; primaryPore: number; sediment: number }[];
    };
    expect(cell.components[0]!.primaryFree + cell.components[0]!.primaryPore).toBeGreaterThan(0);
    expect(cell.components[0]!.sediment).toBeGreaterThan(0);
    send({ kind: 'dispose' });
    const reuse = runtime.handle({ id: ++id, command: { kind: 'init', config } }).response;
    expect(reuse.ok).toBe(false);
    expect(reuse.revision).toBeNull();
  });
  test('paused or failing steps do not leave hidden scheduler work', () => {
    const runtime = new PlanetWorkerRuntime();
    expect(runtime.handle({ id: 1, command: { kind: 'init', config } }).response.ok).toBe(true);
    const region: VoxelCoord = [0, 0, 0];
    expect(
      runtime.handle({
        id: 2,
        expectedRevision: 0,
        command: { kind: 'mode', coord: region, mode: 'paused' }
      }).response.ok
    ).toBe(true);
    const paused = success(
      runtime.handle({
        id: 3,
        expectedRevision: 0,
        command: { kind: 'step', simulation: 'liquid', regions: [region] }
      }).response
    );
    expect(paused.result).toEqual({ committed: false, blocked: true });
    const stats = success(runtime.handle({ id: 4, command: { kind: 'stats' } }).response);
    expect((stats.result as { scheduler: { pendingJobs: number } }).scheduler.pendingJobs).toBe(0);
    expect(
      runtime.handle({
        id: 5,
        expectedRevision: 0,
        command: { kind: 'mode', coord: region, mode: 'active' }
      }).response.ok
    ).toBe(true);
    const failure = runtime.handle({
      id: 6,
      expectedRevision: 0,
      command: {
        kind: 'step',
        simulation: 'compaction',
        regions: [region],
        changes: [{ position: region, compaction: 255 }]
      }
    }).response;
    expect(failure.ok).toBe(false);
    const afterFailure = success(runtime.handle({ id: 7, command: { kind: 'stats' } }).response);
    expect(
      (afterFailure.result as { scheduler: { pendingJobs: number } }).scheduler.pendingJobs
    ).toBe(0);
    expect(afterFailure.revision).toBe(0);
    const spare: VoxelCoord = [1, 0, 0];
    expect(
      runtime.handle({
        id: 8,
        expectedRevision: 0,
        command: { kind: 'mode', coord: spare, mode: 'paused' }
      }).response.ok
    ).toBe(true);
    expect(
      success(
        runtime.handle({
          id: 9,
          expectedRevision: 0,
          command: { kind: 'releaseChunk', coord: spare }
        }).response
      ).result
    ).toBe(false);
    expect(
      success(
        runtime.handle({
          id: 10,
          expectedRevision: 0,
          command: { kind: 'unregister', coord: spare }
        }).response
      ).result
    ).toBe(true);
    expect(
      success(
        runtime.handle({
          id: 11,
          expectedRevision: 0,
          command: { kind: 'releaseChunk', coord: spare }
        }).response
      ).result
    ).toBe(true);
    runtime.close();
  });
  test('drained worker liquid can release its pin before releasing an unedited chunk', () => {
    const runtime = new PlanetWorkerRuntime();
    let id = 0,
      revision = 0;
    const send = (command: PlanetWorkerCommand) => {
      const response = success(
        runtime.handle({ id: ++id, expectedRevision: revision, command }).response
      );
      revision = response.revision ?? 0;
      return response.result;
    };
    send({ kind: 'init', config });
    const coord: VoxelCoord = [0, 0, 0];
    send({ kind: 'mode', coord, mode: 'active' });
    send({
      kind: 'liquid',
      phase: 'secondary',
      compartment: 'free',
      operation: 'add',
      position: coord,
      amount: 0.2
    });
    expect(send({ kind: 'releaseLiquidChunk', coord })).toBe(false);
    send({
      kind: 'liquid',
      phase: 'secondary',
      compartment: 'free',
      operation: 'remove',
      position: coord,
      amount: 0.2
    });
    send({ kind: 'unregister', coord });
    expect(send({ kind: 'releaseChunk', coord })).toBe(false);
    expect(send({ kind: 'releaseLiquidChunk', coord })).toBe(true);
    expect(send({ kind: 'releaseChunk', coord })).toBe(true);
    send({ kind: 'dispose' });
  });
});
