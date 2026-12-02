<script setup lang="ts">
import { computed } from 'vue'
import { definePageMeta, useHead, useRoute, useSeoMeta } from '#imports'
import { useLabRegistry, useLabState } from '../composables/lab'

definePageMeta({ layout: 'nuxt-lab' })
useSeoMeta({ robots: 'noindex, nofollow' })

const route = useRoute()
const { findExperiment } = useLabRegistry()
useLabState()

const slug = computed(() => String(route.params.slug ?? ''))
const variantParam = computed(() => String(route.params.variant ?? '').toLowerCase())
const highlightChanges = computed(() => route.query.highlight === '1')

const experiment = computed(() => findExperiment(slug.value))
const variant = computed(() => {
  const exp = experiment.value
  if (!exp)
    return undefined
  return exp.variants.find(
    v => v.slug.toLowerCase() === variantParam.value || v.id.toLowerCase() === variantParam.value,
  )
})

useHead(() => ({
  title: experiment.value && variant.value
    ? `${experiment.value.title} (${variant.value.id}) · Lab`
    : 'Lab Variant',
}))
</script>

<template>
  <div :data-lab-spotlight="highlightChanges ? 'all' : 'off'">
    <div v-if="!variant" class="p-6">
      <UAlert
        color="warning"
        variant="subtle"
        title="Lab variant not found"
        :description="`Could not find variant '${variantParam}' in '${slug}'.`"
      />
    </div>
    <div v-else data-lab-stage>
      <NuxtErrorBoundary>
        <component :is="variant.component" />
        <template #error="{ error, clearError }">
          <div class="p-6">
            <UAlert
              color="error"
              variant="subtle"
              :title="`Variant ${variant.id} crashed`"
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
