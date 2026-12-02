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

type ViewMode = 'solo' | 'compare'
type ViewportKey = 'full' | 'desktop' | 'tablet' | 'mobile'

const VIEWPORTS: Record<ViewportKey, { label: string, width?: number }> = {
  full: { label: 'Full' },
  desktop: { label: '1280', width: 1280 },
  tablet: { label: '768', width: 768 },
  mobile: { label: '390', width: 390 },
}

const viewMode = ref<ViewMode>(
  experiment.value?.mode === 'page' ? 'solo' : 'compare',
)
const viewport = ref<ViewportKey>('full')
const chromeHidden = ref(false)
const highlightChanges = ref(route.query.highlight === '1')
const peekingBaseline = ref(false)
const copiedFeedback = ref(false)
const feedbackOpen = ref(false)
const changeCursor = ref(0)

const activeSlug = ref<string>(
  typeof route.query.v === 'string'
    ? route.query.v
    : (experiment.value?.variants[0]?.slug ?? ''),
)

const { state: activeState, controls } = useLabState()
const feedback = useLabFeedback(slug)

watch(experiment, (exp) => {
  if (!exp)
    return
  viewMode.value = exp.mode === 'page' ? 'solo' : 'compare'
  if (!exp.variants.some(v => v.slug === activeSlug.value))
    activeSlug.value = exp.variants[0]?.slug ?? ''
})

const baselineVariant = computed<LabVariantItem | undefined>(() => {
  return experiment.value?.variants.find(v => v.isBaseline)
})

