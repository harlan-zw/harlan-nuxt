<script setup lang="ts">
import type { LabVariantItem } from '../composables/lab'
import { computed, onBeforeUnmount, onMounted, ref, watch } from 'vue'
import { definePageMeta, useHead, useRoute, useRouter, useSeoMeta } from '#imports'
import { formatLabFeedback, useLabFeedback, useLabRegistry, useLabState } from '../composables/lab'

definePageMeta({ layout: 'nuxt-lab' })
useSeoMeta({ robots: 'noindex, nofollow' })

const route = useRoute()
const router = useRouter()
const { findExperiment, labDir, routePrefix } = useLabRegistry()

const slug = computed(() => String(route.params.slug ?? ''))
const experiment = computed(() => findExperiment(slug.value))

useHead(() => ({
  title: experiment.value ? `${experiment.value.title} · Lab` : 'Lab',
}))

type ViewportKey = 'full' | 'desktop' | 'tablet' | 'mobile'

const VIEWPORTS: Record<ViewportKey, { label: string, width?: number }> = {
  full: { label: 'Full' },
  desktop: { label: '1280', width: 1280 },
  tablet: { label: '768', width: 768 },
  mobile: { label: '390', width: 390 },
}

// Single mental model: 'all' shows the comparison grid; a variant slug inspects that variant solo.
const selectedSlug = ref<string>(
  typeof route.query.v === 'string'
    ? route.query.v
    : (experiment.value?.mode === 'page' ? (experiment.value.variants[0]?.slug ?? 'all') : 'all'),
)

const viewport = ref<ViewportKey>('full')
const chromeHidden = ref(false)
const highlightChanges = ref(route.query.highlight === '1')
const peekingBaseline = ref(false)
const copiedFeedback = ref(false)
const openNoteId = ref<string | undefined>(undefined)
const changeCursor = ref(0)

const { state: activeState, controls } = useLabState()
const feedback = useLabFeedback(slug)

watch(experiment, (exp) => {
  if (!exp)
    return
  if (selectedSlug.value !== 'all' && !exp.variants.some(v => v.slug === selectedSlug.value))
    selectedSlug.value = exp.mode === 'page' ? (exp.variants[0]?.slug ?? 'all') : 'all'
})

const isAllView = computed(() => selectedSlug.value === 'all')

const baselineVariant = computed<LabVariantItem | undefined>(() => {
  return experiment.value?.variants.find(v => v.isBaseline)
})

const activeVariant = computed<LabVariantItem | undefined>(() => {
  if (isAllView.value || !experiment.value)
    return undefined
  return experiment.value.variants.find(v => v.slug === selectedSlug.value) ?? experiment.value.variants[0]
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
  if (!isAllView.value && activeVariant.value)
    return activeVariant.value.changedCount
  return exp.variants.reduce((sum, v) => sum + v.changedCount, 0)
})

interface VariantGroup {
  label?: string
  variants: LabVariantItem[]
}

const groupedVariants = computed<VariantGroup[]>(() => {
  const exp = experiment.value
  if (!exp)
    return []

  const hasGroups = exp.variants.some(v => v.meta.value?.group || v.piece !== null)
  if (!hasGroups)
    return [{ variants: exp.variants }]

  const groups = new Map<string, LabVariantItem[]>()
  for (const variant of exp.variants) {
    const key = variant.isBaseline
      ? 'Baseline'
      : (variant.meta.value?.group ?? (variant.piece !== null ? `Piece ${String(variant.piece).padStart(2, '0')}` : 'Variants'))
    const list = groups.get(key) ?? []
    list.push(variant)
    groups.set(key, list)
  }

  return [...groups.entries()].map(([label, variants]) => ({ label, variants }))
})

function selectView(nextSlug: string) {
  selectedSlug.value = nextSlug
  const query = { ...route.query }
  if (nextSlug === 'all')
    delete query.v
  else
    query.v = nextSlug
  router.replace({ query })
}

function toggleHighlight() {
  highlightChanges.value = !highlightChanges.value
  changeCursor.value = 0
  if (highlightChanges.value)
    setTimeout(jumpToNextChange, 50)
}

function jumpToNextChange() {
  if (typeof document === 'undefined')
    return
  const nodes = Array.from(document.querySelectorAll<HTMLElement>('[data-lab-changed]'))
  if (nodes.length === 0)
    return
  const target = nodes[changeCursor.value % nodes.length]!
  changeCursor.value = (changeCursor.value + 1) % nodes.length
  target.scrollIntoView({ behavior: 'smooth', block: 'center' })
}

function variantTitle(variant: LabVariantItem): string {
  return variant.meta.value?.title ?? variant.title
}

function variantId(variant: LabVariantItem): string {
  return variant.meta.value?.id ?? variant.id
}

