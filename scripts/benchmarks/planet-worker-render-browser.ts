import { chromium } from '@playwright/test';
import { PNG } from 'pngjs';
import { resolve } from 'node:path';
import { homedir } from 'node:os';
import { mkdir } from 'node:fs/promises';

const root = resolve('.tmp/planet-render');
await mkdir(resolve(root, 'pkg'), { recursive: true });
const wasm = resolve('build/cargo-target/wasm32-unknown-unknown/release/galfus_browser.wasm');
if (!(await Bun.file(wasm).exists()))
  throw new Error('Build the release galfus-browser WASM target first');
const bindgen = Bun.which('wasm-bindgen') ?? resolve(homedir(), '.cargo/bin/wasm-bindgen');
const binding = Bun.spawnSync([
  bindgen,
  '--target',
  'web',
  '--out-dir',
  resolve(root, 'pkg'),
  '--out-name',
  'galfus_browser',
  wasm
]);
if (binding.exitCode !== 0) throw new Error(`wasm-bindgen failed: ${binding.stderr.toString()}`);
const build = await Bun.build({
  entrypoints: [
    'scripts/benchmarks/planet-worker-render-entry.ts',
    'scripts/benchmarks/planet-worker-runtime-entry.ts'
  ],
  target: 'browser',
  format: 'esm'
});
if (!build.success || build.outputs.length !== 2) throw new Error('Browser fixture build failed');
const host = build.outputs.find((item) => item.path.endsWith('planet-worker-render-entry.js'));
const worker = build.outputs.find((item) => item.path.endsWith('planet-worker-runtime-entry.js'));
if (!host || !worker) throw new Error('Missing fixture bundle');
const js = await host.text();
const workerJs = await worker.text();
const server = Bun.serve({
  port: 0,
  async fetch(req) {
    const path = new URL(req.url).pathname;
    if (path === '/')
      return new Response(
        '<canvas id="bench" width="256" height="256"></canvas><script type="module" src="/entry.js"></script>',
        { headers: { 'content-type': 'text/html' } }
      );
    if (path === '/entry.js')
      return new Response(js, { headers: { 'content-type': 'text/javascript' } });
    if (path === '/worker.js')
      return new Response(workerJs, { headers: { 'content-type': 'text/javascript' } });
    if (path !== '/pkg/galfus_browser.js' && path !== '/pkg/galfus_browser_bg.wasm')
      return new Response('not found', { status: 404 });
    const file = Bun.file(resolve(root, path.slice(1)));
    return new Response(file, {
      headers: { 'content-type': path.endsWith('.wasm') ? 'application/wasm' : 'text/javascript' }
    });
  }
});
const headed = Bun.argv.includes('--headed');
const browser = await chromium.launch({
  headless: !headed,
  args: [
    '--enable-unsafe-webgpu',
    '--enable-webgl',
    '--ignore-gpu-blocklist',
    ...(headed
      ? []
      : ['--use-angle=swiftshader', '--enable-features=Vulkan', '--use-webgpu-adapter=swiftshader'])
  ]
});
try {
  const page = await browser.newPage({ viewport: { width: 300, height: 300 } });
  const pageErrors: Error[] = [];
  page.on('pageerror', (error) => pageErrors.push(error));
  page.on('console', (message) => console.error(message.type(), message.text()));
  await page.goto(`http://127.0.0.1:${server.port}/`);
  await page.waitForFunction(() => 'workerPlanetVisualReady' in globalThis, undefined, {
    timeout: 30_000
  });
  await page.evaluate(async () => {
    await (globalThis as unknown as { workerPlanetVisualReady: Promise<unknown> })
      .workerPlanetVisualReady;
  });
  await page.waitForTimeout(4000);
  const before = PNG.sync.read(await page.locator('canvas').screenshot());
  const distances = await page.evaluate(async () => {
    const app = await (
      globalThis as unknown as {
        workerPlanetVisualReady: Promise<{
          distance: () => number | undefined;
          sphereDistance: () => number | undefined;
          renderStats: () => unknown;
          edit: () => Promise<void>;
        }>;
      }
    ).workerPlanetVisualReady;
    const before = app.distance();
    const sphereBefore = app.sphereDistance();
    await app.edit();
    return {
      before,
      after: app.distance(),
      sphereBefore,
      sphereAfter: app.sphereDistance(),
      renderStats: app.renderStats()
    };
  });
  if (
    distances.before === undefined ||
    distances.after === undefined ||
    distances.after < distances.before + 0.5 ||
    distances.sphereBefore === undefined ||
    distances.sphereAfter === undefined ||
    distances.sphereAfter < distances.sphereBefore + 0.5
  )
    throw new Error(`Browser collision did not follow the edit: ${JSON.stringify(distances)}`);
  await page.waitForTimeout(500);
  const edited = PNG.sync.read(await page.locator('canvas').screenshot());
  await page.evaluate(async () => {
    const app = await (
      globalThis as unknown as {
        workerPlanetVisualReady: Promise<{
          remove: () => Promise<void>;
          distance: () => number | undefined;
        }>;
      }
    ).workerPlanetVisualReady;
    await app.remove();
    if (app.distance() !== undefined) throw new Error('Removed region still collides');
  });
  await page.waitForTimeout(200);
  const after = PNG.sync.read(await page.locator('canvas').screenshot());
  function changedPixels(a: PNG, b: PNG): number {
    let changed = 0;
    for (let i = 0; i < a.data.length; i += 4)
      if (
        Math.abs(a.data[i]! - b.data[i]!) +
          Math.abs(a.data[i + 1]! - b.data[i + 1]!) +
          Math.abs(a.data[i + 2]! - b.data[i + 2]!) >
        30
      )
        changed++;
    return changed;
  }
  const editedPixels = changedPixels(before, edited);
  const removedPixels = changedPixels(edited, after);
  const showPhase = async (name: 'primary' | 'secondary') => {
    await page.evaluate(async (phase) => {
      const app = await (
        globalThis as unknown as {
          workerPlanetVisualReady: Promise<{
            primary: () => Promise<void>;
            secondary: () => Promise<void>;
          }>;
        }
      ).workerPlanetVisualReady;
      await app[phase]();
    }, name);
    await page.waitForTimeout(200);
    return PNG.sync.read(await page.locator('canvas').screenshot());
  };
  const primary = await showPhase('primary');
  const secondary = await showPhase('secondary');
  const primaryPixels = changedPixels(after, primary),
    secondaryPixels = changedPixels(primary, secondary);
  const engineErrors = await page.evaluate(async () => {
    const app = await (
      globalThis as unknown as { workerPlanetVisualReady: Promise<{ errors: () => unknown[] }> }
    ).workerPlanetVisualReady;
    return app.errors();
  });
  const pixels = before.width * before.height;
  if (
    editedPixels < 100 ||
    removedPixels < 100 ||
    primaryPixels < 100 ||
    secondaryPixels < 100 ||
    engineErrors.length > 0 ||
    editedPixels >= pixels - 100 ||
    removedPixels >= pixels - 100
  )
    throw new Error(
      `Planet visual comparison failed: edited=${editedPixels}, removed=${removedPixels}`
    );
  if (pageErrors.length)
    throw new Error(
      `Browser fixture errors: ${pageErrors.map((error) => error.message).join('; ')}`
    );
  console.log(
    JSON.stringify(
      {
        editedPixels,
        removedPixels,
        primaryPixels,
        secondaryPixels,
        engineErrors,
        imagePixels: pixels,
        collisionDistances: distances
      },
      null,
      2
    )
  );
} finally {
  await browser.close();
  server.stop();
}
