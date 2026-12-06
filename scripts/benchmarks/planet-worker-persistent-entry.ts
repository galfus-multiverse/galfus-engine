import { PlanetWorkerClient } from '../../host/planet/src';
import type { PlanetWorkerConfig, VoxelCoord } from '../../host/planet/src';

async function benchmarkPersistentPlanetWorker(
  source: string,
  activeReactions = false,
  realtime = false
) {
  const url = URL.createObjectURL(new Blob([source], { type: 'text/javascript' }));
  const worker = new Worker(url),
    client = new PlanetWorkerClient(worker);
  const config: PlanetWorkerConfig = {
    materials: [
      {
        id: 1,
        name: 'soil',
        density: 1,
        hardness: 1,
        porosity: 0.5,
        permeability: 1,
        compaction: { density: 1, hardness: 1, porosity: 1, permeability: 1 },
        erosion: activeReactions ? { threshold: 0, rate: 2550, settlingRate: 255 } : undefined
      },
      ...(activeReactions
        ? [
            {
              id: 2,
              name: 'erodible',
              density: 1,
              hardness: 1,
              porosity: 0,
              permeability: 0,
              compaction: { density: 1, hardness: 1, porosity: 1, permeability: 1 },
              erosion: { threshold: 0, rate: 2550, settlingRate: 255 }
            },
            {
              id: 3,
              name: 'salt',
              density: 1,
              hardness: 1,
              porosity: 0,
              permeability: 0,
              compaction: { density: 1, hardness: 1, porosity: 1, permeability: 1 }
            }
          ]
        : [])
    ],
    generator: { type: 'flat', materialId: 1, height: 8, compactionDepth: 4 },
    chunkSize: 16,
    maxChunks: 256,
    liquid: { stepSeconds: 0.05, gravity: { type: 'constant', vector: [0, -1, 0] } },
    scheduler: { maxPending: 2, maxRegions: 256 },
    phase: {
      primaryDensity: 1,
      secondaryDensity: 0.8,
      secondaryViscosity: 2,
      separationRate: 1,
      minPorePermeability: 0.5
    },
    sediment: {},
    primarySolute: {
      rules: [
        {
          materialId: 1,
          solubility: 1,
          dissolveRate: activeReactions ? 2550 : 0,
          precipitateRate: activeReactions ? 255 : 0
        },
        ...(activeReactions
          ? [{ materialId: 3, solubility: 1, dissolveRate: 2550, precipitateRate: 0 }]
          : [])
      ]
    }
  };
  try {
    await client.request({ kind: 'init', config });
    const regions: VoxelCoord[] = [];
    for (let z = 0; z < 16; z++)
      for (let x = 0; x < 16; x++) {
        const coord: VoxelCoord = [x, 0, z];
        if (z < 4 && x < 8) {
          regions.push(coord);
          await client.request({ kind: 'mode', coord, mode: 'active' });
        } else await client.request({ kind: 'chunk', coord });
      }
    for (const [x, , z] of regions)
      for (let dz = 0; dz < 16; dz += 4)
        for (let dx = 0; dx < 16; dx += 4) {
          const position: VoxelCoord = [x * 16 + dx, 8, z * 16 + dz];
          await client.request({
            kind: 'liquid',
            phase: 'primary',
            compartment: 'free',
            operation: 'add',
            position,
            amount: 0.25
          });
          await client.request({
            kind: 'liquid',
            phase: 'secondary',
            compartment: 'free',
            operation: 'add',
            position,
            amount: 0.25
          });
          await client.request({
            kind: 'component',
            component: 'sediment',
            operation: 'add',
            position,
            materialId: 1,
            mass: 0.02
          });
          await client.request({
            kind: 'component',
            component: 'primarySolute',
            operation: 'add',
            position,
            materialId: 1,
            mass: 0.03
          });
          if (activeReactions) {
            await client.request({
              kind: 'solid',
              operation: 'add',
              position: [position[0] + 1, 8, position[2]],
              materialId: 2,
              amount: 255
            });
            await client.request({
              kind: 'solid',
              operation: 'add',
              position: [position[0] + 2, 8, position[2]],
              materialId: 3,
              amount: 255
            });
            await client.request({
              kind: 'liquid',
              phase: 'primary',
              compartment: 'free',
              operation: 'add',
              position: [position[0] + 3, 8, position[2]],
              amount: 0.2
            });
          }
        }
    const solidTotals = async () => {
      const totals = new Map<number, number>();
      for (const coord of regions) {
        const chunk = (await client.request({ kind: 'chunk', coord })).value;
        for (let i = 0; i < chunk.occupancy.length; i++) {
          const id = chunk.materials[i]!;
          if (id) totals.set(id, (totals.get(id) ?? 0) + chunk.occupancy[i]! / 255);
        }
      }
      return totals;
    };
    const before = (await client.request({ kind: 'stats' })).value;
    const beforeSolids = activeReactions ? await solidTotals() : undefined;
    let intervals = 0,
      maxGapMs = 0,
      last = performance.now();
    const timer = setInterval(() => {
      const now = performance.now();
      maxGapMs = Math.max(maxGapMs, now - last);
      last = now;
      intervals++;
    }, 16);
    const times: number[] = [],
      bulk: number[] = [],
      phase: number[] = [],
      sediment: number[] = [],
      solute: number[] = [];
    try {
      for (let i = 0; i < 23; i++) {
        const start = performance.now();
        const simulations = activeReactions
          ? (['liquid', 'sediment', 'primarySolute', 'phase'] as const)
          : (['liquid', 'phase'] as const);
        for (const simulation of simulations) {
          const stage = performance.now();
          const result = await client.request({ kind: 'step', simulation, regions });
          if (!result.value.committed) throw new Error('Worker job did not commit');
          if (i >= 3)
            (simulation === 'liquid'
              ? bulk
              : simulation === 'phase'
                ? phase
                : simulation === 'sediment'
                  ? sediment
                  : solute
            ).push(performance.now() - stage);
        }
        if (i >= 3) times.push(performance.now() - start);
      }
    } finally {
      clearInterval(timer);
    }
    times.sort((a, b) => a - b);
    bulk.sort((a, b) => a - b);
    phase.sort((a, b) => a - b);
    sediment.sort((a, b) => a - b);
    solute.sort((a, b) => a - b);
    let realtimeStats:
      { requested: number; completed: number; skipped: number; elapsedMs: number } | undefined;
    if (realtime) {
      let requested = 0,
        completed = 0,
        skipped = 0,
        current: Promise<void> | undefined;
      let failure: unknown;
      const start = performance.now();
      const interval = setInterval(() => {
        requested++;
        if (current) {
          skipped++;
          return;
        }
        current = (async () => {
          const sequence = activeReactions
            ? (['liquid', 'sediment', 'primarySolute', 'phase'] as const)
            : (['liquid', 'phase'] as const);
          for (const simulation of sequence) {
            const response = await client.request({ kind: 'step', simulation, regions });
            if (!response.value.committed) throw new Error('Realtime worker job did not commit');
          }
          completed++;
        })()
          .catch((error: unknown) => {
            failure = error;
          })
          .finally(() => {
            current = undefined;
          });
      }, 50);
      await new Promise<void>((resolve) => setTimeout(resolve, 2000));
      clearInterval(interval);
      if (current) await current;
      if (failure) throw failure;
      realtimeStats = { requested, completed, skipped, elapsedMs: performance.now() - start };
    }
    const after = (await client.request({ kind: 'stats' })).value;
    const oilBefore = (before.phase?.free ?? 0) + (before.phase?.pore ?? 0),
      oilAfter = (after.phase?.free ?? 0) + (after.phase?.pore ?? 0);
    const drift = {
      liquid: Math.abs(before.liquid.totalLiquid - after.liquid.totalLiquid),
      oil: Math.abs(oilBefore - oilAfter),
      ...(!activeReactions
        ? {
            sediment: Math.abs(
              (new Map(before.sediment).get(1) ?? 0) - (new Map(after.sediment).get(1) ?? 0)
            ),
            solute: Math.abs(
              (new Map(before.primarySolute).get(1) ?? 0) -
                (new Map(after.primarySolute).get(1) ?? 0)
            )
          }
        : {})
    };
    const afterSolids = activeReactions ? await solidTotals() : undefined;
    const totalBefore = (id: number) =>
      (beforeSolids?.get(id) ?? 0) +
      (new Map(before.sediment).get(id) ?? 0) +
      (new Map(before.primarySolute).get(id) ?? 0);
    const totalAfter = (id: number) =>
      (afterSolids?.get(id) ?? 0) +
      (new Map(after.sediment).get(id) ?? 0) +
      (new Map(after.primarySolute).get(id) ?? 0);
    const materialDrift = activeReactions
      ? Math.max(...[1, 2, 3].map((id) => Math.abs(totalBefore(id) - totalAfter(id))))
      : 0;
    if (Object.values(drift).some((value) => value > 1e-5))
      throw new Error('Worker lost component inventory');
    if (materialDrift > 1e-5) throw new Error('Worker lost solid material');
    const meshStart = performance.now();
    const mesh = await client.request({ kind: 'mesh', surface: 'primary', coord: regions[0]! });
    const meshMs = performance.now() - meshStart;
    if (
      mesh.revision === null ||
      mesh.value.revision !== mesh.revision ||
      !client.isCurrent(mesh.revision)
    )
      throw new Error('Invalid worker mesh revision');
    const result = {
      cells: after.liquid.activeCells,
      residentCells: 256 * 16 ** 3,
      cycles: times.length,
      activeReactions,
      p50CycleMs: times[10],
      p95CycleMs: times[18],
      bulkP95Ms: bulk[18],
      phaseP95Ms: phase[18],
      sedimentP95Ms: activeReactions ? sediment[18] : undefined,
      soluteP95Ms: activeReactions ? solute[18] : undefined,
      intervalCallbacks: intervals,
      maxIntervalGapMs: maxGapMs,
      realtime: realtimeStats,
      meshMs,
      meshVertices: mesh.value.positions.length / 3,
      wetFreeCells: after.liquid.wetFreeCells,
      wetPoreCells: after.liquid.wetPoreCells,
      drift,
      materialDrift,
      suspendedErodibleMass: activeReactions ? (new Map(after.sediment).get(2) ?? 0) : undefined,
      dissolvedSaltMass: activeReactions ? (new Map(after.primarySolute).get(3) ?? 0) : undefined
    };
    await client.request({ kind: 'dispose' });
    return result;
  } finally {
    client.close();
    worker.terminate();
    URL.revokeObjectURL(url);
  }
}
Object.assign(globalThis, { benchmarkPersistentPlanetWorker });
