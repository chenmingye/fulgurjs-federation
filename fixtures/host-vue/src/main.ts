import { createApp } from 'vue'
import { createPinia } from 'pinia'
import { createRouter, createWebHashHistory } from 'vue-router'
import App from './App.vue'
import HomePage from './pages/Home.vue'
import UtilsPage from './pages/Utils.vue'
import MultiPage from './pages/Multi.vue'
import ScopePage from './pages/Scope.vue'
import ErrorPage from './pages/Error.vue'
import RenamePage from './pages/Rename.vue'
import PromiseRemotePage from './pages/PromiseRemote.vue'
import SharedStatePage from './pages/SharedState.vue'
import StaticDepPage from './pages/StaticDep.vue'
import FormGlobalPage from './pages/FormGlobal.vue'
import RenderErrorPage from './pages/RenderError.vue'
import DualVueErrorPage from './pages/DualVueError.vue'

const routes = [
  { path: '/', component: HomePage },
  { path: '/utils', component: UtilsPage },
  { path: '/multi', component: MultiPage },
  { path: '/scope', component: ScopePage },
  { path: '/error', component: ErrorPage },
  { path: '/rename', component: RenamePage },
  { path: '/promise-remote', component: PromiseRemotePage },
  { path: '/shared-state', component: SharedStatePage },
  { path: '/static-dep', component: StaticDepPage },
  { path: '/form-global', component: FormGlobalPage },
  { path: '/render-error', component: RenderErrorPage },
  { path: '/dual-vue-error', component: DualVueErrorPage },
]

const router = createRouter({ history: createWebHashHistory(), routes })
const app = createApp(App)
app.use(createPinia())
app.use(router)
app.mount('#app')