const activeVariant = computed<LabVariantItem | undefined>(() => {
  const exp = experiment.value
  if (!exp)
    return undefined
  return exp.variants.find(v => v.slug === activeSlug.value) ?? exp.variants[0]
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
  if (viewMode.value === 'solo' && activeVariant.value)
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

function selectVariant(variantSlug: string) {
  activeSlug.value = variantSlug
  if (viewMode.value === 'compare')
    viewMode.value = 'solo'
  router.replace({ query: { ...route.query, v: variantSlug } })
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

function variantAuthor(variant: LabVariantItem): string | undefined {
  return variant.meta.value?.author ?? variant.author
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

  if (event.key === '0' && viewMode.value === 'solo' && baselineVariant.value) {
    peekingBaseline.value = true
    return
  }

  if (event.key >= '1' && event.key <= '9') {
    const idx = Number.parseInt(event.key, 10) - 1
    const target = exp.variants[idx]
    if (target)
      selectVariant(target.slug)
    return
  }

  if (event.key === '[' || event.key === ']') {
    const idx = exp.variants.findIndex(v => v.slug === activeVariant.value?.slug)
    if (idx < 0 || exp.variants.length === 0)
      return
    const delta = event.key === ']' ? 1 : -1
    const next = exp.variants[(idx + delta + exp.variants.length) % exp.variants.length]
    if (next)
      selectVariant(next.slug)
    return
  }

  if (event.key === 'c') {
    viewMode.value = viewMode.value === 'compare' ? 'solo' : 'compare'
  }
  else if (event.key === 'd') {
    toggleHighlight()
  }
  else if (event.key === 'n' && highlightChanges.value) {
    jumpToNextChange()
  }
  else if (event.key === 'h' && viewMode.value === 'solo') {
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
          Back to all labs
        </UButton>
      </div>
    </div>

    <template v-else>
      <div
        v-if="chromeHidden"
        class="fixed right-4 bottom-4 z-50 flex items-center gap-1.5 rounded-full border border-default bg-default/95 px-2.5 py-1.5 shadow-lg backdrop-blur"
      >
        <UBadge v-if="activeVariant" color="primary" variant="subtle" size="xs">
          {{ variantId(activeVariant) }}
        </UBadge>
        <UButton
          :color="highlightChanges ? 'primary' : 'neutral'"
          :variant="highlightChanges ? 'soft' : 'ghost'"
          size="xs"
          @click="toggleHighlight"
        >
          Changes
        </UButton>
        <UButton
          color="neutral"
          variant="ghost"
          size="xs"
          @click="chromeHidden = false"
        >
          Show bar
        </UButton>
      </div>

      <div v-else data-nuxt-lab-toolbar class="sticky top-0 z-40 border-b border-default bg-default/95 backdrop-blur">
        <div class="mx-auto flex max-w-screen-2xl flex-wrap items-center justify-between gap-3 px-4 py-2.5">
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
            <UBadge color="neutral" variant="subtle" size="xs">
              {{ experiment.mode }}
            </UBadge>
          </div>

          <div class="flex flex-wrap items-center gap-1">
            <UButton
              v-for="(variant, idx) in experiment.variants"
              :key="variant.slug"
              size="xs"
              :title="`Shortcut: ${idx + 1}`"
              :color="viewMode === 'solo' && activeVariant?.slug === variant.slug ? 'primary' : 'neutral'"
              :variant="viewMode === 'solo' && activeVariant?.slug === variant.slug ? 'solid' : 'outline'"
              @click="selectVariant(variant.slug)"
            >
              <span>{{ variantId(variant) }}</span>
              <span v-if="!variant.isBaseline" class="hidden sm:inline">
                · {{ variantTitle(variant) }}
              </span>
              <span v-if="feedback.winnerId.value === variantId(variant)" class="ml-0.5 text-primary" title="Your winner">
                ✓
              </span>
              <span v-else-if="variantPick(variant)" class="ml-0.5 text-warning" title="Agent pick">
                ★
              </span>
            </UButton>
          </div>

          <div class="flex flex-wrap items-center gap-1.5">
            <UButton
              v-if="viewMode === 'solo' && baselineVariant && !activeVariant?.isBaseline"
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

            <UButton
              size="xs"
              :color="viewMode === 'compare' ? 'primary' : 'neutral'"
              :variant="viewMode === 'compare' ? 'soft' : 'ghost'"
              title="Toggle Solo / Compare (c)"
              @click="viewMode = viewMode === 'compare' ? 'solo' : 'compare'"
            >
              {{ viewMode === 'compare' ? 'Solo' : 'Compare' }}
            </UButton>

            <div v-if="viewMode === 'solo'" class="flex items-center gap-0.5 rounded-md border border-default p-0.5">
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
              size="xs"
              :color="highlightChanges ? 'primary' : 'neutral'"
              :variant="highlightChanges ? 'solid' : 'outline'"
              title="Highlight [data-lab-changed] elements (d). Press n for next."
              @click="toggleHighlight"
            >
              <span>Changes</span>
              <UBadge
                v-if="totalChangedMarkers > 0"
                :color="highlightChanges ? 'neutral' : 'primary'"
                variant="subtle"
                size="xs"
              >
                {{ totalChangedMarkers }}
              </UBadge>
            </UButton>

            <UButton
              size="xs"
              :color="feedbackOpen || feedback.itemCount.value > 0 ? 'primary' : 'neutral'"
              :variant="feedbackOpen ? 'soft' : 'ghost'"
              @click="feedbackOpen = !feedbackOpen"
            >
              <span>Feedback</span>
              <UBadge v-if="feedback.itemCount.value > 0" color="primary" variant="subtle" size="xs">
                {{ feedback.itemCount.value }}
              </UBadge>
            </UButton>

            <UColorModeButton size="xs" />

            <UButton
              v-if="viewMode === 'solo'"
              color="neutral"
              variant="ghost"
              size="xs"
              title="Hide lab bar (h)"
              @click="chromeHidden = true"
            >
              Hide bar
            </UButton>
          </div>
        </div>

        <div
          v-if="hasControls"
          class="border-t border-default/60 bg-default px-4 py-1.5 text-xs"
        >
          <div class="mx-auto flex max-w-screen-2xl flex-wrap items-center gap-4">
            <div v-if="experiment.states.length > 0" class="flex flex-wrap items-center gap-1">
              <span class="mr-1 font-medium text-muted">State:</span>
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
              class="flex items-center gap-1.5"
            >
              <span class="font-medium text-muted">{{ def.label }}:</span>
              <UButton
                v-if="def.type === 'boolean'"
                size="xs"
                :color="controls[key] ? 'primary' : 'neutral'"
                :variant="controls[key] ? 'soft' : 'outline'"
                @click="controls = { ...controls, [key]: !controls[key] }"
              >
                {{ controls[key] ? 'On' : 'Off' }}
              </UButton>
              <div v-else class="flex items-center gap-0.5">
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
              </div>
            </div>
          </div>
        </div>

        <div
          v-if="feedbackOpen"
          class="border-t border-default/60 bg-elevated/70 px-4 py-2.5 text-xs"
        >
          <div class="mx-auto flex max-w-screen-2xl flex-wrap items-center justify-between gap-3">
            <div class="flex flex-wrap items-center gap-2">
              <span class="font-medium text-highlighted">Winner:</span>
              <UButton
                v-for="variant in experiment.variants"
                :key="variant.slug"
                size="xs"
                :color="feedback.winnerId.value === variantId(variant) ? 'primary' : 'neutral'"
                :variant="feedback.winnerId.value === variantId(variant) ? 'solid' : 'outline'"
                @click="feedback.toggleWinner(variantId(variant))"
              >
                {{ variantId(variant) }}
              </UButton>
              <input
                v-if="viewMode === 'solo' && activeVariant"
                :value="feedback.notes.value[variantId(activeVariant)] ?? ''"
                type="text"
                :placeholder="`Quick note for ${variantId(activeVariant)}...`"
                class="w-64 rounded-md border border-default bg-default px-2.5 py-1 text-xs text-highlighted placeholder:text-muted focus:border-primary focus:outline-none"
                @input="feedback.setNote(variantId(activeVariant), ($event.target as HTMLInputElement).value)"
              >
            </div>

            <div class="flex items-center gap-2">
              <UButton
                v-if="feedback.itemCount.value > 0"
                size="xs"
                color="neutral"
                variant="ghost"
                @click="feedback.clear()"
              >
                Clear
              </UButton>
              <UButton
                size="xs"
                color="primary"
                variant="solid"
                @click="copyFeedbackPrompt"
              >
                {{ copiedFeedback ? 'Copied for agent!' : 'Copy feedback for agent' }}
              </UButton>
            </div>
          </div>
        </div>

        <div
          v-if="experiment.thesis || experiment.dataSource || experiment.warnings.length > 0 || (viewMode === 'solo' && activeVariant && (variantSummary(activeVariant) || variantTradeoff(activeVariant)))"
          class="border-t border-default/60 bg-elevated/50 px-4 py-2 text-xs"
        >
          <div class="mx-auto flex max-w-screen-2xl flex-wrap items-center justify-between gap-2">
            <div class="flex flex-wrap items-center gap-x-4 gap-y-1 text-muted">
              <span v-if="experiment.thesis">
                <strong class="text-highlighted">Thesis:</strong> {{ experiment.thesis }}
              </span>
              <span v-if="experiment.dataSource">
                <strong class="text-highlighted">Data:</strong> {{ experiment.dataSource }}
              </span>
              <span v-if="viewMode === 'solo' && activeVariant && variantSummary(activeVariant)">
                <strong class="text-highlighted">{{ variantId(activeVariant) }}:</strong> {{ variantSummary(activeVariant) }}
              </span>
              <span v-if="viewMode === 'solo' && activeVariant && variantTradeoff(activeVariant)">
                <strong class="text-highlighted">Trade-off:</strong> {{ variantTradeoff(activeVariant) }}
              </span>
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
        </div>
      </div>

      <div v-if="viewMode === 'compare'" class="mx-auto max-w-screen-2xl space-y-8 p-4 sm:p-6">
        <section v-for="(group, gIdx) in groupedVariants" :key="group.label ?? gIdx" class="space-y-3">
          <h2 v-if="group.label" class="text-xs font-semibold tracking-wide text-muted uppercase">
            {{ group.label }}
          </h2>

          <div
            class="grid gap-6"
            :class="experiment.mode === 'page' ? 'grid-cols-1 xl:grid-cols-2' : 'grid-cols-1 md:grid-cols-2 xl:grid-cols-3'"
          >
            <UCard
              v-for="variant in group.variants"
              :key="variant.slug"
              class="flex flex-col overflow-hidden"
            >
              <template #header>
                <div class="flex items-start justify-between gap-2">
                  <div class="flex flex-wrap items-center gap-1.5">
                    <UBadge
                      :color="variant.isBaseline ? 'neutral' : 'primary'"
                      :variant="variant.isBaseline ? 'outline' : 'subtle'"
                      size="sm"
                    >
                      {{ variantId(variant) }}
                    </UBadge>
                    <span class="text-sm font-semibold text-highlighted">
                      {{ variantTitle(variant) }}
                    </span>
                    <UBadge v-if="variantPick(variant)" color="warning" variant="subtle" size="xs">
                      Pick
                    </UBadge>
                    <UBadge v-if="variantAuthor(variant)" color="neutral" variant="outline" size="xs">
                      {{ variantAuthor(variant) }}
                    </UBadge>
                  </div>

                  <div class="flex items-center gap-1">
                    <UButton
                      size="xs"
                      :color="feedback.winnerId.value === variantId(variant) ? 'primary' : 'neutral'"
                      :variant="feedback.winnerId.value === variantId(variant) ? 'soft' : 'ghost'"
                      :aria-label="`Mark ${variantId(variant)} as winner`"
                      @click="feedback.toggleWinner(variantId(variant))"
                    >
                      {{ feedback.winnerId.value === variantId(variant) ? 'Winner ✓' : 'Pick' }}
                    </UButton>
                    <UButton
                      color="neutral"
                      variant="ghost"
                      size="xs"
                      @click="selectVariant(variant.slug)"
                    >
                      Inspect
                    </UButton>
                  </div>
                </div>
              </template>

              <div class="min-h-40">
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

              <template #footer>
                <div class="space-y-2 text-xs text-muted">
                  <p v-if="variantSummary(variant)">
                    {{ variantSummary(variant) }}
                  </p>
                  <p v-if="variantTradeoff(variant)">
                    <strong class="text-highlighted">Trade-off:</strong> {{ variantTradeoff(variant) }}
                  </p>
                  <input
                    :value="feedback.notes.value[variantId(variant)] ?? ''"
                    type="text"
                    :placeholder="`Note on ${variantId(variant)}...`"
                    class="w-full rounded-md border border-default/70 bg-default px-2 py-1 text-xs text-highlighted placeholder:text-muted focus:border-primary focus:outline-none"
                    @input="feedback.setNote(variantId(variant), ($event.target as HTMLInputElement).value)"
                  >
                </div>
              </template>
            </UCard>
          </div>
        </section>
      </div>

      <div v-else-if="renderedSoloVariant">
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
