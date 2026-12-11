import { mkdir } from 'node:fs/promises';
import { resolve } from 'node:path';

const output = resolve('.tmp/planet-phase9-node');
await mkdir(output, { recursive: true });
const build = await Bun.build({
  entrypoints: ['scripts/benchmarks/planet-phase9-entry.ts'],
  target: 'node',
  format: 'esm',
  outdir: output,
  naming: '[name].mjs'
});
if (!build.success || !build.outputs[0]) throw new Error('Node fixture build failed');
const script =
  "import { pathToFileURL } from 'node:url'; await import(pathToFileURL(process.argv[1]).href); console.log(JSON.stringify({node: process.version, workload: globalThis.runPhase9Benchmark()}, null, 2));";
if (!Bun.which('node')) throw new Error('Node.js is required to run the Node fixture');
const result = Bun.spawnSync(['node', '--input-type=module', '-e', script, build.outputs[0].path], {
  stdout: 'inherit',
  stderr: 'inherit'
});
if (result.exitCode !== 0) throw new Error('Node fixture failed');
