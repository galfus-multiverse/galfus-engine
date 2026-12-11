import { createReplicaSnapshot, type ReplicaChunk } from './chunk-replica';
import type { PlanetWorldInfo } from './chunk-stream';
import { buildLiquidMesh, type LiquidMesh } from './liquid-mesh';
import { buildPlanetMesh, type PlanetMesh } from './mesh';
import type { PlanetMeshResult, PlanetMeshWorkerOptions } from './planet-mesh-worker';

const white = [1, 1, 1, 1] as const;

export interface MeshJobResult {
  readonly result: PlanetMeshResult;
  readonly solid: ReadonlySet<string>;
  readonly liquid: ReadonlySet<string>;
  readonly elapsedMs: number;
}

export interface MeshJobRequest {
  readonly revision: number;
  readonly chunks: ReadonlyMap<string, ReplicaChunk>;
  readonly jobs: readonly Pick<PlanetMeshResult, 'coord' | 'surface'>[];
}

type MeshJobResponse = { results: MeshJobResult[] } | { error: string };

export function requestMeshJobs(port: MessagePort, request: MeshJobRequest) {
  return new Promise<MeshJobResult[]>((resolve, reject) => {
    const detach = () => {
      port.onmessage = null;
      port.onmessageerror = null;
    };
    port.onmessage = ({ data }: MessageEvent<MeshJobResponse>) => {
      detach();
      if ('results' in data) resolve(data.results);
      else reject(new Error(data.error));
    };
    port.onmessageerror = () => {
      detach();
      reject(new Error('Invalid response from Planet mesh worker'));
    };
    port.postMessage(request);
  });
}

export function serveMeshJobs(
  world: PlanetWorldInfo,
  options: PlanetMeshWorkerOptions,
  port: MessagePort
): void {
  port.onmessage = ({ data }: MessageEvent<MeshJobRequest>) => {
    try {
      const snapshot = createReplicaSnapshot(world, data.revision, data.chunks);
      const results = data.jobs.map((job) => buildMeshJob(options, job, snapshot));
      const buffers = results.flatMap(({ result }) =>
        meshArrays(result.mesh).map((array) => array.buffer as ArrayBuffer)
      );
      port.postMessage({ results } satisfies MeshJobResponse, buffers);
    } catch (error) {
      port.postMessage({
        error: error instanceof Error ? error.message : String(error)
      } satisfies MeshJobResponse);
    }
  };
}

function flatTerrain(mesh: PlanetMesh): PlanetMesh {
  const { positions, normals, colors } = mesh;
  for (let i = 0; i < mesh.indices.length; i += 3) {
    const ids = [...mesh.indices.subarray(i, i + 3)];
    const [a, b, c] = ids.map((id) => id * 3);
    const ux = positions[b!]! - positions[a!]!,
      uy = positions[b! + 1]! - positions[a! + 1]!,
      uz = positions[b! + 2]! - positions[a! + 2]!;
    const vx = positions[c!]! - positions[a!]!,
      vy = positions[c! + 1]! - positions[a! + 1]!,
      vz = positions[c! + 2]! - positions[a! + 2]!;
    const x = uy * vz - uz * vy,
      y = uz * vx - ux * vz,
      z = ux * vy - uy * vx;
    const length = Math.hypot(x, y, z) || 1;
    const samples = ids.map((id) => colors.slice(id * 4, id * 4 + 4));
    const color = samples[1]!.every((n, j) => n === samples[2]![j]) ? samples[1]! : samples[0]!;
    for (const id of ids) {
      normals.set([x / length, y / length, z / length], id * 3);
      colors.set(color, id * 4);
    }
  }
  return mesh;
}

export function buildMeshJob(
  options: PlanetMeshWorkerOptions,
  job: Pick<PlanetMeshResult, 'coord' | 'surface'>,
  snapshot: ReturnType<typeof createReplicaSnapshot>
): MeshJobResult {
  const start = performance.now();
  const { coord, surface } = job;
  const solid = new Set<string>(),
    liquid = new Set<string>();
  const source = snapshot.world((key) => solid.add(key));
  let mesh: PlanetMesh | LiquidMesh | null = null;
  if (surface === 'solid') {
    const style = options.solid!;
    mesh = buildPlanetMesh(source, coord, (id) => style.colors?.[id] ?? white, style.mesh);
    if (style.flatShading) flatTerrain(mesh);
  } else {
    const style = options[surface]!;
    const water = snapshot.liquid(source, surface === 'primary' ? 0 : 1, (key) => liquid.add(key));
    mesh = buildLiquidMesh(water, coord, style);
  }
  return {
    result: { coord, surface, mesh: mesh?.indices.length ? mesh : null },
    solid,
    liquid,
    elapsedMs: performance.now() - start
  };
}

export function meshArrays(mesh: PlanetMesh | LiquidMesh | null): (Float32Array | Uint32Array)[] {
  return mesh
    ? [
        mesh.positions,
        mesh.normals,
        mesh.colors,
        mesh.indices,
        ...('uvs' in mesh ? [mesh.uvs, mesh.uv1] : [])
      ]
    : [];
}
