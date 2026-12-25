<template>
  <div data-testid="page-render-error">
    <button data-testid="fix-render" type="button" @click="allowRecover">允许渲染恢复</button>
    <BrokenRemote />
  </div>
</template>

<script setup lang="ts">
import { remoteComponent } from '@fulgurjs/federation/vue'

const BrokenRemote = remoteComponent('remote-a/BrokenRender', {
  retries: 0,
  renderErrorComponent: true,
})

function allowRecover(): void {
  ;(globalThis as any).__FG_RECOVER_RENDER__ = true
}
</script>
