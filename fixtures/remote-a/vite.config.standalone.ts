import { defineConfig } from 'vite'
import vue from '@vitejs/plugin-vue'
import { federation } from '@fulgurjs/federation'

// 容错专项用的独立实例：与主 remote-a 同源码，但容器名不同（5199 端口）；
// 独立 cacheDir 避免覆写主实例（5101）已预构建的 node_modules/.vite 依赖缓存
export default defineConfig({
  cacheDir: 'node_modules/.vite-standalone',
  plugins: [
    vue(),
    federation({
      name: 'remote-a-sa',
      filename: 'fulgurjs-remoteEntry.js',
      exposes: {
        './Button': './src/exposes/Button.vue',
        './utils': './src/exposes/utils.ts',
      },
      shared: {
        vue: { singleton: true, requiredVersion: '^3.4.0' },
      },
    }),
  ],
})
