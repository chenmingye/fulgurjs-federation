<template>
  <div data-testid="page-dual-vue-error">
    <h2>Vue 运行时双实例检测（MFU-019）浏览器回归</h2>
    <RemoteVue34Comp />
  </div>
</template>

<script setup lang="ts">
import { remoteComponent } from '@fulgurjs/federation/vue'

// remote-b 使用 vue34 (3.4.38)，host-vue 使用 vue (3.5.42)：
// 经 remoteComponent 直渲染时触发真实编译后 SFC 引用身份比对（MFU-019）。
const RemoteVue34Comp = remoteComponent('remote-b/VueCheck', {
  retries: 0,
})
</script>
