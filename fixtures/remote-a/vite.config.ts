import { defineConfig } from 'vite'
import vue from '@vitejs/plugin-vue'
import { federation } from '@fulgurjs/federation'

export default defineConfig({
  // workspace link 开发态：vue-router 双物理副本防护（dedupe 强制单实例）
  resolve: { dedupe: ['vue', 'vue-router'] },
  // vue-router 不进预构建：预构建副本会内联本地 vue，与 shared singleton 协商出的
  // vue 形成双实例，路由 provide/inject 断链（DEV-004 同类风险，桥接轮实测复现）。
  // exclude 后走源码，其 vue 导入被插件 dev 改写到 shared 门面，全链单实例。
  optimizeDeps: { exclude: ['vue-router'] },
  plugins: [
    vue(),
    federation({
      name: 'remote-a',
      filename: 'fulgurjs-remoteEntry.js',
      exposes: {
        './Button': './src/exposes/Button.vue',
        './StyledCard': './src/exposes/StyledCard.vue',
        './VueCheck': './src/exposes/VueCheck.vue',
        './utils': './src/exposes/utils.ts',
        './StaticDep': './src/exposes/StaticDep.vue',
        './static-dep-second': './src/exposes/static-dep-second.ts',
        './counter': './src/exposes/counter.ts',
        // 6.1.0 globalComponents：依赖全局注册组件的远程表单（setup 声明注册表）
        './FormGlobal': './src/exposes/FormGlobal.vue',
        // 6.17.4+ renderErrorComponent: true 浏览器 E2E 回归（首次渲染抛错，重试恢复）
        './BrokenRender': './src/exposes/BrokenRender.vue',
        // 5.3.0 桥接：Vue 子应用契约 + 故障注入 expose（BN01/BN02）
        './bridge': './src/bridge.ts',
        './bridge-routed': './src/bridge-routed.ts',
        './bridge-broken': './src/bridge-broken.ts',
        './bridge-mount-fail': './src/bridge-mount-fail.ts',
        './bridge-unmount-fail': './src/bridge-unmount-fail.ts',
        './app-unified': './src/exposes/app-unified.ts',
      },
      setup: './src/setup.ts',
      shared: {
        vue: { singleton: true, requiredVersion: '^3.4.0' },
        pinia: { singleton: true },
      },
    }),
  ],
})
