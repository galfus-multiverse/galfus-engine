import { initializeGalfusBrowser } from '../../sdk/browser/galfus';
import { runDynamicGeometryBenchmark } from './dynamic-geometry-workload';

async function main() {
  const wasmPath = '/pkg/galfus_browser.js';
  const wasm = await import(wasmPath);
  const engine = await initializeGalfusBrowser(wasm);
  engine.platformInit();
  const windowId = engine.windowCreate({
    id: 1,
    canvasId: 'bench',
    title: 'Benchmark',
    size: [256, 256]
  });
  await engine.multiverseAttachWindow(windowId);
  const gpu = await (navigator as any).gpu?.requestAdapter();
  const info = gpu?.info;
  const result = runDynamicGeometryBenchmark(
    engine,
    !new URLSearchParams(location.search).has('noPhysics')
  );
  engine.windowClose(windowId);
  engine.platformShutdown();
  return {
    runtime: 'chromium-wasm',
    userAgent: navigator.userAgent,
    adapter: info
      ? {
          vendor: info.vendor,
          architecture: info.architecture,
          device: info.device,
          description: info.description
        }
      : null,
    ...result
  };
}

(window as any).benchmarkResult = main().catch((error) => ({
  error: String(error),
  stack: error?.stack
}));
