import { chromium } from '@playwright/test';
const build = await Bun.build({
  entrypoints: [
    'scripts/benchmarks/planet-worker-runtime-entry.ts',
    'scripts/benchmarks/planet-worker-client-entry.ts'
  ],
  target: 'browser',
  format: 'iife'
});
if (!build.success || build.outputs.length !== 2) throw new Error('Worker fixture build failed');
const worker = build.outputs.find((output) =>
  output.path.endsWith('planet-worker-runtime-entry.js')
);
const host = build.outputs.find((output) => output.path.endsWith('planet-worker-client-entry.js'));
if (!worker || !host) throw new Error('Missing fixture bundle');
const browser = await chromium.launch({ headless: true });
try {
  const page = await browser.newPage();
  await page.addScriptTag({ content: await host.text() });
  const result = await page.evaluate(
    async (source) =>
      (
        globalThis as unknown as { exercisePlanetWorker: (source: string) => Promise<unknown> }
      ).exercisePlanetWorker(source),
    await worker.text()
  );
  console.log(JSON.stringify(result, null, 2));
} finally {
  await browser.close();
}
