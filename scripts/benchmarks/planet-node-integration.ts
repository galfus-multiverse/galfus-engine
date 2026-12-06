import { mkdir } from 'node:fs/promises';
import { resolve } from 'node:path';
const output = resolve('.tmp/planet-node-integration');
await mkdir(output, { recursive: true });
const build = await Bun.build({
  entrypoints: ['scripts/benchmarks/planet-node-integration-entry.ts'],
  target: 'node',
  format: 'esm',
  outdir: output,
  naming: '[name].mjs'
});
if (!build.success || !build.outputs[0]) throw new Error('Node fixture build failed');
if (!Bun.which('node')) throw new Error('Node.js is required to run the Node fixture');
const result = Bun.spawnSync(['node', build.outputs[0].path], {
  stdout: 'inherit',
  stderr: 'inherit'
});
if (result.exitCode !== 0) throw new Error('Node integration failed');
