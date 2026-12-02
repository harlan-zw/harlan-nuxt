# `@harlan-zw/nuxt-lab`

Dev-only Nuxt UI lab workbench for comparing page, component, and brand variants inside the real app with real data and design tokens.

## Features

- **Zero production footprint:** Disabled automatically when `nuxt.options.dev` is `false`.
- **Auto-discovery with HMR:** Drop `.vue` variants into `app/lab/<slug>/variants/` and they appear at `/_lab/<slug>` immediately.
- **Nuxt UI workbench:** Variant pills, solo and side-by-side compare modes, piece grouping for brand labs, responsive iframe viewports (`1280`, `768`, `390`), `UColorModeButton`, and per-variant `<NuxtErrorBoundary>`.
- **Highlight what changed:** Tag modified elements with `data-lab-changed="Short label"` and toggle focus rings with the **Changes** button (`d` key, `n` to jump to next).
- **Generic states and controls:** Declare `states` and `controls` once in `lab.ts`, read them via `useLabState()`, and flip every variant (and iframe) simultaneously from the toolbar.
- **Fast triage and agent handoff:** Hold `0` (or **Peek Today**) to flash baseline in place, star a winner, add per-variant notes, and click **Copy feedback for agent**.
- **Agent guardrails:** `/_lab/__meta` reports `checks.passed` plus warnings for missing baseline, duplicate IDs, unscoped `<style>`, missing `defineLabVariant`, and missing `data-lab-changed` in `page` mode.

## Setup

```bash
pnpm add -D @harlan-zw/nuxt-lab
```

```ts
// nuxt.config.ts
export default defineNuxtConfig({
  modules: ['@harlan-zw/nuxt-lab'],
})
```

Lab runs are a pure dev affordance and should never be committed. `@harlan-zw/nuxt-lab` automatically writes `app/lab/.gitignore` (`*`) when `app/lab/` exists, so `git status` stays clean even without editing the root `.gitignore`. Add `app/lab/` to your root `.gitignore` as well when bootstrapping a repo.

## Directory Layout

```text
app/lab/
  pricing-page/
    lab.ts              # optional defineLab({ title, mode, thesis, states, controls })
    data.ts             # optional real API snapshot
    variants/
      today.vue         # current baseline
      a-compact.vue     # variant A
      b-editorial.vue   # variant B
```

### Experiment config (`lab.ts`)

```ts
export default defineLab({
  title: 'Pricing Page',
  mode: 'page',
  thesis: 'Simplify tier selection without hiding annual savings.',
  target: 'app/pages/pricing.vue',
  dataSource: 'Live /api/plans snapshot',
  states: ['populated', 'empty', 'loading'],
  controls: {
    annual: { type: 'boolean', label: 'Annual', default: true },
  },
})
```

### Variant (`variants/a-compact.vue`)

```vue
<script setup lang="ts">
defineOptions({
  lab: defineLabVariant({
    id: 'A',
    title: 'Compact Header',
    summary: 'Moves billing toggle beside the page heading.',
    tradeoff: 'Less breathing room above the fold on narrow screens.',
    pick: true,
    author: 'claude',
  }),
})

const { state, controls } = useLabState<{ annual: boolean }>()
</script>

<template>
  <section data-lab-changed="Compact header + billing toggle">
    <!-- real Nuxt UI components -->
  </section>
</template>
```

## Keyboard Shortcuts

- `1` to `9`: jump to variant
- `[` / `]`: previous / next variant
- `0` (hold): peek `Today` in solo mode
- `c`: toggle Solo / Compare
- `d`: toggle **Changes** focus rings (`n` jumps to next change)
- `h`: hide / show toolbar in solo mode
