import { cpus, platform, release } from 'node:os';
import { resolve } from 'node:path';
import { GalfusBun } from '../../sdk/bun/galfus';
import { runDynamicGeometryBenchmark } from './dynamic-geometry-workload';

const libraryName =
  process.platform === 'win32'
    ? 'galfus_native.dll'
    : process.platform === 'darwin'
      ? 'libgalfus_native.dylib'
      : 'libgalfus_native.so';
const library = resolve(import.meta.dir, '../../build/cargo-target/release', libraryName);
const engine = new GalfusBun(library);
engine.platformInitHeadless();
try {
  const result = runDynamicGeometryBenchmark(engine, !Bun.argv.includes('--no-physics'));
  console.log(
    JSON.stringify(
      {
        runtime: 'bun-native',
        os: `${platform()} ${release()}`,
        cpu: cpus()[0]?.model,
        library,
        ...result
      },
      null,
      2
    )
  );
} finally {
  engine.platformShutdown();
}
