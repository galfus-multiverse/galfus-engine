import { chromium } from '@playwright/test';

const build = await Bun.build({
  entrypoints: ['scripts/benchmarks/planet-mesh-entry.ts'],
  target: 'browser',
  format: 'iife'
});
if (!build.success || !build.outputs[0])
  throw new Error(`Browser build failed: ${build.logs.join('\n')}`);
const browser = await chromium.launch({ headless: true });
try {
  const page = await browser.newPage();
  await page.addScriptTag({ content: await build.outputs[0].text() });
  const result = await page.evaluate(() => ({
    userAgent: navigator.userAgent,
    workload: (
      globalThis as unknown as { runPlanetMeshBenchmark: () => unknown }
    ).runPlanetMeshBenchmark()
  }));
  console.log(JSON.stringify(result, null, 2));
} finally {
  await browser.close();
}