function variantPick(variant: LabVariantItem): boolean {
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
  if (highlightChanges.value)
    params.set('highlight', '1')
  if (activeState.value && activeState.value !== 'default')
    params.set('state', activeState.value)
  for (const [key, value] of Object.entries(controls.value))
    params.set(`c.${key}`, typeof value === 'boolean' ? (value ? '1' : '0') : value)
  const qs = params.toString()
  return `${routePrefix}/${experiment.value.slug}/${renderedSoloVariant.value.slug}${qs ? `?${qs}` : ''}`
})

async function copyFeedbackPrompt() {
  const exp = experiment.value
  if (!exp || typeof navigator === 'undefined' || !navigator.clipboard)
    return
  const text = formatLabFeedback(
    { winnerId: feedback.winnerId.value, notes: feedback.notes.value },
    {
      slug: exp.slug,
      dir: labDir,
      state: activeState.value,
      viewport: viewport.value,
      controls: controls.value,
      variants: exp.variants.map(v => ({
        id: variantId(v),
        title: variantTitle(v),
        relativePath: v.relativePath,
      })),
    },
  )
  await navigator.clipboard.writeText(text)
  copiedFeedback.value = true
  setTimeout(() => {
    copiedFeedback.value = false
  }, 1800)
}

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

  if (event.key === '0' && !isAllView.value && baselineVariant.value) {
    peekingBaseline.value = true
    return
  }

  if (event.key >= '1' && event.key <= '9') {
    const idx = Number.parseInt(event.key, 10) - 1
    const target = exp.variants[idx]
    if (target)
      selectView(target.slug)
    return
  }

  if (event.key === '[' || event.key === ']') {
    const idx = exp.variants.findIndex(v => v.slug === activeVariant.value?.slug)
    if (exp.variants.length === 0)
      return
    const delta = event.key === ']' ? 1 : -1
    const next = idx < 0
      ? exp.variants[0]
      : exp.variants[(idx + delta + exp.variants.length) % exp.variants.length]
    if (next)
      selectView(next.slug)
    return
  }

  if (event.key === 'c') {
    selectView(isAllView.value ? (exp.variants[0]?.slug ?? 'all') : 'all')
  }
  else if (event.key === 'd' && totalChangedMarkers.value > 0) {
    toggleHighlight()
  }
  else if (event.key === 'n' && highlightChanges.value) {
    jumpToNextChange()
  }
  else if (event.key === 'h' && !isAllView.value) {
    chromeHidden.value = !chromeHidden.value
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
  window.removeEventListener('keydown', onKeyDown)
  window.removeEventListener('keyup', onKeyUp)
})
</script>

