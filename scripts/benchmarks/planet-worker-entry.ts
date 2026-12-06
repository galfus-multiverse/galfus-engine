import { runPhase9Benchmark } from './planet-phase9-entry';

type Request =
  | {
      readonly kind: 'echo';
      readonly id: number;
      readonly revision: number;
      readonly buffer: ArrayBuffer;
    }
  | {
      readonly kind: 'simulate';
      readonly id: number;
      readonly revision: number;
      readonly warmup: number;
      readonly samples: number;
    };
const scope = globalThis as unknown as {
  onmessage: (event: { data: Request }) => void;
  postMessage: (message: unknown, transfer?: ArrayBuffer[]) => void;
};
scope.onmessage = ({ data }) => {
  try {
    if (data.kind === 'echo') {
      scope.postMessage(
        { kind: 'echo', id: data.id, revision: data.revision, buffer: data.buffer },
        [data.buffer]
      );
    } else {
      const workload = runPhase9Benchmark(data.warmup, data.samples, true);
      scope.postMessage({ kind: 'simulate', id: data.id, revision: data.revision, workload });
    }
  } catch (error) {
    scope.postMessage({
      kind: 'error',
      id: data.id,
      revision: data.revision,
      message: error instanceof Error ? error.message : String(error)
    });
  }
};
