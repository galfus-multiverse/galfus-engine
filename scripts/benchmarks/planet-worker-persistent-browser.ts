import { chromium } from '@playwright/test';
const build = await Bun.build({
  entrypoints: [
    'scripts/benchmarks/planet-worker-runtime-entry.ts',
    'scripts/benchmarks/planet-worker-persistent-entry.ts'
  ],
  target: 'browser',
  format: 'iife'
});
if (!build.success || build.outputs.length !== 2) throw new Error('Worker fixture build failed');
const worker = build.outputs.find((output) =>
  output.path.endsWith('planet-worker-runtime-entry.js')
);
const host = build.outputs.find((output) =>
  output.path.endsWith('planet-worker-persistent-entry.js')
);
if (!worker || !host) throw new Error('Missing fixture bundle');
const browser = await chromium.launch({ headless: true });
const activeReactions = Bun.argv.includes('--active-reactions');
const realtime = Bun.argv.includes('--realtime');
try {
  const page = await browser.newPage();
  await page.addScriptTag({ content: await host.text() });
  const result = await page.evaluate(
    async ({ source, activeReactions, realtime }) =>
      (
        globalThis as unknown as {
          benchmarkPersistentPlanetWorker: (
            source: string,
            active: boolean,
            realtime: boolean
          ) => Promise<unknown>;
        }
      ).benchmarkPersistentPlanetWorker(source, activeReactions, realtime),
    { source: await worker.text(), activeReactions, realtime }
  );
  console.log(JSON.stringify(result, null, 2));
} finally {
  await browser.close();
}
