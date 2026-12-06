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
  entrypoints: ['scripts/benchmarks/planet-render-entry.ts'],
  target: 'browser',
  format: 'esm'
});
if (!build.success || !build.outputs[0]) throw new Error('Browser fixture build failed');
const js = await build.outputs[0].text();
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
  await page.waitForFunction(() => 'planetVisualReady' in globalThis, undefined, {
    timeout: 30_000
  });
  await page.evaluate(async () => {
    await (globalThis as unknown as { planetVisualReady: Promise<unknown> }).planetVisualReady;
  });
  await page.waitForTimeout(4000);
  const before = PNG.sync.read(await page.locator('canvas').screenshot());
  const distances = await page.evaluate(async () => {
    const app = await (
      globalThis as unknown as {
        planetVisualReady: Promise<{
          distance: () => number | undefined;
          sphereDistance: () => number | undefined;
          edit: () => void;
        }>;
      }
    ).planetVisualReady;
    const before = app.distance();
    const sphereBefore = app.sphereDistance();
    app.edit();
    return { before, after: app.distance(), sphereBefore, sphereAfter: app.sphereDistance() };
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
        planetVisualReady: Promise<{ remove: () => void; distance: () => number | undefined }>;
      }
    ).planetVisualReady;
    app.remove();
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
  const pixels = before.width * before.height;
  if (
    editedPixels < 100 ||
    removedPixels < 100 ||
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
      { editedPixels, removedPixels, imagePixels: pixels, collisionDistances: distances },
      null,
      2
    )
  );
} finally {
  await browser.close();
  server.stop();
}
