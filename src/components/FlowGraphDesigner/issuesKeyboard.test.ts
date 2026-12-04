import * as elementPlus from 'element-plus'
import * as vue from 'vue'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { findNode, renderPage, setupPage, settle } from '@/test/sfcHarness'
import * as layout from './layout'
import * as lint from './lint'
import * as contract from './contract'
import * as mapper from './mapper'
import * as graphTypes from './types'
import * as locateView from './locateView'
import { panDeltaIntoView, visibleSlice } from './locateView'
import source from './index.vue?raw'

/**
 * 图检查问题列表键盘可达性定点回归（父版问题项为不可聚焦 div，连续 Tab 无法定位）：
 * - 有节点可定位的问题项必须是可聚焦、可键盘激活的按钮（Enter/Space），激活即真实定位对应节点；
 * - 无节点可定位的图级告警保持纯文本，不聚焦不误触；
 * - 弹层不传送出宿主弹框（teleported=false）——否则类型编辑弹框的焦点陷阱外永远 Tab 不到；
 * - 鼠标点击路径原样保留。真实 Tab 次序与视觉焦点由浏览器验收负责，本文件不宣称 DOM 实测。
 */
class LogicFlowStub {
  static latest: LogicFlowStub | undefined
  selected = ''
  focused = ''
  constructor(_opts: unknown) { LogicFlowStub.latest = this }
  register() {}
  on() {}
  resize() {}
  render() {}
  destroy() {}
  getGraphData() {
    return { nodes: [{ id: 'node-1', type: 'stateNode', x: 0, y: 0, text: '状态甲' }], edges: [] }
  }
  clearSelectElements() {}
  selectElementById(id: string) { this.selected = id }
  focusOn(id: string) { this.focused = id }
  getNodeModelById() { return undefined }
}

beforeEach(() => {
  vi.stubGlobal('ResizeObserver', class { observe() {} unobserve() {} disconnect() {} })
})

function issueFixture() {
  const libs: Record<string, unknown> = {
    vue: { ...vue, onBeforeUnmount: () => {} },
    'element-plus': elementPlus,
    '@logicflow/core': LogicFlowStub,
    '@logicflow/core/lib/style/index.css': {},
    './nodes/stateNode': {},
    './layout': layout, './lint': lint, './contract': contract, './mapper': mapper, './types': graphTypes,
    './locateView': locateView,
  }
  const { page } = setupPage(source, libs, { typeCode: 'sample' })
  return page as any
}

function issueItems(page: unknown) {
  const tree = renderPage(source, page)
  const popover = findNode(tree, (node: any) => node.type === elementPlus.ElPopover)
  expect(popover, '有告警时应渲染图检查弹出层').toBeDefined()
  const slots = ((popover as any).children ?? {}) as Record<string, unknown>
  const content = (typeof slots.default === 'function' ? (slots.default as () => unknown[])() : slots.default ?? []) as any[]
  const items: any[] = []
  const walk = (node: any) => {
    if (!node || typeof node !== 'object') return
    const cls = node.props?.class
    const name = Array.isArray(cls) ? cls[0] : typeof cls === 'string' ? cls.split(' ')[0] : ''
    if (node.type === 'div' && name === 'fg-issue') { items.push(node); return }
    if (Array.isArray(node.children)) node.children.forEach(walk)
  }
  content.forEach(walk)
  return { popover: popover as any, items }
}

