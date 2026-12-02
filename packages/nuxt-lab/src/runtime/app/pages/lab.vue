<script setup lang="ts">
import type { LabVariantItem } from '../composables/lab'
import { computed, nextTick, onBeforeUnmount, onMounted, ref } from 'vue'
import { definePageMeta, useHead, useRoute, useRouter, useSeoMeta } from '#imports'
import { useLabRegistry, useLabState } from '../composables/lab'

definePageMeta({ layout: 'nuxt-lab' })
useSeoMeta({ robots: 'noindex, nofollow' })

const route = useRoute()
const router = useRouter()
const { findExperiment, routePrefix } = useLabRegistry()

const slug = computed(() => String(route.params.slug ?? ''))
const experiment = computed(() => findExperiment(slug.value))

useHead(() => ({
  title: experiment.value ? `${experiment.value.title} · Lab` : 'Lab',
}))

type ViewportKey = 'full' | 'desktop' | 'tablet' | 'mobile'
type SpotlightMode = 'off' | 'active' | 'all'

const VIEWPORTS: Record<ViewportKey, { label: string, width?: number }> = {
  full: { label: 'Full' },
  desktop: { label: '1280', width: 1280 },
  tablet: { label: '768', width: 768 },
  mobile: { label: '390', width: 390 },
}

const queryVariantSlug = computed(() => (typeof route.query.v === 'string' ? route.query.v : undefined))

const isSoloView = computed(() => {
  if (!experiment.value)
    return false
  if (queryVariantSlug.value)
    return true
  return experiment.value.mode === 'page'
})

const viewport = ref<ViewportKey>('full')
const dockHidden = ref(false)
const peekingBaseline = ref(false)
const changesOpen = ref(false)
const showNotes = ref(false)
const spotlightMode = ref<SpotlightMode>(route.query.highlight === '1' ? 'all' : 'off')
const discoveredChanges = ref<Array<{ index: number, label: string, el: HTMLElement }>>([])
const activeChangeIndex = ref<number | null>(null)

const { state: activeState, controls } = useLabState()

const baselineVariant = computed<LabVariantItem | undefined>(() => {
  return experiment.value?.variants.find(v => v.isBaseline)
})

const activeVariant = computed<LabVariantItem | undefined>(() => {
  const exp = experiment.value
  if (!exp)
    return undefined
  if (queryVariantSlug.value)
    return exp.variants.find(v => v.slug === queryVariantSlug.value) ?? exp.variants[0]
  return exp.variants[0]
})

const renderedSoloVariant = computed<LabVariantItem | undefined>(() => {
  if (peekingBaseline.value && baselineVariant.value)
    return baselineVariant.value
  return activeVariant.value
})

const hasControls = computed(() => {
  const exp = experiment.value
  if (!exp)
    return false
  return exp.states.length > 0 || Object.keys(exp.controls).length > 0
})

const totalChangedMarkers = computed(() => {
  const exp = experiment.value
  if (!exp)
    return 0
  if (isSoloView.value && activeVariant.value)
    return activeVariant.value.changedCount
  return exp.variants.reduce((sum, v) => sum + v.changedCount, 0)
})

interface VariantGroup {
  key: string
  label?: string
  variants: LabVariantItem[]
}

const groupedVariants = computed<VariantGroup[]>(() => {
  const exp = experiment.value
  if (!exp)
    return []

  const hasGroups = exp.variants.some(v => v.meta.value?.group || v.piece !== null)
  if (!hasGroups)
    return [{ key: 'default', variants: exp.variants }]

  const groups = new Map<string, LabVariantItem[]>()
  for (const variant of exp.variants) {
    const key = variant.isBaseline
      ? 'Baseline'
      : (variant.meta.value?.group ?? (variant.piece !== null ? `Piece ${String(variant.piece).padStart(2, '0')}` : 'Variants'))
    const list = groups.get(key) ?? []
    list.push(variant)
    groups.set(key, list)
  }

  return [...groups.entries()].map(([label, variants]) => ({ key: label, label, variants }))
})

function variantLink(variantSlug?: string) {
  const query = { ...route.query }
  if (variantSlug)
    query.v = variantSlug
  else
    delete query.v
  return { path: `${routePrefix}/${slug.value}`, query }
}

