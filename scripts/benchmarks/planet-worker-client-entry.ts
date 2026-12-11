import { PlanetWorkerClient, PlanetWorkerError } from '../../host/planet/src';
import type { PlanetWorkerConfig, PlanetWorkerResults } from '../../host/planet/src';

async function exercisePlanetWorker(source: string) {
  const url = URL.createObjectURL(new Blob([source], { type: 'text/javascript' }));
  const worker = new Worker(url);
  const client = new PlanetWorkerClient(worker);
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
    maxChunks: 4,
    liquid: { stepSeconds: 0.1, gravity: { type: 'constant', vector: [0, -1, 0] } },
    scheduler: { maxPending: 1 },
    phase: { primaryDensity: 1, secondaryDensity: 0.5, secondaryViscosity: 1, separationRate: 1 },
    primarySolute: {
      rules: [{ materialId: 1, solubility: 1, dissolveRate: 0, precipitateRate: 0 }]
    }
  };
  try {
    await client.request({ kind: 'init', config });
    await client.request({ kind: 'mode', coord: [0, 0, 0], mode: 'active' });
    await client.request({
      kind: 'solid',
      operation: 'add',
      position: [0, 0, 0],
      materialId: 1,
      amount: 128
    });
    await client.request({
      kind: 'liquid',
      operation: 'add',
      phase: 'primary',
      compartment: 'free',
      position: [0, 1, 0],
      amount: 0.4
    });
    await client.request({
      kind: 'liquid',
      operation: 'add',
      phase: 'secondary',
      compartment: 'free',
      position: [0, 1, 0],
      amount: 0.4
    });
    await client.request({
      kind: 'component',
      operation: 'add',
      component: 'primarySolute',
      position: [0, 1, 0],
      materialId: 1,
      mass: 0.1
    });
    const mesh = await client.request({ kind: 'mesh', surface: 'primary', coord: [0, 0, 0] });
    if (!mesh.value.positions.length || !('uv1' in mesh.value) || !client.isCurrent(mesh.revision!))
      throw new Error('Worker mesh was invalid');
    const step = client.request({ kind: 'step', simulation: 'liquid', regions: [[0, 0, 0]] });
    const blockedDuringStep = !client.isCurrent(mesh.revision!);
    const busyRejected = await client.request({ kind: 'stats' }).then(
      () => false,
      (error: unknown) => error instanceof PlanetWorkerError && error.code === 'busy'
    );
    if (
      !(await step).value.committed ||
      !busyRejected ||
      !blockedDuringStep ||
      client.isCurrent(mesh.revision!)
    )
      throw new Error('Revision or backpressure failed');
    const stats = await client.request({ kind: 'stats' });
    const inventory = stats.value as PlanetWorkerResults['stats'];
    if (
      Math.abs(inventory.liquid.totalLiquid - 0.8) > 1e-10 ||
      Math.abs((inventory.phase?.free ?? 0) + (inventory.phase?.pore ?? 0) - 0.4) > 1e-10
    )
      throw new Error('Worker phase inventory changed');
    const previous = client.revision!;
    await new Promise<void>((resolve, reject) => {
      const receive = (event: MessageEvent) => {
        if (event.data?.id !== 1000000) return;
        worker.removeEventListener('message', receive);
        if (!event.data.ok) reject(new Error(event.data.error?.message));
        else resolve();
      };
      worker.addEventListener('message', receive);
      worker.postMessage({
        id: 1000000,
        expectedRevision: previous,
        command: { kind: 'solid', operation: 'add', position: [1, 1, 1], materialId: 1, amount: 1 }
      });
    });
    const staleRejected = await client
      .request({ kind: 'solid', operation: 'remove', position: [1, 1, 1], amount: 1 })
      .then(
        () => false,
        (error: unknown) => error instanceof PlanetWorkerError && error.code === 'stale'
      );
    if (!staleRejected || client.revision !== previous + 1)
      throw new Error('Stale worker mutation was not rejected');
    const cell = await client.request({ kind: 'cell', position: [1, 1, 1] });
    if (cell.value.solid.occupancy !== 1) throw new Error('Stale mutation changed worker state');
    await client.request({ kind: 'dispose' });
    return {
      busyRejected,
      blockedDuringStep,
      staleRejected,
      vertices: mesh.value.positions.length / 3,
      liquid: inventory.liquid.totalLiquid,
      primarySolute: inventory.primarySolute,
      revision: previous + 1
    };
  } finally {
    client.close();
    worker.terminate();
    URL.revokeObjectURL(url);
  }
}
Object.assign(globalThis, { exercisePlanetWorker });
