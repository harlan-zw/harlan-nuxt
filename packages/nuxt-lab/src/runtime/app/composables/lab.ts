import type { Component, Ref } from 'vue'
import type { LabConfig, LabControlsSchema, LabMode, LabVariantMeta, LabWarning } from '../../shared/types'
import { computed, defineAsyncComponent, ref, watch } from 'vue'
import { useNuxtApp, useRoute, useState } from '#imports'
import { labDir, experiments as rawExperiments, routePrefix } from '#nuxt-lab/registry'

export function defineLab(config: LabConfig): LabConfig {
  return config
}

export function defineLabVariant(meta: LabVariantMeta): LabVariantMeta {
  return meta
}

export interface LabVariantItem {
  id: string
  slug: string
  title: string
  relativePath: string
  isBaseline: boolean
  order: number
  piece: number | null
  changedCount: number
  summary?: string
  tradeoff?: string
  pick: boolean
  author?: string
  group?: string
  component: Component
  meta: Ref<LabVariantMeta | undefined>
}

export interface LabExperimentItem {
  slug: string
  title: string
  mode: LabMode
  thesis?: string
  target?: string
  dataSource?: string
  notes?: string
  states: readonly string[]
  controls: LabControlsSchema
  warnings: LabWarning[]
  variants: LabVariantItem[]
}

export function useLabRegistry() {
  const experiments: LabExperimentItem[] = rawExperiments.map((exp) => {
    const config = exp.config ?? {}
    const mode: LabMode = config.mode ?? 'component'

    const variants: LabVariantItem[] = exp.variants.map((entry) => {
      const meta = ref<LabVariantMeta | undefined>(entry.staticMeta ?? undefined)
      let loadPromise: Promise<Component> | undefined

      const load = (): Promise<Component> => {
        if (!loadPromise) {
          loadPromise = entry.loader().then((mod) => {
            const resolved = mod.labVariant ?? mod.default?.lab
            if (resolved)
              meta.value = resolved
            return mod.default
          })
        }
        return loadPromise
      }

      const component = defineAsyncComponent(load)

      return {
        id: entry.id,
        slug: entry.slug,
        title: entry.title,
        relativePath: entry.relativePath,
        isBaseline: entry.isBaseline,
        order: entry.order,
        piece: entry.piece,
        changedCount: entry.changedCount,
        pick: false,
        component,
        meta,
      }
    })

    return {
      slug: exp.slug,
      title: config.title ?? exp.title,
      mode,
      thesis: config.thesis,
      target: config.target,
      dataSource: config.dataSource,
      notes: config.notes,
      states: config.states ?? [],
      controls: config.controls ?? {},
      warnings: exp.warnings,
      variants,
    }
  })

  return {
    routePrefix,
    labDir,
    experiments,
    findExperiment(slug: string): LabExperimentItem | undefined {
      return experiments.find(item => item.slug === slug)
    },
  }
}

export type LabControlValues = Record<string, boolean | string>

/**
 * Shared reactive UI state and controls for the active lab experiment.
 * Works identically inside Compare mode, Solo mode, and the responsive iframe.
 */
export function useLabState<TControls extends LabControlValues = LabControlValues>() {
  const route = useRoute()
  const { findExperiment } = useLabRegistry()
  const slug = computed(() => String(route.params.slug ?? ''))
  const experiment = computed(() => findExperiment(slug.value))

  const state = useState<string>(() => {
    const fromQuery = typeof route.query.state === 'string'
      ? route.query.state
      : undefined
    return fromQuery ?? experiment.value?.states[0] ?? 'default'
  })

  const controls = useState<LabControlValues>(() => {
    const initial: LabControlValues = {}
    const schema = experiment.value?.controls ?? {}
    for (const [key, def] of Object.entries(schema)) {
      const raw = route.query[`c.${key}`]
      if (def.type === 'boolean') {
        initial[key] = typeof raw === 'string'
          ? raw === '1' || raw === 'true'
          : def.default
      }
      else {
        initial[key] = typeof raw === 'string' && def.options.includes(raw)
          ? raw
          : def.default
      }
    }
    return initial
  })

  watch(experiment, (exp) => {
    if (!exp)
      return
    const fromQuery = typeof route.query.state === 'string'
      ? route.query.state
      : undefined
    if (fromQuery && exp.states.includes(fromQuery)) {
      state.value = fromQuery
    }
    else if (exp.states.length > 0 && !exp.states.includes(state.value)) {
      state.value = exp.states[0]!
    }
    const next: LabControlValues = {}
    for (const [key, def] of Object.entries(exp.controls)) {
      const raw = route.query[`c.${key}`]
      if (def.type === 'boolean') {
        next[key] = typeof raw === 'string'
          ? raw === '1' || raw === 'true'
          : (typeof controls.value[key] === 'boolean'
              ? controls.value[key]
              : def.default)
      }
      else {
        next[key] = typeof raw === 'string' && def.options.includes(raw)
          ? raw
          : (typeof controls.value[key] === 'string' && def.options.includes(controls.value[key])
              ? controls.value[key]
              : def.default)
      }
    }
    controls.value = next
  }, { immediate: true })

  return {
    state,
    controls: controls as Ref<TControls>,
  }
}

interface ColorModeLike {
  value: string
  preference: string
}

export function useLabColorMode() {
  const nuxtApp = useNuxtApp() as { $colorMode?: ColorModeLike }
  const fallbackDark = ref(false)

  const isDark = computed(() => {
    if (nuxtApp.$colorMode)
      return nuxtApp.$colorMode.value === 'dark'
    return fallbackDark.value
  })

  function toggle() {
    if (nuxtApp.$colorMode) {
      nuxtApp.$colorMode.preference = nuxtApp.$colorMode.value === 'dark'
        ? 'light'
        : 'dark'
      return
    }
    fallbackDark.value = !fallbackDark.value
    if (typeof document !== 'undefined')
      document.documentElement.classList.toggle('dark', fallbackDark.value)
  }

  return {
    isDark,
    toggle,
  }
}
