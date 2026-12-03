<script setup lang="ts">
import { useHead, useSeoMeta } from '#imports'
import { useLabRegistry } from '../composables/lab'

useHead({ title: 'Lab' })
useSeoMeta({ robots: 'noindex, nofollow' })

const { experiments, labDir, routePrefix } = useLabRegistry()
</script>

<template>
  <div class="lab-index-root min-h-screen bg-default text-default">
    <div data-nuxt-lab-toolbar class="lab-index-toolbar sticky top-0 z-30 border-b border-default bg-default/90 backdrop-blur">
      <UContainer class="flex items-center justify-between gap-4 py-3">
        <div class="flex items-center gap-2.5">
          <UBadge color="primary" variant="subtle" size="sm">
            Lab
          </UBadge>
          <span class="text-sm font-medium text-highlighted">
            In-App Variant Workbench
          </span>
          <span class="hidden text-xs text-muted sm:inline">
            {{ labDir }}
          </span>
        </div>

        <div class="flex items-center gap-2">
          <UBadge color="neutral" variant="outline" size="sm">
            {{ experiments.length }} {{ experiments.length === 1 ? 'lab' : 'labs' }}
          </UBadge>
          <UColorModeButton size="xs" />
        </div>
      </UContainer>
    </div>

    <UContainer class="py-8">
      <div v-if="experiments.length === 0" class="mx-auto max-w-xl">
        <UCard>
          <template #header>
            <div class="flex items-center justify-between">
              <h1 class="text-base font-semibold text-highlighted">
                No lab experiments yet
              </h1>
              <UBadge color="neutral" variant="subtle">
                Dev only
              </UBadge>
            </div>
          </template>

          <p class="text-sm text-muted">
            Add a folder under <code class="rounded bg-elevated px-1.5 py-0.5 text-xs">{{ labDir }}/&lt;slug&gt;/</code> with variant Vue files. They appear here automatically.
          </p>

          <pre class="mt-4 overflow-x-auto rounded-md border border-default bg-elevated p-3 text-xs leading-relaxed">{{ `${labDir}/
  pricing-page/
    lab.ts
    data.ts
    variants/
      today.vue
      a-focused.vue
      b-editorial.vue` }}</pre>
        </UCard>
      </div>

      <div v-else class="grid gap-4 sm:grid-cols-2 lg:grid-cols-3">
        <NuxtLink
          v-for="exp in experiments"
          :key="exp.slug"
          :to="`${routePrefix}/${exp.slug}`"
          class="group block"
        >
          <UCard class="h-full transition hover:border-primary/60">
            <template #header>
              <div class="flex items-start justify-between gap-2">
                <h2 class="text-base font-semibold text-highlighted group-hover:text-primary">
                  {{ exp.title }}
                </h2>
                <UBadge color="neutral" variant="subtle" size="xs">
                  {{ exp.mode }}
                </UBadge>
              </div>
            </template>

            <p v-if="exp.thesis" class="line-clamp-3 text-sm text-muted">
              {{ exp.thesis }}
            </p>
            <p v-else class="text-sm text-muted">
              {{ exp.variants.length }} {{ exp.variants.length === 1 ? 'variant' : 'variants' }} ready to compare.
            </p>

            <div class="mt-4 flex flex-wrap items-center gap-1.5">
              <UBadge
                v-for="variant in exp.variants"
                :key="variant.slug"
                :color="variant.isBaseline ? 'neutral' : 'primary'"
                :variant="variant.isBaseline ? 'outline' : 'subtle'"
                size="xs"
              >
                {{ variant.id }}
              </UBadge>
            </div>

            <div v-if="exp.warnings.length > 0" class="mt-3">
              <UBadge color="warning" variant="subtle" size="xs">
                {{ exp.warnings.length }} {{ exp.warnings.length === 1 ? 'warning' : 'warnings' }}
              </UBadge>
            </div>
          </UCard>
        </NuxtLink>
      </div>
    </UContainer>
  </div>
</template>

<style scoped>
.lab-index-root {
  min-height: 100vh;
  background: var(--ui-bg, #ffffff);
  color: var(--ui-text, #18181b);
}

.lab-index-toolbar {
  position: sticky;
  top: 0;
  z-index: 30;
  border-bottom: 1px solid var(--ui-border, #e4e4e7);
  background: color-mix(in oklab, var(--ui-bg, #ffffff) 92%, transparent);
  backdrop-filter: blur(8px);
  -webkit-backdrop-filter: blur(8px);
}
</style>
