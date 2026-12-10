import type { EffectiveMaterial, MaterialDefinition } from './types';
import { finite, integer } from './validation';

/** An immutable material registry. ID 0 is reserved for empty cells. */
export class MaterialRegistry {
  private readonly materials = new Map<number, MaterialDefinition>();
  /** Whether any registered solid can erode, settle, or move granularly. */
  readonly hasSedimentDynamics: boolean;
  readonly hasErosion: boolean;
  readonly hasSettling: boolean;
  readonly hasGranular: boolean;

  constructor(definitions: readonly MaterialDefinition[]) {
    for (const def of definitions) {
      integer(def.id, 'material id', 1, 65535);
      if (!def.name.trim() || this.materials.has(def.id)) {
        throw new Error(`Invalid or duplicate material ${def.id}`);
      }
      finite(def.density, 'density', 0);
      finite(def.hardness, 'hardness', 0);
      finite(def.porosity, 'porosity', 0, 1);
      finite(def.permeability, 'permeability', 0);
      if (def.erosion) {
        finite(def.erosion.threshold, 'erosion threshold', 0);
        finite(def.erosion.rate, 'erosion rate', 0);
        finite(def.erosion.settlingRate, 'settling rate', 0);
      }
      if (def.granular) finite(def.granular.rate, 'granular rate', 0);
      if ((def.erosion || def.granular) && def.density <= 0)
        throw new RangeError('Simulated solid density must be positive');
      finite(def.compaction.density, 'density multiplier', 1);
      finite(def.compaction.hardness, 'hardness multiplier', 0);
      finite(def.compaction.porosity, 'porosity multiplier', 0, 1);
      finite(def.compaction.permeability, 'permeability multiplier', 0, 1);
      for (const [base, multiplier] of [
        [def.density, def.compaction.density],
        [def.hardness, def.compaction.hardness],
        [def.porosity, def.compaction.porosity],
        [def.permeability, def.compaction.permeability]
      ]) {
        if (!Number.isFinite(base! * multiplier!))
          throw new RangeError('Compacted property exceeds finite range');
      }
      this.materials.set(
        def.id,
        Object.freeze({
          ...def,
          compaction: Object.freeze({ ...def.compaction }),
          erosion: def.erosion ? Object.freeze({ ...def.erosion }) : undefined,
          granular: def.granular ? Object.freeze({ ...def.granular }) : undefined
        })
      );
    }
    const values = [...this.materials.values()];
    this.hasErosion = values.some((material) => !!material.erosion?.rate);
    this.hasSettling = values.some((material) => !!material.erosion?.settlingRate);
    this.hasGranular = values.some((material) => !!material.granular?.rate);
    this.hasSedimentDynamics = this.hasErosion || this.hasSettling || this.hasGranular;
  }

  definitions(): readonly MaterialDefinition[] {
    return [...this.materials.values()];
  }

  get(id: number): MaterialDefinition {
    const material = this.materials.get(id);
    if (!material) throw new Error(`Unknown material ${id}`);
    return material;
  }

  effective(id: number, compaction: number): EffectiveMaterial {
    integer(compaction, 'compaction', 0, 255);
    const material = this.get(id);
    const t = compaction / 255;
    const scale = (base: number, multiplier: number) => base * (1 + (multiplier - 1) * t);
    return {
      density: scale(material.density, material.compaction.density),
      hardness: scale(material.hardness, material.compaction.hardness),
      porosity: scale(material.porosity, material.compaction.porosity),
      permeability: scale(material.permeability, material.compaction.permeability)
    };
  }
}
