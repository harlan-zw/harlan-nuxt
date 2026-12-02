<script setup lang="ts">
import type { LabVariantItem } from '../composables/lab'
import { computed, ref, watch } from 'vue'
import { definePageMeta, useHead, useRoute, useRouter, useSeoMeta } from '#imports'
import { useLabRegistry } from '../composables/lab'

definePageMeta({ layout: false })
useSeoMeta({ robots: 'noindex, nofollow' })

const route = useRoute()
const router = useRouter()
const { findExperiment, routePrefix } = useLabRegistry()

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
const activeSlug = ref<string>(
  typeof route.query.v === 'string'
    ? route.query.v
    : (experiment.value?.variants[0]?.slug ?? ''),
)

watch(experiment, (exp) => {
  if (!exp)
    return
  viewMode.value = exp.mode === 'page' ? 'solo' : 'compare'
  if (!exp.variants.some(v => v.slug === activeSlug.value))
    activeSlug.value = exp.variants[0]?.slug ?? ''
})

const activeVariant = computed<LabVariantItem | undefined>(() => {
  const exp = experiment.value
  if (!exp)
    return undefined
  return exp.variants.find(v => v.slug === activeSlug.value) ?? exp.variants[0]
})

function selectVariant(variantSlug: string) {
  activeSlug.value = variantSlug
  if (viewMode.value === 'compare')
    viewMode.value = 'solo'
  router.replace({ query: { ...route.query, v: variantSlug } })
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
  if (!experiment.value || !activeVariant.value)
    return ''
  return `${routePrefix}/${experiment.value.slug}/${activeVariant.value.slug}`
})
</script>

<template>
  <div class="min-h-screen bg-default text-default">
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
          color="neutral"
          variant="ghost"
          size="xs"
          @click="chromeHidden = false"
        >
          Show lab bar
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
              v-for="variant in experiment.variants"
              :key="variant.slug"
              size="xs"
              :color="viewMode === 'solo' && activeVariant?.slug === variant.slug ? 'primary' : 'neutral'"
              :variant="viewMode === 'solo' && activeVariant?.slug === variant.slug ? 'solid' : 'outline'"
              @click="selectVariant(variant.slug)"
            >
              <span>{{ variantId(variant) }}</span>
              <span v-if="!variant.isBaseline" class="hidden sm:inline">
                · {{ variantTitle(variant) }}
              </span>
              <span v-if="variantPick(variant)" class="ml-0.5 text-warning" title="Recommended pick">
                ★
              </span>
            </UButton>
          </div>

          <div class="flex items-center gap-1.5">
            <UButton
              size="xs"
              :color="viewMode === 'compare' ? 'primary' : 'neutral'"
              :variant="viewMode === 'compare' ? 'soft' : 'ghost'"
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

            <UColorModeButton size="xs" />

            <UButton
              v-if="viewMode === 'solo'"
              color="neutral"
              variant="ghost"
              size="xs"
              @click="chromeHidden = true"
            >
              Hide bar
            </UButton>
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

      <div v-if="viewMode === 'compare'" class="mx-auto max-w-screen-2xl p-4 sm:p-6">
        <div
          class="grid gap-6"
          :class="experiment.mode === 'page' ? 'grid-cols-1 xl:grid-cols-2' : 'grid-cols-1 md:grid-cols-2 xl:grid-cols-3'"
        >
          <UCard
            v-for="variant in experiment.variants"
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

                <UButton
                  color="neutral"
                  variant="ghost"
                  size="xs"
                  @click="selectVariant(variant.slug)"
                >
                  Inspect
                </UButton>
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

            <template v-if="variantSummary(variant) || variantTradeoff(variant)" #footer>
              <div class="space-y-1 text-xs text-muted">
                <p v-if="variantSummary(variant)">
                  {{ variantSummary(variant) }}
                </p>
                <p v-if="variantTradeoff(variant)">
                  <strong class="text-highlighted">Trade-off:</strong> {{ variantTradeoff(variant) }}
                </p>
              </div>
            </template>
          </UCard>
        </div>
      </div>

      <div v-else-if="activeVariant">
        <div v-if="iframeWidth" class="flex justify-center bg-elevated/40 p-6">
          <iframe
            :key="`${soloUrl}-${iframeWidth}`"
            :src="soloUrl"
            :style="{ width: `${iframeWidth}px` }"
            class="min-h-[85vh] rounded-lg border border-default bg-default shadow-sm"
            :title="`${experiment.title} - ${variantTitle(activeVariant)}`"
          />
        </div>

        <div v-else>
          <NuxtErrorBoundary :key="activeVariant.slug">
            <component :is="activeVariant.component" />
            <template #error="{ error, clearError }">
              <div class="mx-auto max-w-xl p-6">
                <UAlert
                  color="error"
                  variant="subtle"
                  :title="`Variant ${variantId(activeVariant)} crashed`"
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
