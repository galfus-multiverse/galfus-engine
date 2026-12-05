import { chromium } from '@playwright/test';
import { homedir } from 'node:os';
import { resolve } from 'node:path';
import { mkdir } from 'node:fs/promises';

const root = resolve(import.meta.dir, '../..');
const output = resolve(root, '.tmp/dynamic-geometry-benchmark');
const bindgen = Bun.which('wasm-bindgen') ?? resolve(homedir(), '.cargo/bin/wasm-bindgen');
function run(cmd: string[]) {
  const result = Bun.spawnSync({ cmd, cwd: root, stdout: 'pipe', stderr: 'inherit' });
  if (result.exitCode !== 0) {
    throw new Error(`Command failed: ${cmd.join(' ')}\n${result.stdout.toString()}`);
  }
}
await mkdir(resolve(output, 'pkg'), { recursive: true });
if (!Bun.argv.includes('--skip-build')) {
  run(['bun', 'run', 'codegen']);
  run([
    'cargo',
    'build',
    '--locked',
    '--release',
    '-p',
    'galfus-browser',
    '--target',
    'wasm32-unknown-unknown'
  ]);
  run([
    bindgen,
    '--target',
    'web',
    '--out-dir',
    resolve(output, 'pkg'),
    '--out-name',
    'galfus_browser',
    resolve(root, 'build/cargo-target/wasm32-unknown-unknown/release/galfus_browser.wasm')
  ]);
}
run([
  'bun',
  'build',
  'scripts/benchmarks/dynamic-geometry-browser-entry.ts',
  '--target',
  'browser',
  '--outfile',
  resolve(output, 'bench.js')
]);
await Bun.write(
  resolve(output, 'index.html'),
  '<canvas id="bench" width="256" height="256"></canvas><script type="module" src="/bench.js"></script>'
);
const server = Bun.serve({
  port: 0,
  async fetch(request) {
    const path = resolve(output, new URL(request.url).pathname.slice(1) || 'index.html');
    if (!path.startsWith(`${output}/`)) return new Response('Forbidden', { status: 403 });
    const file = Bun.file(path);
    return (await file.exists()) ? new Response(file) : new Response('Not found', { status: 404 });
  }
});
const browser = await chromium.launch({
  headless: true,
  args: [
    '--enable-unsafe-webgpu',
    '--enable-webgl',
    '--ignore-gpu-blocklist',
    '--use-angle=swiftshader'
  ]
});
try {
  const page = await browser.newPage();
  page.on('pageerror', (error) => console.error(error));
  const query = Bun.argv.includes('--no-physics') ? '?noPhysics' : '';
  await page.goto(`http://127.0.0.1:${server.port}/${query}`);
  await page.waitForFunction(() => Boolean((window as any).benchmarkResult), undefined, {
    timeout: 30_000
  });
  const result = await page.evaluate(async () => await (window as any).benchmarkResult);
  if (result.error) throw new Error(`${result.error}\n${result.stack}`);
  console.log(JSON.stringify(result, null, 2));
} finally {
  await browser.close();
  server.stop(true);
}