function scanChangesInDom() {
  if (typeof document === 'undefined')
    return
  const nodes = Array.from(document.querySelectorAll<HTMLElement>('[data-lab-changed]'))
  discoveredChanges.value = nodes.map((el, index) => ({
    index,
    label: el.getAttribute('data-lab-changed')?.trim() || `Change ${index + 1}`,
    el,
  }))
}

function clearSpotlightTarget() {
  if (typeof document === 'undefined')
    return
  for (const el of document.querySelectorAll<HTMLElement>('[data-lab-spotlight-target]'))
    el.removeAttribute('data-lab-spotlight-target')
  activeChangeIndex.value = null
}

function toggleChangesPanel() {
  changesOpen.value = !changesOpen.value
  if (changesOpen.value) {
    void nextTick(() => scanChangesInDom())
  }
  else {
    clearSpotlightTarget()
    spotlightMode.value = 'off'
  }
}

function spotlightItem(item: { index: number, el: HTMLElement }, scroll: boolean) {
  clearSpotlightTarget()
  item.el.setAttribute('data-lab-spotlight-target', 'true')
  activeChangeIndex.value = item.index
  spotlightMode.value = 'active'
  if (scroll)
    item.el.scrollIntoView({ behavior: 'smooth', block: 'center' })
}

function leaveSpotlightItem() {
  if (spotlightMode.value === 'active') {
    clearSpotlightTarget()
    spotlightMode.value = 'off'
  }
}

function toggleSpotlightAll() {
  clearSpotlightTarget()
  spotlightMode.value = spotlightMode.value === 'all' ? 'off' : 'all'
}

function variantTitle(variant: LabVariantItem): string {
  return variant.meta.value?.title ?? variant.title
}

function variantId(variant: LabVariantItem): string {
  return variant.meta.value?.id ?? variant.id
}

function variantRecommended(variant: LabVariantItem): boolean {
  return Boolean(variant.meta.value?.pick ?? variant.pick)
}

function variantSummary(variant: LabVariantItem): string | undefined {
  return variant.meta.value?.summary ?? variant.summary
}

function variantTradeoff(variant: LabVariantItem): string | undefined {
  return variant.meta.value?.tradeoff ?? variant.tradeoff
}

const iframeWidth = computed(() => VIEWPORTS[viewport.value].width)
const soloUrl = computed(() => {
  if (!experiment.value || !renderedSoloVariant.value)
    return ''
  const params = new URLSearchParams()
  if (spotlightMode.value === 'all')
    params.set('highlight', '1')
  if (activeState.value && activeState.value !== 'default')
    params.set('state', activeState.value)
  for (const [key, value] of Object.entries(controls.value))
    params.set(`c.${key}`, typeof value === 'boolean' ? (value ? '1' : '0') : value)
  const qs = params.toString()
  return `${routePrefix}/${experiment.value.slug}/${renderedSoloVariant.value.slug}${qs ? `?${qs}` : ''}`
})

function isEditableTarget(target: EventTarget | null): boolean {
  if (!(target instanceof HTMLElement))
    return false
  const tag = target.tagName
  return tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT' || target.isContentEditable
}

function onKeyDown(event: KeyboardEvent) {
  if (event.metaKey || event.ctrlKey || event.altKey || isEditableTarget(event.target))
    return
  const exp = experiment.value
  if (!exp)
    return

  if (event.key === '0' && isSoloView.value && baselineVariant.value) {
    peekingBaseline.value = true
    return
  }

  if (isSoloView.value && (event.key === '[' || event.key === ']')) {
    const idx = exp.variants.findIndex(v => v.slug === activeVariant.value?.slug)
    if (exp.variants.length === 0)
      return
    const delta = event.key === ']' ? 1 : -1
    const next = exp.variants[(idx + delta + exp.variants.length) % exp.variants.length]
    if (next)
      router.replace(variantLink(next.slug))
    return
  }

  if (event.key === 'd' && totalChangedMarkers.value > 0) {
    toggleSpotlightAll()
  }
  else if (event.key === 'Escape' && changesOpen.value) {
    toggleChangesPanel()
  }
  else if (event.key === 'h' && isSoloView.value) {
    dockHidden.value = !dockHidden.value
  }
}

function onKeyUp(event: KeyboardEvent) {
  if (event.key === '0')
    peekingBaseline.value = false
}

onMounted(() => {
  window.addEventListener('keydown', onKeyDown)
  window.addEventListener('keyup', onKeyUp)
})