<template>
  <div class="min-h-screen bg-default text-default" :data-lab-highlight="highlightChanges ? 'true' : 'false'">
    <div v-if="!experiment" class="mx-auto max-w-xl px-4 py-12">
      <UAlert
        color="warning"
        variant="subtle"
        title="Lab experiment not found"
        :description="`No lab folder matched '${slug}'.`"
      />
      <div class="mt-4">
        <UButton :to="routePrefix" color="neutral" variant="outline" size="sm">
          Back to labs
        </UButton>
      </div>
    </div>

    <template v-else>
      <div
        v-if="chromeHidden"
        class="fixed right-4 bottom-4 z-50 flex items-center gap-1 rounded-full border border-default bg-default/95 px-2.5 py-1.5 shadow-md backdrop-blur"
      >
        <span v-if="activeVariant" class="px-1.5 font-mono text-xs font-semibold text-primary">
          {{ variantId(activeVariant) }}
        </span>
        <UButton color="neutral" variant="ghost" size="xs" @click="chromeHidden = false">
          Show bar
        </UButton>
      </div>

      <div v-else data-nuxt-lab-toolbar class="sticky top-0 z-40 border-b border-default bg-default/95 backdrop-blur">
        <div class="mx-auto flex max-w-screen-2xl flex-wrap items-center justify-between gap-3 px-4 py-2">
          <div class="flex items-center gap-2">
            <UButton
              :to="routePrefix"
              color="neutral"
              variant="ghost"
              size="xs"
              icon="i-lucide-arrow-left"
              aria-label="Back to labs"
            />
            <span class="text-sm font-semibold text-highlighted">
              {{ experiment.title }}
            </span>
          </div>

          <div class="flex flex-wrap items-center gap-1">
            <UButton
              size="xs"
              :color="isAllView ? 'primary' : 'neutral'"
              :variant="isAllView ? 'solid' : 'ghost'"
              title="Show all variants (c)"
              @click="selectView('all')"
            >
              All
            </UButton>
            <UButton
              v-for="(variant, idx) in experiment.variants"
              :key="variant.slug"
              size="xs"
              :title="`${variantTitle(variant)} (key ${idx + 1})`"
              :color="!isAllView && activeVariant?.slug === variant.slug ? 'primary' : 'neutral'"
              :variant="!isAllView && activeVariant?.slug === variant.slug ? 'solid' : 'ghost'"
              @click="selectView(variant.slug)"
            >
              <span>{{ variantId(variant) }}</span>
              <span v-if="feedback.winnerId.value === variantId(variant)" class="ml-0.5 text-xs">
                ✓
              </span>
            </UButton>
          </div>

          <div class="flex items-center gap-1.5">
            <UButton
              v-if="!isAllView && baselineVariant && !activeVariant?.isBaseline"
              size="xs"
              :color="peekingBaseline ? 'primary' : 'neutral'"
              :variant="peekingBaseline ? 'solid' : 'outline'"
              title="Hold (or hold 0) to peek Today"
              @mousedown="peekingBaseline = true"
              @mouseup="peekingBaseline = false"
              @mouseleave="peekingBaseline = false"
              @touchstart.prevent="peekingBaseline = true"
              @touchend="peekingBaseline = false"
            >
              Peek Today
            </UButton>

            <div v-if="!isAllView" class="flex items-center gap-0.5 rounded-md border border-default p-0.5">
              <UButton
                v-for="(vp, key) in VIEWPORTS"
                :key="key"
                size="xs"
                :color="viewport === key ? 'primary' : 'neutral'"
                :variant="viewport === key ? 'soft' : 'ghost'"
                @click="viewport = key as ViewportKey"
              >
                {{ vp.label }}
              </UButton>
            </div>

            <UButton
              v-if="totalChangedMarkers > 0"
              size="xs"
              :color="highlightChanges ? 'primary' : 'neutral'"
              :variant="highlightChanges ? 'solid' : 'outline'"
              title="Highlight changed areas (d)"
              @click="toggleHighlight"
            >
              Changes
            </UButton>

            <UButton
              v-if="feedback.itemCount.value > 0"
              size="xs"
              color="primary"
              variant="soft"
              @click="copyFeedbackPrompt"
            >
              {{ copiedFeedback ? 'Copied' : `Copy feedback (${feedback.itemCount.value})` }}
            </UButton>

            <UColorModeButton size="xs" />

            <UButton
              v-if="!isAllView"
              color="neutral"
              variant="ghost"
              size="xs"
              title="Hide bar (h)"
              @click="chromeHidden = true"
            >
              Hide
            </UButton>
          </div>
        </div>
      </div>

      <div v-if="isAllView" class="mx-auto max-w-screen-2xl space-y-6 px-4 py-6 sm:px-6">
        <div
          v-if="experiment.thesis || hasControls || experiment.warnings.length > 0"
          class="flex flex-wrap items-center justify-between gap-4 border-b border-default/60 pb-4"
        >
          <p v-if="experiment.thesis" class="max-w-2xl text-sm text-muted">
            {{ experiment.thesis }}
          </p>

          <div v-if="hasControls" class="flex flex-wrap items-center gap-3 text-xs">
            <div v-if="experiment.states.length > 0" class="flex items-center gap-1">
              <span class="mr-1 text-muted">State</span>
              <UButton
                v-for="item in experiment.states"
                :key="item"
                size="xs"
                :color="activeState === item ? 'primary' : 'neutral'"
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
                :color="controls[key] ? 'primary' : 'neutral'"
                :variant="controls[key] ? 'soft' : 'outline'"
                @click="controls = { ...controls, [key]: !controls[key] }"
              >
                {{ def.label }}: {{ controls[key] ? 'On' : 'Off' }}
              </UButton>
              <template v-else>
                <span class="text-muted">{{ def.label }}</span>
                <UButton
                  v-for="opt in def.options"
                  :key="opt"
                  size="xs"
                  :color="controls[key] === opt ? 'primary' : 'neutral'"
                  :variant="controls[key] === opt ? 'soft' : 'ghost'"
                  @click="controls = { ...controls, [key]: opt }"
                >
                  {{ opt }}
                </UButton>
              </template>
            </div>
          </div>

          <div v-if="experiment.warnings.length > 0" class="flex flex-wrap items-center gap-1.5">
            <UBadge
              v-for="(warning, idx) in experiment.warnings"
              :key="idx"
              color="warning"
              variant="subtle"
              size="xs"
              :title="warning.message"
            >
              {{ warning._tag }}
            </UBadge>
          </div>
        </div>

        <section v-for="(group, gIdx) in groupedVariants" :key="group.label ?? gIdx" class="space-y-4">
          <h2 v-if="group.label" class="text-xs font-semibold tracking-wide text-muted uppercase">
            {{ group.label }}
          </h2>

          <div
            class="lab-grid"
            :class="{ 'lab-grid-page': experiment.mode === 'page' }"
          >
            <div
              v-for="variant in group.variants"
              :key="variant.slug"
              class="flex flex-col gap-2"
            >
              <div class="flex items-center justify-between gap-2 px-0.5 text-xs">
                <div class="flex items-center gap-2">
                  <span class="font-mono font-bold" :class="variant.isBaseline ? 'text-muted' : 'text-primary'">
                    {{ variantId(variant) }}
                  </span>
                  <span class="font-medium text-highlighted">
                    {{ variantTitle(variant) }}
                  </span>
                  <span v-if="variantPick(variant)" class="text-muted">
                    · recommended
                  </span>
                </div>

                <div class="flex items-center gap-1">
                  <UButton
                    size="xs"
                    :color="feedback.winnerId.value === variantId(variant) ? 'primary' : 'neutral'"
                    :variant="feedback.winnerId.value === variantId(variant) ? 'soft' : 'ghost'"
                    @click="feedback.toggleWinner(variantId(variant))"
                  >
                    {{ feedback.winnerId.value === variantId(variant) ? 'Picked ✓' : 'Pick' }}
                  </UButton>
                  <UButton
                    size="xs"
                    :color="feedback.notes.value[variantId(variant)] ? 'primary' : 'neutral'"
                    variant="ghost"
                    @click="openNoteId = openNoteId === variantId(variant) ? undefined : variantId(variant)"
                  >
                    Note
                  </UButton>
                  <UButton
                    size="xs"
                    color="neutral"
                    variant="ghost"
                    @click="selectView(variant.slug)"
                  >
                    Open
                  </UButton>
                </div>
              </div>

              <div class="flex-1 rounded-lg border border-default bg-default p-4">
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

              <div v-if="variantSummary(variant) || variantTradeoff(variant)" class="space-y-0.5 px-0.5 text-xs text-muted">
                <p v-if="variantSummary(variant)">
                  {{ variantSummary(variant) }}
                </p>
                <p v-if="variantTradeoff(variant)">
                  Trade-off: {{ variantTradeoff(variant) }}
                </p>
              </div>

              <input
                v-if="openNoteId === variantId(variant) || feedback.notes.value[variantId(variant)]"
                :value="feedback.notes.value[variantId(variant)] ?? ''"
                type="text"
                :placeholder="`Note on ${variantId(variant)}...`"
                class="w-full rounded-md border border-default bg-default px-2.5 py-1.5 text-xs text-highlighted placeholder:text-muted focus:border-primary focus:outline-none"
                @input="feedback.setNote(variantId(variant), ($event.target as HTMLInputElement).value)"
              >
            </div>
          </div>
        </section>
      </div>

      <div v-else-if="renderedSoloVariant">
        <div
          v-if="hasControls && !chromeHidden"
          class="border-b border-default/60 bg-default px-4 py-2 text-xs"
        >
          <div class="mx-auto flex max-w-screen-2xl flex-wrap items-center gap-3">
            <div v-if="experiment.states.length > 0" class="flex items-center gap-1">
              <span class="mr-1 text-muted">State</span>
              <UButton
                v-for="item in experiment.states"
                :key="item"
                size="xs"
                :color="activeState === item ? 'primary' : 'neutral'"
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
                :color="controls[key] ? 'primary' : 'neutral'"
                :variant="controls[key] ? 'soft' : 'outline'"
                @click="controls = { ...controls, [key]: !controls[key] }"
              >
                {{ def.label }}: {{ controls[key] ? 'On' : 'Off' }}
              </UButton>
              <template v-else>
                <span class="text-muted">{{ def.label }}</span>
                <UButton
                  v-for="opt in def.options"
                  :key="opt"
                  size="xs"
                  :color="controls[key] === opt ? 'primary' : 'neutral'"
                  :variant="controls[key] === opt ? 'soft' : 'ghost'"
                  @click="controls = { ...controls, [key]: opt }"
                >
                  {{ opt }}
                </UButton>
              </template>
            </div>
          </div>
        </div>

        <div v-if="iframeWidth" class="flex justify-center bg-elevated/40 p-6">
          <iframe
            :key="`${soloUrl}-${iframeWidth}`"
            :src="soloUrl"
            :style="{ width: `${iframeWidth}px` }"
            class="min-h-[85vh] rounded-lg border border-default bg-default shadow-sm"
            :title="`${experiment.title} - ${variantTitle(renderedSoloVariant)}`"
          />
        </div>

        <div v-else>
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
      </div>
    </template>
  </div>
</template>

<style scoped>
.lab-grid {
  display: grid;
  grid-template-columns: repeat(auto-fit, minmax(min(100%, 360px), 1fr));
  gap: 1.5rem;
}

.lab-grid-page {
  grid-template-columns: repeat(auto-fit, minmax(min(100%, 540px), 1fr));
}
</style>
