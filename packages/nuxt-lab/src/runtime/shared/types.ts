export type LabMode = 'page' | 'component' | 'brand'

export type LabControl
  = | { type: 'boolean', label: string, default: boolean }
    | { type: 'select', label: string, options: readonly string[], default: string }

export type LabControlsSchema = Record<string, LabControl>

export interface LabConfig {
  /** Display title for the lab experiment. Defaults to a titleized directory slug. */
  title?: string
  /** One-sentence design thesis explaining what the variants are testing. */
  thesis?: string
  /** Layout mode for the workbench: 'page' defaults to solo full-width, 'component' and 'brand' default to side-by-side. */
  mode?: LabMode
  /** Repo path of the existing page or component being explored (e.g. 'app/components/SkillCard.vue'). */
  target?: string
  /** Short note describing where the real or snapshotted data comes from. */
  dataSource?: string
  /** Optional extra notes shown in the lab header. */
  notes?: string
  /** Shared UI states rendered as toolbar pills (e.g. ['populated', 'empty', 'loading']). */
  states?: readonly string[]
  /** Shared interactive controls rendered in the toolbar and read via `useLabState()`. */
  controls?: LabControlsSchema
}

export interface LabVariantMeta {
  /** Short reply handle such as 'A', 'B', '1A', or 'today'. Derived from filename if omitted. */
  id?: string
  /** Human-readable variant title. Derived from filename if omitted. */
  title?: string
  /** One or two sentences describing the concept. */
  summary?: string
  /** One honest trade-off of this variant. */
  tradeoff?: string
  /** Mark this variant as the recommended pick. */
  pick?: boolean
  /** Author or model tag (e.g. 'claude', 'codex', 'antigravity'). */
  author?: string
  /** Optional piece or section grouping (used in multi-piece brand labs, e.g. '01 Logo'). */
  group?: string
  /** Explicit sort order override. Baseline always sorts first. */
  order?: number
}

export type LabWarning
  = | { _tag: 'EmptyExperiment', slug: string, message: string }
    | { _tag: 'MissingBaseline', slug: string, message: string }
    | { _tag: 'DuplicateVariantId', slug: string, variantId: string, files: string[], message: string }
    | { _tag: 'UnscopedStyle', slug: string, variantId: string, file: string, message: string }
    | { _tag: 'MissingVariantMeta', slug: string, variantId: string, file: string, message: string }
    | { _tag: 'MissingChangedMarker', slug: string, variantId: string, file: string, message: string }

export interface ScannedVariant {
  id: string
  slug: string
  title: string
  filePath: string
  relativePath: string
  isBaseline: boolean
  order: number
  piece?: number
  changedCount: number
  hasUnscopedStyle: boolean
  hasVariantMeta: boolean
  staticMeta?: LabVariantMeta
}

export interface ScannedExperiment {
  slug: string
  title: string
  dirPath: string
  configPath?: string
  detectedMode?: LabMode
  variants: ScannedVariant[]
  warnings: LabWarning[]
}