onBeforeUnmount(() => {
  clearSpotlightTarget()
  window.removeEventListener('keydown', onKeyDown)
  window.removeEventListener('keyup', onKeyUp)
})
</script>

<template>
  <div class="min-h-screen bg-default text-default" :data-lab-spotlight="spotlightMode">
    <div v-if="!experiment" class="mx-auto max-w-xl px-6 py-16">
      <UAlert
        color="warning"
        variant="subtle"
        title="Lab experiment not found"
        :description="`No lab folder matched '${slug}'.`"
      />
      <div class="mt-4">
        <UButton :to="routePrefix" color="neutral" variant="outline">
          Back to labs
        </UButton>
      </div>
    </div>

    <!-- Gallery flow: component and brand labs -->
    <div v-else-if="!isSoloView" class="mx-auto max-w-7xl px-6 pt-8 pb-20 sm:px-8">
      <div data-nuxt-lab-toolbar class="flex flex-wrap items-start justify-between gap-6 border-b border-default pb-6">
        <div class="max-w-2xl space-y-2">
          <NuxtLink
            :to="routePrefix"
            class="inline-flex items-center gap-1.5 text-sm text-muted transition hover:text-highlighted"
          >
            <span aria-hidden="true">←</span>
            <span>Labs</span>
          </NuxtLink>
          <h1 class="text-2xl font-semibold tracking-tight text-highlighted">
            {{ experiment.title }}
          </h1>
          <p v-if="experiment.thesis" class="text-sm leading-relaxed text-muted">
            {{ experiment.thesis }}
          </p>
        </div>

        <div class="flex items-center gap-2 pt-1">
          <UButton
            size="sm"
            color="neutral"
            :variant="showNotes ? 'soft' : 'ghost'"
            @click="showNotes = !showNotes"
          >
            Notes
          </UButton>
          <UButton
            v-if="totalChangedMarkers > 0"
            size="sm"
            :color="changesOpen || spotlightMode !== 'off' ? 'primary' : 'neutral'"
            :variant="changesOpen || spotlightMode !== 'off' ? 'soft' : 'outline'"
            title="Inspect changes (press d to spotlight all)"
            @click="toggleChangesPanel"
          >
            {{ totalChangedMarkers }} {{ totalChangedMarkers === 1 ? 'change' : 'changes' }}
          </UButton>
          <UColorModeButton size="sm" />
        </div>
      </div>

      <!-- Quiet Change List: hover any item to spotlight it, or click to jump -->
      <div
        v-if="changesOpen"
        class="mt-4 flex flex-wrap items-center justify-between gap-3 rounded-xl border border-default bg-elevated/40 px-4 py-3 text-sm"
      >
        <div class="flex flex-wrap items-center gap-1.5">
          <button
            v-for="item in discoveredChanges"
            :key="item.index"
            type="button"
            class="inline-flex items-center gap-1.5 rounded-md border px-2.5 py-1 text-xs transition"
            :class="activeChangeIndex === item.index ? 'border-primary bg-primary/10 text-highlighted' : 'border-default bg-default text-muted hover:text-highlighted'"
            @mouseenter="spotlightItem(item, false)"
            @mouseleave="leaveSpotlightItem"
            @click="spotlightItem(item, true)"
          >
            <span class="font-mono text-muted">{{ item.index + 1 }}</span>
            <span>{{ item.label }}</span>
          </button>
        </div>

        <UButton
          size="xs"
          :color="spotlightMode === 'all' ? 'primary' : 'neutral'"
          :variant="spotlightMode === 'all' ? 'soft' : 'ghost'"
          @click="toggleSpotlightAll"
        >
          {{ spotlightMode === 'all' ? 'Spotlight on' : 'Spotlight all' }}
        </UButton>
      </div>

      <div
        v-if="hasControls || experiment.warnings.length > 0"
        class="mt-6 flex flex-wrap items-center justify-between gap-4"
      >
        <div v-if="hasControls" class="flex flex-wrap items-center gap-3 text-sm">
          <div v-if="experiment.states.length > 0" class="flex flex-wrap items-center gap-1 rounded-lg border border-default p-1">
            <UButton
              v-for="item in experiment.states"
              :key="item"
              size="xs"
              color="neutral"
              :variant="activeState === item ? 'soft' : 'ghost'"
              @click="activeState = item"
            >
              {{ item }}
            </UButton>
          </div>

          <div
            v-for="(def, key) in experiment.controls"
            :key="key"
            class="flex items-center gap-1"
          >
            <UButton
              v-if="def.type === 'boolean'"
              size="xs"
              color="neutral"
              :variant="controls[key] ? 'soft' : 'outline'"
              @click="controls = { ...controls, [key]: !controls[key] }"
            >
              {{ def.label }}: {{ controls[key] ? 'On' : 'Off' }}
            </UButton>
            <div v-else class="flex items-center gap-1 rounded-lg border border-default p-1">
              <UButton
                v-for="opt in def.options"
                :key="opt"
                size="xs"
                color="neutral"
                :variant="controls[key] === opt ? 'soft' : 'ghost'"
                @click="controls = { ...controls, [key]: opt }"
              >
                {{ opt }}
              </UButton>
            </div>
          </div>
        </div>

        <div v-if="experiment.warnings.length > 0" class="flex flex-wrap items-center gap-1.5">
          <UBadge
            v-for="(warning, idx) in experiment.warnings"
            :key="idx"
            color="warning"
            variant="subtle"
            size="sm"
            :title="warning.message"
          >
            {{ warning._tag }}
          </UBadge>
        </div>
      </div>

      <div class="lab-sections mt-10">
        <section v-for="group in groupedVariants" :key="group.key" class="space-y-4">
          <h2 v-if="group.label" class="text-sm font-semibold text-highlighted">
            {{ group.label }}
          </h2>

          <div class="lab-grid">
            <article
              v-for="variant in group.variants"
              :key="variant.slug"
              class="flex flex-col gap-3"
            >
              <div class="flex items-center justify-between gap-2">
                <div class="flex items-center gap-2 text-sm">
                  <span class="font-mono text-xs text-muted">
                    {{ variantId(variant) }}
                  </span>
                  <span class="font-medium text-highlighted">
                    {{ variantTitle(variant) }}
                  </span>
                  <UBadge v-if="variantRecommended(variant)" color="neutral" variant="subtle" size="xs">
                    Recommended
                  </UBadge>
                </div>

                <NuxtLink
                  :to="variantLink(variant.slug)"
                  class="inline-flex size-7 items-center justify-center rounded-md text-xs text-muted transition hover:bg-elevated hover:text-highlighted"
                  :aria-label="`Open ${variantTitle(variant)} full screen`"
                  title="Inspect full screen"
                >
                  ↗
                </NuxtLink>
              </div>

              <div data-lab-stage class="flex-1 rounded-xl border border-default bg-default p-5">
                <NuxtErrorBoundary>
                  <component :is="variant.component" />
                  <template #error="{ error, clearError }">
                    <UAlert
                      color="error"
                      variant="subtle"
                      :title="`Variant ${variantId(variant)} crashed`"
                      :description="error?.message || String(error)"
                    >
                      <template #actions>
                        <UButton size="xs" color="error" variant="outline" @click="clearError">
                          Retry
                        </UButton>
                      </template>
                    </UAlert>
                  </template>
                </NuxtErrorBoundary>
              </div>

              <dl
                v-if="showNotes && (variantSummary(variant) || variantTradeoff(variant))"
                class="grid grid-cols-[auto_1fr] gap-x-3 gap-y-1 rounded-lg bg-elevated/40 px-3 py-2 text-xs text-muted"
              >
                <template v-if="variantSummary(variant)">
                  <dt class="font-medium text-highlighted">
                    Idea
                  </dt>
                  <dd>{{ variantSummary(variant) }}</dd>
                </template>
                <template v-if="variantTradeoff(variant)">
                  <dt class="font-medium text-highlighted">
                    Trade-off
                  </dt>
                  <dd>{{ variantTradeoff(variant) }}</dd>
                </template>
              </dl>
            </article>
          </div>
        </section>
      </div>
    </div>

    <!-- Full-page / solo inspect flow: zero top bar, floating bottom dock -->
    <div v-else-if="renderedSoloVariant" class="relative min-h-screen">
      <div v-if="iframeWidth" class="flex min-h-screen justify-center bg-elevated/40 p-6 pb-24">
        <iframe
          :key="`${soloUrl}-${iframeWidth}`"
          :src="soloUrl"
          :style="{ width: `${iframeWidth}px` }"
          class="min-h-[85vh] rounded-xl border border-default bg-default shadow-sm"
          :title="`${experiment.title} - ${variantTitle(renderedSoloVariant)}`"
        />
      </div>

      <div v-else data-lab-stage class="pb-24">
        <NuxtErrorBoundary :key="renderedSoloVariant.slug">
          <component :is="renderedSoloVariant.component" />
          <template #error="{ error, clearError }">
            <div class="mx-auto max-w-xl p-6">
              <UAlert
                color="error"
                variant="subtle"
                :title="`Variant ${variantId(renderedSoloVariant)} crashed`"
                :description="error?.message || String(error)"
              >
                <template #actions>
                  <UButton size="xs" color="error" variant="outline" @click="clearError">
                    Retry
                  </UButton>
                </template>
              </UAlert>
            </div>
          </template>
        </NuxtErrorBoundary>
      </div>

      <div
        v-if="dockHidden"
        class="fixed right-4 bottom-4 z-50 flex items-center gap-1.5 rounded-full border border-default bg-default/95 px-3 py-1.5 shadow-lg backdrop-blur"
      >
        <span class="font-mono text-xs font-semibold text-highlighted">
          {{ variantId(renderedSoloVariant) }}
        </span>
        <UButton size="xs" color="neutral" variant="ghost" @click="dockHidden = false">
          Show dock
        </UButton>
      </div>

      <div
        v-else
        data-nuxt-lab-toolbar
        class="fixed inset-x-0 bottom-5 z-50 flex justify-center px-4"
      >
        <div class="flex flex-wrap items-center gap-2 rounded-full border border-default bg-default/95 px-3 py-1.5 shadow-xl backdrop-blur">
          <NuxtLink
            :to="experiment.mode === 'page' ? routePrefix : variantLink(undefined)"
            class="inline-flex h-7 items-center gap-1 rounded-full px-2 text-xs text-muted transition hover:bg-elevated hover:text-highlighted"
          >
            <span>←</span>
            <span>{{ experiment.mode === 'page' ? 'Labs' : 'All' }}</span>
          </NuxtLink>

          <div class="flex items-center gap-0.5 rounded-full bg-elevated/70 p-0.5">
            <NuxtLink
              v-for="variant in experiment.variants"
              :key="variant.slug"
              :to="variantLink(variant.slug)"
              class="inline-flex h-7 items-center rounded-full px-2.5 text-xs font-medium transition"
              :class="activeVariant?.slug === variant.slug ? 'bg-primary text-inverted' : 'text-muted hover:text-highlighted'"
            >
              {{ variantId(variant) }}
            </NuxtLink>
          </div>

          <UButton
            v-if="baselineVariant && !activeVariant?.isBaseline"
            size="xs"
            color="neutral"
            :variant="peekingBaseline ? 'soft' : 'ghost'"
            class="rounded-full"
            title="Hold (or hold 0) to peek Today"
            @mousedown="peekingBaseline = true"
            @mouseup="peekingBaseline = false"
            @mouseleave="peekingBaseline = false"
            @touchstart.prevent="peekingBaseline = true"
            @touchend="peekingBaseline = false"
          >
            Peek Today
          </UButton>

          <div class="flex items-center gap-0.5">
            <UButton
              v-for="(vp, key) in VIEWPORTS"
              :key="key"
              size="xs"
              color="neutral"
              :variant="viewport === key ? 'soft' : 'ghost'"
              class="rounded-full"
              @click="viewport = key as ViewportKey"
            >
              {{ vp.label }}
            </UButton>
          </div>

          <UButton
            v-if="totalChangedMarkers > 0"
            size="xs"
            :color="spotlightMode === 'all' ? 'primary' : 'neutral'"
            :variant="spotlightMode === 'all' ? 'soft' : 'ghost'"
            class="rounded-full"
            title="Spotlight changed areas (d)"
            @click="toggleSpotlightAll"
          >
            Spotlight
          </UButton>

          <UColorModeButton size="xs" />

          <UButton
            size="xs"
            color="neutral"
            variant="ghost"
            class="rounded-full"
            title="Hide dock (h)"
            @click="dockHidden = true"
          >
            Hide
          </UButton>
        </div>
      </div>
    </div>
  </div>
</template>

<style scoped>
.lab-sections {
  display: flex;
  flex-direction: column;
  gap: 3rem;
}

.lab-grid {
  display: grid;
  grid-template-columns: repeat(auto-fit, minmax(min(100%, 360px), 1fr));
  gap: 2rem;
}
</style>
