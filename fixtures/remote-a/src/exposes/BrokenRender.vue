<script setup lang="ts">
if ((globalThis as any).__FG_RECOVER_RENDER__ !== true) {
  throw new Error('E2E_BROKEN_RENDER: simulated remote setup crash')
}
</script>

<template>
  <p data-testid="broken-render-ok">render-recovered</p>
</template>
