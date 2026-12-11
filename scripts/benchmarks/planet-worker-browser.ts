import { chromium } from '@playwright/test';

const build = await Bun.build({
  entrypoints: ['scripts/benchmarks/planet-worker-entry.ts'],
  target: 'browser',
  format: 'iife'
});
if (!build.success || !build.outputs[0]) throw new Error('Worker fixture build failed');
const browser = await chromium.launch({ headless: true });
try {
  const page = await browser.newPage();
  const source = await build.outputs[0].text();
  const result = await page.evaluate(async (workerSource) => {
    const url = URL.createObjectURL(new Blob([workerSource], { type: 'text/javascript' }));
    const worker = new Worker(url);
    let revision = 1,
      nextId = 0,
      pending = false;
    const request = (
      data: Record<string, unknown>,
      transfer: ArrayBuffer[] = []
    ): Promise<Record<string, unknown>> => {
      if (pending) return Promise.reject(new Error('Worker queue full'));
      pending = true;
      const id = ++nextId,
        requestRevision = revision;
      return new Promise((resolve, reject) => {
        worker.onmessage = (event: MessageEvent<Record<string, unknown>>) => {
          pending = false;
          if (event.data['id'] !== id || event.data['revision'] !== requestRevision)
            return reject(new Error('Unexpected response'));
          if (event.data['kind'] === 'error')
            return reject(new Error(String(event.data['message'])));
          if (revision !== requestRevision) return reject(new Error('Stale revision'));
          resolve(event.data);
        };
        worker.onerror = (error) => {
          pending = false;
          reject(error);
        };
        worker.postMessage({ ...data, id, revision: requestRevision }, transfer);
      });
    };
    let intervals = 0,
      maxGapMs = 0,
      last = performance.now();
    const timer = setInterval(() => {
      const now = performance.now();
      maxGapMs = Math.max(maxGapMs, now - last);
      last = now;
      intervals++;
    }, 16);
    try {
      const transferTimes: number[] = [],
        copyTimes: number[] = [];
      for (let i = 0; i < 12; i++)
        for (const move of [true, false]) {
          const snapshot = new Float64Array(131072 * 3);
          snapshot[0] = 0.25;
          const transferStart = performance.now();
          const echoed = await request(
            { kind: 'echo', buffer: snapshot.buffer },
            move ? [snapshot.buffer] : []
          );
          const elapsed = performance.now() - transferStart,
            returned = echoed['buffer'] as ArrayBuffer;
          if (
            returned.byteLength !== 131072 * 3 * 8 ||
            new Float64Array(returned)[0] !== 0.25 ||
            snapshot.byteLength !== (move ? 0 : returned.byteLength)
          )
            throw new Error('Buffer handoff was invalid');
          if (i >= 2) (move ? transferTimes : copyTimes).push(elapsed);
        }
      transferTimes.sort((a, b) => a - b);
      copyTimes.sort((a, b) => a - b);
      const start = performance.now();
      const stale = request({ kind: 'simulate', warmup: 1, samples: 3 });
      const overlapRejected = await request({ kind: 'echo', buffer: new ArrayBuffer(8) }).then(
        () => false,
        () => true
      );
      setTimeout(() => {
        revision++;
      }, 50);
      const staleRejected = await stale.then(
        () => false,
        (error: Error) => error.message === 'Stale revision'
      );
      if (!overlapRejected || !staleRejected)
        throw new Error('Worker backpressure or revision check failed');
      const completed = await request({ kind: 'simulate', warmup: 1, samples: 3 });
      return {
        transferBytes: 131072 * 3 * 8,
        transferP50Ms: transferTimes[5],
        transferP95Ms: transferTimes[9],
        copyP50Ms: copyTimes[5],
        copyP95Ms: copyTimes[9],
        overlapRejected,
        staleRejected,
        intervalCallbacks: intervals,
        maxIntervalGapMs: maxGapMs,
        totalWorkerMs: performance.now() - start,
        workload: completed['workload']
      };
    } finally {
      clearInterval(timer);
      worker.terminate();
      URL.revokeObjectURL(url);
    }
  }, source);
  console.log(JSON.stringify(result, null, 2));
} finally {
  await browser.close();
}
