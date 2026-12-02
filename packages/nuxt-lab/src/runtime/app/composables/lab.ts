import type { Component } from 'vue'
import type { LabConfig, LabMode, LabVariantMeta, LabWarning } from '../../shared/types'
import { computed, defineAsyncComponent, ref } from 'vue'
import { useNuxtApp } from '#imports'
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
  summary?: string
  tradeoff?: string
  pick: boolean
  author?: string
  group?: string
  component: Component
  meta: ReturnType<typeof ref<LabVariantMeta | undefined>>
}

export interface LabExperimentItem {
  slug: string
  title: string
  mode: LabMode
  thesis?: string
  target?: string
  dataSource?: string
  notes?: string
  warnings: LabWarning[]
  variants: LabVariantItem[]
}

export function useLabRegistry() {
  const experiments: LabExperimentItem[] = rawExperiments.map((exp) => {
    const config = exp.config ?? {}
    const mode: LabMode = config.mode ?? 'component'

    const variants: LabVariantItem[] = exp.variants.map((entry) => {
      const meta = ref<LabVariantMeta | undefined>(undefined)
      const component = defineAsyncComponent(async () => {
        const mod = await entry.loader()
        const resolved = mod.labVariant ?? mod.default?.lab
        if (resolved)
          meta.value = resolved
        return mod.default
      })

      return {
        id: entry.id,
        slug: entry.slug,
        title: entry.title,
        relativePath: entry.relativePath,
        isBaseline: entry.isBaseline,
        order: entry.order,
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
      nuxtApp.$colorMode.preference = nuxtApp.$colorMode.value === 'dark' ? 'light' : 'dark'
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