describe('图检查问题列表的键盘可达性', () => {
  const issues = [
    { code: 'isolated', state: '状态甲', message: '状态「状态甲」没有任何入边，工单无法到达该状态' },
    { code: 'missing_start', message: '缺少起始态 open：新建工单默认为 open，图中无此状态则新单无法流转' },
  ]

  it('有节点可定位的问题项是可聚焦按钮：Enter/Space 激活即真实定位对应节点', () => {
    const page = issueFixture()
    page.issues.value = issues
    page.containerRef.value = {}
    const { popover, items } = issueItems(page)
    expect(popover.props.teleported, '弹层留在宿主弹框 DOM 内（焦点陷阱内可达）').toBe(false)
    expect(items.length).toBe(2)
    const targetable = items[0]
    expect(targetable.props.role).toBe('button')
    expect(targetable.props.tabindex).toBe(0)
    expect(typeof targetable.props.onClick).toBe('function')
    const keydowns = Array.isArray(targetable.props.onKeydown) ? targetable.props.onKeydown : [targetable.props.onKeydown]
    expect(keydowns.length).toBeGreaterThanOrEqual(2)
    for (const key of ['Enter', ' ']) {
      keydowns.forEach((handler: (e: unknown) => void) => handler({ key, preventDefault: vi.fn() }))
      const stub = LogicFlowStub.latest
      expect(stub, `${JSON.stringify(key)} 激活应触达画布实例`).toBeDefined()
      expect(stub!.selected, `${JSON.stringify(key)} 激活后选中对应节点`).toBe('node-1')
      expect(stub!.focused, `${JSON.stringify(key)} 激活后画布定位到对应节点`).toBe('node-1')
    }
  })

  it('无节点可定位的图级告警不触发定位；鼠标点击路径保留在有节点项', () => {
    const page = issueFixture()
    page.issues.value = issues
    page.containerRef.value = {}
    const { items } = issueItems(page)
    const plain = items[1]
    expect(plain.props.tabindex).toBeUndefined()
    expect(plain.props.role).toBeUndefined()
    // 点击/键盘处理器挂在所有项上（守卫在表达式内），无 state 的项调用后不得触发定位；
    // 先清掉上一用例留下的画布桩引用，避免静态 latest 残留误判
    LogicFlowStub.latest = undefined
    plain.props.onClick?.()
    const plainKeydowns = Array.isArray(plain.props.onKeydown) ? plain.props.onKeydown : plain.props.onKeydown ? [plain.props.onKeydown] : []
    plainKeydowns.forEach((handler: (e: unknown) => void) => handler({ key: 'Enter', preventDefault: vi.fn() }))
    expect(LogicFlowStub.latest, '图级告警不触发画布定位').toBeUndefined()
    items[0].props.onClick()
    const stub = LogicFlowStub.latest!
    expect(stub.selected, '鼠标点击仍定位节点').toBe('node-1')
    expect(stub.focused).toBe('node-1')
  })

  it('键盘激活定位后收起问题浮层并把焦点交还触发按钮（浮层盖标签）', async () => {
    const page = issueFixture()
    page.issues.value = issues
    page.containerRef.value = {}
    const hide = vi.fn()
    const focus = vi.fn()
    page.issuesPopperRef.value = { hide }
    page.lintBadgeRef.value = { $el: { focus } }
    const { items } = issueItems(page)
    const keydowns = Array.isArray(items[0].props.onKeydown) ? items[0].props.onKeydown : [items[0].props.onKeydown]
    keydowns.forEach((handler: (e: unknown) => void) => handler({ key: 'Enter', preventDefault: vi.fn() }))
    await settle()
    expect(hide, '激活后应收起浮层，使目标标签立即可辨').toHaveBeenCalledTimes(1)
    expect(focus, '焦点应交还图检查触发按钮（可见且键盘可续用）').toHaveBeenCalledTimes(1)
  })

  it('图检查通过时不再渲染弹出层', () => {
    const page = issueFixture()
    page.issues.value = []
    const tree = renderPage(source, page)
    expect(findNode(tree, (node: any) => node.type === elementPlus.ElPopover)).toBeUndefined()
  })
})

// 原生 200%（384×450 CSS px）下 focusOn 的落点可能落在被窗口
// 裁掉的画布段（实测节点中心 x=−106、与视口零交集）。定位后须把节点平移进「画布元素∩视口」
// 的可见切片；已完整可见（100% 常态）不平移。真实浏览器交集断言由验收探针负责。
describe('定位节点的可见切片平移', () => {
  const viewport = { width: 384, height: 450 }
  it('节点完整在切片内不平移；越界节点平移到切片中心', () => {
    const slice = { left: 0, top: 0, right: viewport.width, bottom: viewport.height }
    expect(panDeltaIntoView(slice, { left: 10, top: 10, right: 60, bottom: 60 })).toBeNull()
    const delta = panDeltaIntoView(slice, { left: -131, top: 100, right: -81, bottom: 150 })
    expect(delta).not.toBeNull()
    expect(delta!.dx).toBeCloseTo(viewport.width / 2 - (-106))
    expect(delta!.dy).toBeCloseTo(viewport.height / 2 - 125)
    expect(delta!.dx, '平移量须为正（节点在切片左侧外，向右拉回）').toBeGreaterThan(0)
  })
  it('画布元素完全出视口时无可视切片；部分相交取可见切片', () => {
    expect(visibleSlice({ left: 400, top: 0, right: 900, bottom: 400 }, viewport.width, viewport.height)).toBeNull()
    expect(visibleSlice({ left: -100, top: -10, right: 300, bottom: 400 }, viewport.width, viewport.height))
      .toEqual({ left: 0, top: 0, right: 300, bottom: 400 })
  })
})
