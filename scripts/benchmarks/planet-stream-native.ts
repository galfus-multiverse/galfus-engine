import { createRuntime } from '@galfus/engine';
import { attachPlanet, createLocalPlanetConnection } from '@galfus/planet';
import { createBunTransport } from '@galfus/transport-bun';
import { LAKE_REGIONS } from '../../host/demos/src/planet/lake-world';
import { createLakeVisuals } from '../../host/demos/src/planet/lake-visuals';

const mode = Bun.argv.includes('--shared') ? 'shared' : 'transfer';
const workers = Bun.argv.find((arg) => arg.startsWith('--workers='))?.split('=')[1];
const meshHz = Bun.argv.find((arg) => arg.startsWith('--mesh-hz='))?.split('=')[1];
const runtime = createRuntime(createBunTransport({ headless: true }));
const realm = runtime.createRealm3D();
const { surfaces } = createLakeVisuals(realm);
const attached = await attachPlanet(runtime, realm, {
  connection: createLocalPlanetConnection('plnt3', {
    createWorker: () =>
      new Worker(new URL('../../host/demos/src/planet/demo-authority-worker.ts', import.meta.url), {
        type: 'module'
      })
  }),
  surfaces,
  meshBuffers: mode,
  meshWorkers: workers === undefined ? undefined : Number(workers),
  meshUpdatesPerSecond: meshHz === undefined ? undefined : Number(meshHz)
});
try {
  attached.setRegions(LAKE_REGIONS);
  await attached.whenReady();
  const frameMs: number[] = [],
    meshMs: number[] = [],
    latencyMs: number[] = [],
    intervalMs: number[] = [];
  const start = performance.now();
  let revision = -1;
  let lastPublication: number | undefined;
  for (let frameId = 1; performance.now() - start < 6500; frameId++) {
    const before = performance.now();
    realm.world.stepPreRender({ frameId, time: (before - start) / 1000, dt: 1 / 60 });
    realm.flush();
    const elapsed = performance.now() - before;
    const stats = attached.stats();
    if (before - start >= 1000) {
      frameMs.push(elapsed);
      if (stats.revision !== revision) {
        meshMs.push(stats.meshMs);
        latencyMs.push(stats.latencyMs);
        if (lastPublication !== undefined) intervalMs.push(before - lastPublication);
        lastPublication = before;
      }
    }
    revision = stats.revision;
    await Bun.sleep(Math.max(1, 1000 / 60 - elapsed));
  }
  const summary = (values: number[]) => {
    const sorted = values.toSorted((a, b) => a - b);
    return {
      count: values.length,
      min: sorted[0] ?? null,
      p50: sorted[Math.floor((values.length - 1) * 0.5)] ?? null,
      p95: sorted[Math.floor((values.length - 1) * 0.95)] ?? null,
      max: sorted.at(-1) ?? null
    };
  };
  console.log(
    JSON.stringify(
      {
        mode,
        publicationAndRealmFlushMs: summary(frameMs),
        workers: workers ?? 'auto',
        meshUpdatesPerSecond: meshHz === undefined ? 5 : Number(meshHz),
        meshGroupMs: summary(meshMs),
        publicationIntervalMs: summary(intervalMs),
        replicaToPublicationMs: summary(latencyMs),
        geometries: attached.stats().geometries
      },
      null,
      2
    )
  );
} finally {
  await attached.dispose();
  runtime.dispose();
}
