import { chromium } from '@playwright/test';

// A layout/transfer experiment only: it is not the voxel implementation or a fluid solver.
const browser = await chromium.launch({ headless: true });
try {
  const page = await browser.newPage();
  const result = await page.evaluate(() => {
    type Chunk = { material: Uint16Array; solid: Uint8Array; compact: Uint8Array };
    const results = [];
    for (const size of [16, 32]) {
      const count = size ** 3;
      const chunks: Chunk[] = [];
      const chunkCount = Math.ceil(1_048_576 / count);
      const active = Math.ceil(131_072 / count);
      const start = performance.now();
      for (let c = 0; c < chunkCount; c++) {
        const material = new Uint16Array(count);
        const solid = new Uint8Array(count);
        const compact = new Uint8Array(count);
        for (let i = 0; i < count; i++) {
          material[i] = 1 + ((i + c) % 3);
          solid[i] = (i + c) % 256;
          compact[i] = (i >> 3) % 256;
        }
        chunks.push({ material, solid, compact });
      }
      const initMs = performance.now() - start;
      const fields = Array.from({ length: active }, () => {
        const liquid = new Float32Array(count);
        const delta = new Float32Array(count);
        const flow = new Float32Array(count * 3);
        for (let i = 0; i < count; i++) liquid[i] = (i % 16) / 16;
        return { liquid, delta, flow };
      });
      const total = () => fields.reduce((sum, f) => sum + f.liquid.reduce((a, b) => a + b, 0), 0);
      const initial = total();
      const timings: number[] = [];
      for (let step = 0; step < 120; step++) {
        const before = performance.now();
        for (const field of fields) {
          field.delta.fill(0);
          for (let i = 0; i < count - 1; i++) {
            if ((i + 1) % size === 0) continue;
            const transfer = (field.liquid[i]! - field.liquid[i + 1]!) * 0.125;
            field.delta[i]! -= transfer;
            field.delta[i + 1]! += transfer;
            field.flow[i * 3] = transfer;
          }
          for (let i = 0; i < count; i++) field.liquid[i]! += field.delta[i]!;
        }
        if (step >= 20) timings.push(performance.now() - before);
      }
      timings.sort((a, b) => a - b);
      const final = total();
      results.push({
        size,
        chunkCount,
        activeChunks: active,
        cells: chunkCount * count,
        activeCells: active * count,
        solidBytes: chunks.reduce(
          (n, c) => n + c.material.byteLength + c.solid.byteLength + c.compact.byteLength,
          0
        ),
        liquidBytes: fields.reduce(
          (n, f) => n + f.liquid.byteLength + f.delta.byteLength + f.flow.byteLength,
          0
        ),
        initMs,
        p50Ms: timings[Math.floor(timings.length * 0.5)],
        p95Ms: timings[Math.floor(timings.length * 0.95)],
        initial,
        final,
        relativeDrift: Math.abs(final - initial) / initial
      });
    }
    return { userAgent: navigator.userAgent, results };
  });
  console.log(JSON.stringify(result, null, 2));
} finally {
  await browser.close();
}
