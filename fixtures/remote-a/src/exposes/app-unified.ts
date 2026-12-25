/**
 * 统一启动工厂 defineApplication 回归素材（独立打开 + 桥接嵌入共用同一份装配）。
 */
import { createApp, defineComponent, h, ref } from 'vue'
import { defineApplication } from '@fulgurjs/federation/vue'

export interface UnifiedAppProps {
  origin?: string
}

const UnifiedRoot = defineComponent({
  props: {
    mode: { type: String, required: true },
    origin: { type: String, default: '' },
  },
  setup(props) {
    const count = ref(0)
    return () =>
      h('div', { 'data-testid': 'unified-app-root' }, [
        h('p', { 'data-testid': 'unified-mode' }, `mode:${props.mode}`),
        h('p', { 'data-testid': 'unified-origin' }, `origin:${props.origin}`),
        h(
          'button',
          {
            'data-testid': 'unified-counter',
            type: 'button',
            onClick: () => { count.value++ },
          },
          `count:${count.value}`,
        ),
      ])
  },
})

export default defineApplication<UnifiedAppProps>((props, ctx) => {
  return createApp(UnifiedRoot, {
    mode: ctx.mode,
    origin: props.origin ?? '',
  })
})
