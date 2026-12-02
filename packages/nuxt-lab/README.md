# `@harlan-zw/nuxt-lab`

Dev-only Nuxt UI lab workbench for comparing page, component, and brand variants inside the real app with real data and design tokens.

## Features

- **Zero production footprint:** Disabled automatically when `nuxt.options.dev` is `false`.
- **Auto-discovery with HMR:** Drop `.vue` variants into `app/lab/<slug>/variants/` and they appear at `/_lab/<slug>` immediately.
- **Nuxt UI workbench:** Variant switcher pills, solo and side-by-side compare modes, responsive iframe viewports (`1280`, `768`, `390`), light/dark toggle, and per-variant error boundaries.
- **Agent guardrails:** Filename fallback parsing, baseline and duplicate-ID warnings, and a dev-only `/_lab/__meta` JSON endpoint.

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

Optional: add `app/lab/` to `.gitignore` if you keep explorations local.

## Directory Layout

```text
app/lab/
  pricing-page/
    lab.ts              # optional defineLab({ title, mode, thesis, target, dataSource })
    data.ts             # optional real API snapshot
    variants/
      today.vue         # current baseline
      a-compact.vue     # variant A
      b-editorial.vue   # variant B
```

Inside any variant `.vue` file, attach optional metadata with `defineOptions`:

```vue
<script setup lang="ts">
defineOptions({
  lab: defineLabVariant({
    id: 'A',
    title: 'Compact Row',
    summary: 'Keeps stars and install count on one line.',
    tradeoff: 'Longer descriptions truncate at two lines.',
    pick: true,
    author: 'claude',
  }),
})
</script>
```

## Options

```ts
export default defineNuxtConfig({
  nuxtLab: {
    dir: 'app/lab', // default
    routePrefix: '/_lab', // default
  },
})
```
