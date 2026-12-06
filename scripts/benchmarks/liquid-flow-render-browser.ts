import { chromium } from '@playwright/test';
import { PNG } from 'pngjs';
import { mkdir } from 'node:fs/promises';
import { homedir } from 'node:os';
import { resolve } from 'node:path';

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
if (binding.exitCode !== 0) throw new Error(binding.stderr.toString());
const build = await Bun.build({
  entrypoints: ['scripts/benchmarks/liquid-flow-render-entry.ts'],
  target: 'browser',
  format: 'esm'
});
if (!build.success || !build.outputs[0]) throw new Error('Browser fixture build failed');
const js = await build.outputs[0].text();
const server = Bun.serve({
  port: 0,
  fetch(req) {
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
    return new Response(Bun.file(resolve(root, path.slice(1))), {
      headers: { 'content-type': path.endsWith('.wasm') ? 'application/wasm' : 'text/javascript' }
    });
  }
});
const browser = await chromium.launch({
  headless: true,
  args: [
    '--enable-unsafe-webgpu',
    '--enable-webgl',
    '--ignore-gpu-blocklist',
    '--use-angle=swiftshader',
    '--enable-features=Vulkan',
    '--use-webgpu-adapter=swiftshader'
  ]
});
try {
  const page = await browser.newPage({ viewport: { width: 300, height: 300 } }),
    errors: Error[] = [];
  page.on('pageerror', (error) => errors.push(error));
  await page.goto(`http://127.0.0.1:${server.port}/`);
  await page.waitForFunction(() => 'liquidVisualReady' in globalThis, undefined, {
    timeout: 30_000
  });
  await page.evaluate(async () => {
    await (globalThis as unknown as { liquidVisualReady: Promise<unknown> }).liquidVisualReady;
  });
  await page.waitForTimeout(3000);
  const set = async (direction: number) => {
    await page.evaluate(async (value) => {
      const app = await (
        globalThis as unknown as { liquidVisualReady: Promise<{ direction: (n: number) => void }> }
      ).liquidVisualReady;
      app.direction(value);
    }, direction);
    await page.waitForTimeout(250);
  };
  const advance = async () => {
    await page.evaluate(async () => {
      const app = await (
        globalThis as unknown as { liquidVisualReady: Promise<{ advance: (n: number) => void }> }
      ).liquidVisualReady;
      app.advance(0.25);
    });
    await page.waitForTimeout(250);
  };
  const capture = async () => PNG.sync.read(await page.locator('canvas').screenshot());
  function shift(a: PNG, b: PNG) {
    let best = Infinity,
      offset = 0;
    for (let dx = -30; dx <= 30; dx++) {
      let score = 0;
      for (let x = 60; x < 196; x++)
        for (let y = 100; y < 156; y += 4) {
          const i = (y * a.width + x) * 4,
            j = (y * b.width + x + dx) * 4;
          for (let c = 0; c < 3; c++) score += (a.data[i + c]! - b.data[j + c]!) ** 2;
        }
      if (score < best || (score === best && Math.abs(dx) < Math.abs(offset))) {
        best = score;
        offset = dx;
      }
    }
    return { offset, score: best };
  }
  await set(0);
  const still1 = await capture();
  await advance();
  const still2 = await capture();
  await set(1);
  const right1 = await capture();
  await advance();
  const right2 = await capture();
  await set(-1);
  const left1 = await capture();
  await advance();
  const left2 = await capture();
  const still = shift(still1, still2),
    right = shift(right1, right2),
    left = shift(left1, left2);
  await page.evaluate(async () => {
    const app = await (
      globalThis as unknown as { liquidVisualReady: Promise<{ showActual: () => void }> }
    ).liquidVisualReady;
    app.showActual();
  });
  await page.waitForTimeout(250);
  const actual = await capture();
  await page.evaluate(async () => {
    const app = await (
      globalThis as unknown as { liquidVisualReady: Promise<{ removeActual: () => void }> }
    ).liquidVisualReady;
    app.removeActual();
  });
  await page.waitForTimeout(250);
  const empty = await capture();
  let surfacePixels = 0;
  for (let i = 0; i < actual.data.length; i += 4)
    if (
      Math.abs(actual.data[i]! - empty.data[i]!) +
        Math.abs(actual.data[i + 1]! - empty.data[i + 1]!) +
        Math.abs(actual.data[i + 2]! - empty.data[i + 2]!) >
      30
    )
      surfacePixels++;
  const invoke = async (method: 'showPhases' | 'removeSecondary' | 'removePrimary') => {
    await page.evaluate(async (name) => {
      const app = await (
        globalThis as unknown as { liquidVisualReady: Promise<Record<string, () => void>> }
      ).liquidVisualReady;
      app[name]!();
    }, method);
    await page.waitForTimeout(250);
  };
  await invoke('showPhases');
  const both = await capture();
  await invoke('removeSecondary');
  const primary = await capture();
  await invoke('removePrimary');
  const phaseEmpty = await capture();
  const difference = (a: PNG, b: PNG) => {
    let pixels = 0;
    for (let i = 0; i < a.data.length; i += 4)
      if (
        Math.abs(a.data[i]! - b.data[i]!) +
          Math.abs(a.data[i + 1]! - b.data[i + 1]!) +
          Math.abs(a.data[i + 2]! - b.data[i + 2]!) >
        30
      )
        pixels++;
    return pixels;
  };
  const secondaryPixels = difference(both, primary),
    primaryPixels = difference(primary, phaseEmpty);
  const engineErrors = await page.evaluate(async () => {
    const app = await (
      globalThis as unknown as { liquidVisualReady: Promise<{ errors: () => unknown[] }> }
    ).liquidVisualReady;
    return app.errors();
  });
  console.log(
    JSON.stringify(
      { still, right, left, surfacePixels, primaryPixels, secondaryPixels, engineErrors },
      null,
      2
    )
  );
  if (
    errors.length ||
    engineErrors.length ||
    still.offset !== 0 ||
    still.score > 1000 ||
    right.offset < 2 ||
    left.offset > -2 ||
    surfacePixels < 100 ||
    primaryPixels < 100 ||
    secondaryPixels < 100 ||
    surfacePixels > actual.width * actual.height - 100
  )
    throw new Error(
      `Liquid flow visual verification failed: ${errors.map((e) => e.message).join('; ')}`
    );
} finally {
  await browser.close();
  server.stop();
}
