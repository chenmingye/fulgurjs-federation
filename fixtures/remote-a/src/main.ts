import { createApp } from 'vue'
import RemoteApp from './RemoteApp.vue'
import unifiedApp from './exposes/app-unified'

const params = new URLSearchParams(window.location.search)
if (params.get('standalone-app') === '1') {
  void unifiedApp.start('#app', { origin: 'standalone' })
} else {
  createApp(RemoteApp).mount('#app')
}
