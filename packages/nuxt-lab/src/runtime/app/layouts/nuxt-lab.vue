<template>
  <div data-nuxt-lab-layout class="lab-layout min-h-screen bg-default text-default">
    <slot />
  </div>
</template>

<style scoped>
.lab-layout {
  min-height: 100vh;
  background: var(--ui-bg, #ffffff);
  color: var(--ui-text, #18181b);
}
</style>
