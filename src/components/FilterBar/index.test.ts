import { expect, it } from 'vitest'
import { createSSRApp, h, type VNode } from 'vue'
import { renderToString } from 'vue/server-renderer'
import { transformSync } from 'esbuild'
import { compileScript, compileTemplate, parse } from 'vue/compiler-sfc'
import * as vue from 'vue'
import source from './index.vue?raw'

// harness（renderPage）无当前渲染实例，无法执行含 <slot/> 的模板；
// 这里用 SSR 起真实组件实例跑 FilterBar 自身模板——useId/渲染槽均走真实路径。
// SSR 不触发 onMounted 计数：首渲取 bindings、置计数后复用同组 bindings 再渲。
async function renderBar(slot: Record<string, () => VNode[]>): Promise<string> {
  const descriptor = parse(source).descriptor
  const script = compileScript(descriptor, { id: 'filter-bar-ssr', genDefaultAs: 'filterBar' })
  const template = compileTemplate({ source: descriptor.template!.content, filename: 'filter-bar.vue', id: 'filter-bar-ssr', compilerOptions: { bindingMetadata: script.bindings } })
  const { code: tpl } = transformSync(template.code, { loader: 'ts', format: 'cjs' })
  const { code: setupCode } = transformSync(script.content, { loader: 'ts', format: 'cjs' })
  const compiledRender = new Function('require', 'module', `${tpl}\nreturn render`)(requireShim, { exports: {} })
  const compiled = new Function('require', `${setupCode}\nreturn filterBar`)(requireShim)
  let bindings: Record<string, { value?: unknown }> | undefined
  const App = {
    props: ['visible'],
    setup(props: unknown, ctx: unknown) {
      bindings ??= compiled.setup(props, ctx) as Record<string, { value?: unknown }>
      return bindings
    },
    render: compiledRender as never,
  }
  await renderToString(createSSRApp({ render: () => h(App, { visible: 1 }, slot) }))
  bindings!.itemCount!.value = 3
  return renderToString(createSSRApp({ render: () => h(App, { visible: 1 }, slot) }))
}

function requireShim(name: string) {
  if (name === 'vue') return vue
  if (name === 'element-plus') return {
    ElButton: { setup(_props: unknown, { slots, attrs }: { slots: Record<string, (() => VNode[]) | undefined>; attrs: object }) { return () => h('button', attrs, slots.default?.()) } },
  }
  throw new Error(`缺少显式测试依赖：${name}`)
}

it('收起切换钮默认接线与无障碍属性：aria-expanded/aria-controls 指向筛选栏本体', async () => {
  const slot = { default: () => [h('div'), h('div'), h('div', { 'data-ignore': 'true' })] }
  const html = await renderBar(slot)
  // 切换钮收起态：aria-expanded=false，且 aria-controls 指向筛选栏本体 id（useId 真实生成）
  expect(html).toContain('aria-expanded="false"')
  const id = /id="(v-[^"]+)"/.exec(html)?.[1]
  expect(id).toBeTruthy()
  expect(html).toContain(`aria-controls="${id}"`)
  expect(html).toContain('>展开</button>')
})
