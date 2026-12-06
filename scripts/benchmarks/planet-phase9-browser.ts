import { chromium } from '@playwright/test';
const build = await Bun.build({
  entrypoints: ['scripts/benchmarks/planet-phase9-entry.ts'],
  target: 'browser',
  format: 'iife'
});
if (!build.success || !build.outputs[0]) throw new Error('Browser fixture build failed');
const browser = await chromium.launch({ headless: true });
const parseCount = (prefix: string, fallback: number) => {
  const value = Bun.argv.find((arg) => arg.startsWith(`${prefix}=`));
  return value ? Number(value.slice(prefix.length + 1)) : fallback;
};
const warmup = parseCount('--warmup', 1),
  samples = parseCount('--samples', 5),
  maxCachedFaces = parseCount('--face-cache', 65536),
  minTransfer = parseCount('--min-transfer', 0);
const activeReactions = Bun.argv.includes('--active-reactions');
try {
  const page = await browser.newPage();
  await page.addScriptTag({ content: await build.outputs[0].text() });
  const profiling = Bun.argv.includes('--profile');
  const cdp = profiling ? await page.context().newCDPSession(page) : undefined;
  if (cdp) {
    await cdp.send('Profiler.enable');
    await cdp.send('Profiler.start');
  }
  const result = await page.evaluate(
    ({ warmup, samples, activeReactions, maxCachedFaces, minTransfer }) => ({
      userAgent: navigator.userAgent,
      workload: (
        globalThis as unknown as {
          runPhase9Benchmark: (
            warmup: number,
            samples: number,
            active: boolean,
            cache: number,
            minTransfer: number
          ) => unknown;
        }
      ).runPhase9Benchmark(warmup, samples, activeReactions, maxCachedFaces, minTransfer)
    }),
    { warmup, samples, activeReactions, maxCachedFaces, minTransfer }
  );
  console.log(JSON.stringify(result, null, 2));
  if (cdp) {
    const { profile } = await cdp.send('Profiler.stop');
    const nodes = new Map(
      profile.nodes.map((node) => [node.id, node.callFrame.functionName || '(anonymous)'])
    );
    const samples = new Map<string, number>();
    for (const id of profile.samples ?? []) {
      const name = nodes.get(id) ?? '(unknown)';
      samples.set(name, (samples.get(name) ?? 0) + 1);
    }
    console.log(
      JSON.stringify({ cpuSamples: [...samples].sort((a, b) => b[1] - a[1]).slice(0, 20) }, null, 2)
    );
  }
} finally {
  await browser.close();
}
