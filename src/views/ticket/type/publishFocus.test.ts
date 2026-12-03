import { afterEach, describe, expect, it, vi } from 'vitest'
import {
  attachTabBoundary, claimDialogFocus, currentFocusOwner, firstFocusable, holdFocusBelongs, holdFocusWhileBusy,
  isActionLostFocus, primaryAfterSettle, tabWrapTarget, trapContainerOf, type PublishFocusStateView,
} from './publishFocus'

const state = (overrides: Partial<PublishFocusStateView>): PublishFocusStateView => ({
  visible: true, planning: false, saving: false, warningsAccepted: false, uncertain: false,
  error: '', plan: null, receipt: null, ...overrides,
})

describe('发布弹框异步安定后的主控件决策', () => {
  it('三态各归其主：拒绝→重新预览、就绪→确认、成功→关闭', () => {
    expect(primaryAfterSettle(state({ error: '发布被拒绝', plan: null }))).toBe('rePreview')
    expect(primaryAfterSettle(state({ plan: { errors: [], warnings: [] } }))).toBe('confirm')
    expect(primaryAfterSettle(state({ receipt: {}, plan: { errors: [], warnings: [] } }))).toBe('close')
  })

  it('在途与分支态不迁移或让位：planning→null、告警未确认→复核框、待核实→重试确认', () => {
    expect(primaryAfterSettle(state({ planning: true }))).toBeNull()
    expect(primaryAfterSettle(state({ plan: { errors: [], warnings: [{}] } }))).toBe('warnings')
    expect(primaryAfterSettle(state({ plan: { errors: [], warnings: [{}] }, warningsAccepted: true }))).toBe('confirm')
    expect(primaryAfterSettle(state({ uncertain: true, error: '结果待核实', plan: { errors: [], warnings: [] } }))).toBe('confirm')
    expect(primaryAfterSettle(state({ plan: { errors: ['合成错误'], warnings: [] } }))).toBe('rePreview')
    expect(primaryAfterSettle(state({ error: '未读取到草稿修订', plan: null }))).toBe('rePreview')
  })

  it('弹框已关闭或不可见一律不认领', () => {
    expect(primaryAfterSettle(state({ visible: false, error: '发布被拒绝' }))).toBeNull()
    expect(primaryAfterSettle(state({ visible: false, receipt: {} }))).toBeNull()
  })

  it('成功态优先于残留错误，焦点只服务当前视图', () => {
    expect(primaryAfterSettle(state({ receipt: {}, error: '合成残留', plan: null }))).toBe('close')
  })
})

describe('可聚焦节点解析', () => {
  it('el-button 组件实例取 $el，原生对象自用，checkbox 取内层 input', () => {
    const button = { focus: vi.fn() }
    expect(firstFocusable({ $el: button })).toBe(button)
    expect(firstFocusable(button)).toBe(button)
    const input = { focus: vi.fn() }
    const checkbox = { $el: { querySelector: (selector: string) => (selector === 'input,button' ? input : null) } }
    expect(firstFocusable(checkbox)).toBe(input)
  })

  it('无可聚焦节点与空入参返回 null', () => {
    expect(firstFocusable(null)).toBeNull()
    expect(firstFocusable(undefined)).toBeNull()
    expect(firstFocusable({})).toBeNull()
    expect(firstFocusable({ $el: null })).toBeNull()
    expect(firstFocusable('text')).toBeNull()
  })

  it('禁用节点不作为可聚焦目标（不以 focus 调用作为已转焦依据）', () => {
    expect(firstFocusable({ $el: { disabled: true, focus: vi.fn() } })).toBeNull()
    expect(firstFocusable({ disabled: true, focus: vi.fn() })).toBeNull()
    expect(firstFocusable({ $el: { disabled: false, focus: vi.fn() } })).not.toBeNull()
  })
})

describe('trap 容器解析与动作失焦判定', () => {
  it('从 ElDialog 已暴露的 dialogContentRef 解析根元素，缺失即 null', () => {
    const root = { focus: vi.fn() }
    expect(trapContainerOf({ dialogContentRef: { $el: root } })).toBe(root)
    // expose 代理不解除已暴露的 ref——真实形态是 { dialogContentRef: ref(value=组件实例) }
    expect(trapContainerOf({ dialogContentRef: { value: { $el: root } } })).toBe(root)
    expect(trapContainerOf({ dialogContentRef: { value: null } })).toBeNull()
    expect(trapContainerOf({ dialogContentRef: null })).toBeNull()
    expect(trapContainerOf({})).toBeNull()
    expect(trapContainerOf(null)).toBeNull()
  })

  it('动作失焦=原持有者被移除或禁用；仍连接且可用不算', () => {
    expect(isActionLostFocus({ isConnected: false })).toBe(true)
    expect(isActionLostFocus({ isConnected: true, disabled: true })).toBe(true)
    expect(isActionLostFocus({ isConnected: true, disabled: false })).toBe(false)
    expect(isActionLostFocus({ disabled: false })).toBe(false)
    expect(isActionLostFocus(null)).toBe(false)
    expect(isActionLostFocus('text')).toBe(false)
  })
})

describe('等待期保焦：patch 前归属、patch 后复核（容器 tabindex=-1）', () => {
  function withBody(shim: unknown, fn: () => void) {
    Object.defineProperty(globalThis, 'document', { value: shim, configurable: true, writable: true })
    try {
      fn()
    } finally {
      delete (globalThis as { document?: unknown }).document
    }
  }

  it('归属确认只在 DOM 更新前有效：attached 时 contains=true，detached 后不再属于容器', () => {
    let attached = true
    const owner = { isConnected: true, disabled: false }
    const root = { contains: (n: unknown) => attached && n === owner, focus: vi.fn() }
    expect(holdFocusBelongs(root, owner)).toBe(true)
    attached = false
    owner.isConnected = false
    expect(holdFocusBelongs(root, owner)).toBe(false)
    expect(holdFocusBelongs(null, owner)).toBe(false)
    expect(holdFocusBelongs({ focus: vi.fn() }, owner)).toBe(false)
    expect(holdFocusBelongs(root, null)).toBe(false)
  })

  it('真实移除次序：patch 前 belongs=true；patch 后 detached+BODY，仍按移除形态接管', () => {
    let attached = true
    const owner = { isConnected: true, disabled: false }
    const body = { tag: 'body' }
    const root = { focus: vi.fn(), contains: (n: unknown) => attached && n === owner }
    expect(holdFocusBelongs(root, owner)).toBe(true)
    attached = false
    owner.isConnected = false
    withBody({ activeElement: null, body }, () => {
      expect(holdFocusWhileBusy(state({ planning: true }), 'planning', root, owner, body)).toBe(true)
      expect(root.focus).toHaveBeenCalledOnce()
    })
  })

  it('确认按钮禁用正例：disabled 形态接管到容器', () => {
    const owner = { isConnected: true, disabled: true }
    const root = { focus: vi.fn(), contains: () => true }
    expect(holdFocusWhileBusy(state({ saving: true }), 'saving', root, owner, null)).toBe(true)
    expect(root.focus).toHaveBeenCalledOnce()
  })

  it('已关闭、该在途态已结束或触发态不匹配都不接管', () => {
    const owner = { isConnected: false }
    const root = { focus: vi.fn(), contains: () => true }
    expect(holdFocusWhileBusy(state({ visible: false, planning: true }), 'planning', root, owner, null)).toBe(false)
    expect(holdFocusWhileBusy(state({ planning: false }), 'planning', root, owner, null)).toBe(false)
    expect(holdFocusWhileBusy(state({ saving: true }), 'planning', root, owner, null)).toBe(false)
    expect(holdFocusWhileBusy(state({ planning: true }), 'saving', root, owner, null)).toBe(false)
    expect(root.focus).not.toHaveBeenCalled()
    expect(holdFocusWhileBusy(state({ planning: true }), 'planning', root, owner, null)).toBe(true)
    expect(root.focus).toHaveBeenCalledOnce()
  })

  it('他处持焦（外部弹框等非 BODY 节点）不接受，BODY 与原持有者可接受', () => {
    const owner = { isConnected: true, disabled: true }
    const root = { focus: vi.fn(), contains: () => true }
    const external = { id: 'other-dialog-button' }
    expect(holdFocusWhileBusy(state({ saving: true }), 'saving', root, owner, external)).toBe(false)
    expect(root.focus).not.toHaveBeenCalled()
    expect(holdFocusWhileBusy(state({ saving: true }), 'saving', root, owner, owner)).toBe(true)
    expect(root.focus).toHaveBeenCalledOnce()
  })

  it('原焦点未失焦或容器缺失不接管', () => {
    const owner = { isConnected: true, disabled: false }
    const root = { focus: vi.fn(), contains: () => true }
    expect(holdFocusWhileBusy(state({ saving: true }), 'saving', root, owner, null)).toBe(false)
    expect(holdFocusWhileBusy(state({ saving: true }), 'saving', null, owner, null)).toBe(false)
    expect(holdFocusWhileBusy(state({ saving: true }), 'saving', { contains: () => true }, owner, null)).toBe(false)
    expect(root.focus).not.toHaveBeenCalled()
  })
})

describe('页面局部 Tab 边界（EP 非键盘焦点原因不回绕的补位）', () => {
  function makeNode(text: string, extra: Record<string, unknown> = {}) {
    return { tagName: 'BUTTON', className: 'el-button', textContent: text, tabIndex: 0, disabled: false, focus: vi.fn(), ...extra }
  }
  function makeContainer(nodes: ReturnType<typeof makeNode>[]) {
    return {
      tagName: 'DIV', className: 'el-dialog', tabIndex: -1,
      querySelectorAll: (selector: string) => (selector === '*' ? nodes : []),
      addEventListener: vi.fn(), removeEventListener: vi.fn(),
    }
  }

  it('末位 Tab 回绕首位、首位 Shift+Tab 回绕末位', () => {
    const first = makeNode('关闭')
    const last = makeNode('确认发布')
    const root = makeContainer([first, last])
    expect(tabWrapTarget(root, last, false)).toBe(first)
    expect(tabWrapTarget(root, first, true)).toBe(last)
    expect(tabWrapTarget(root, first, false)).toBeNull()
    expect(tabWrapTarget(root, last, true)).toBeNull()
  })

  it('中间元素不回绕（浏览器自然序仍在框内），禁用与隐藏输入不计入', () => {
    const first = makeNode('关闭')
    const disabledMid = makeNode('确认发布', { disabled: true })
    const hiddenInput = makeNode('x', { tagName: 'INPUT', type: 'hidden', tabIndex: 0 })
    const last = makeNode('重新预览')
    const root = makeContainer([first, disabledMid, hiddenInput, last])
    expect(tabWrapTarget(root, first, false)).toBeNull()
    expect(tabWrapTarget(root, last, true)).toBeNull()
    expect(tabWrapTarget(root, last, false)).toBe(first)
    expect(tabWrapTarget(root, first, true)).toBe(last)
  })

  it('空焦点序（在途全禁用）回容器自身，正反方向一致', () => {
    const root = makeContainer([])
    expect(tabWrapTarget(root, root, false)).toBe(root)
    expect(tabWrapTarget(root, root, true)).toBe(root)
  })

  it('容器监听：末位 Tab preventDefault 并回绕首位；EP 已回绕（defaultPrevented）时不重复', () => {
    const first = makeNode('关闭')
    const last = makeNode('确认发布')
    const container = makeContainer([first, last])
    const handle = attachTabBoundary(container, { getOwner: () => last })
    expect(handle).not.toBeNull()
    expect(container.addEventListener).toHaveBeenCalledWith('keydown', expect.any(Function))
    const handler = container.addEventListener.mock.calls.find(([type]) => type === 'keydown')![1] as (e: unknown) => void
    const leakEvent = { key: 'Tab', shiftKey: false, defaultPrevented: false, preventDefault: vi.fn() }
    handler(leakEvent)
    expect(leakEvent.preventDefault).toHaveBeenCalledOnce()
    expect(first.focus).toHaveBeenCalledOnce()
    expect(last.focus).not.toHaveBeenCalled()
    first.focus.mockClear()
    const wrappedEvent = { key: 'Tab', shiftKey: false, defaultPrevented: true, preventDefault: vi.fn() }
    handler(wrappedEvent)
    expect(wrappedEvent.preventDefault).not.toHaveBeenCalled()
    expect(first.focus).not.toHaveBeenCalled()
    handle!.detach()
    expect(container.removeEventListener).toHaveBeenCalledWith('keydown', handler)
  })

  it('监听以容器为 this 挂载与卸载（DOM 方法 this 守卫）', () => {
    const first = makeNode('关闭')
    const last = makeNode('确认发布')
    const container = makeContainer([first, last])
    const thisLog: unknown[] = []
    const origAE = container.addEventListener
    const origRE = container.removeEventListener
    container.addEventListener = vi.fn(function (this: unknown, type: string, handler: (e: unknown) => void) {
      thisLog.push(this)
      origAE.call(container, type, handler)
    })
    container.removeEventListener = vi.fn(function (this: unknown, type: string, handler: (e: unknown) => void) {
      thisLog.push(this)
      origRE.call(container, type, handler)
    })
    const handle = attachTabBoundary(container)!
    handle.detach()
    expect(container.addEventListener).toHaveBeenCalled()
    expect(container.removeEventListener).toHaveBeenCalled()
    expect(thisLog.length).toBe(2)
    expect(thisLog.every((t) => t === container), 'attach/detach 的 this 必须是容器本身').toBe(true)
  })

  it('修饰键与非 Tab 键忽略；无 addEventListener 的容器拒绝挂载', () => {
    const first = makeNode('关闭')
    const last = makeNode('确认发布')
    const container = makeContainer([first, last])
    const handle = attachTabBoundary(container, { getOwner: () => last })!
    const handler = container.addEventListener.mock.calls.find(([type]) => type === 'keydown')![1] as (e: unknown) => void
    for (const bad of [
      { key: 'Escape', shiftKey: false, defaultPrevented: false, preventDefault: vi.fn() },
      { key: 'Tab', shiftKey: false, altKey: true, defaultPrevented: false, preventDefault: vi.fn() },
    ]) {
      handler(bad)
      expect(bad.preventDefault).not.toHaveBeenCalled()
    }
    handle!.detach()
    expect(attachTabBoundary(null)).toBeNull()
    expect(attachTabBoundary({ focus: vi.fn() })).toBeNull()
    void last
  })
})

describe('回包认焦的容器与退化语义', () => {
  const els = {
    close: { focus: vi.fn() }, rePreview: { focus: vi.fn() },
    confirm: { focus: vi.fn() }, warnings: { focus: vi.fn() },
  }

  afterEach(() => {
    Object.values(els).forEach((el) => el.focus.mockClear())
  })

  it('焦点在我们放入的 trap 容器上时同样交给该态主控件', () => {
    const root = { focus: vi.fn() }
    expect(claimDialogFocus(state({ plan: { errors: [], warnings: [] } }), els, root, root)).toBe('confirm')
    expect(els.confirm.focus).toHaveBeenCalledOnce()
    expect(claimDialogFocus(state({ error: '拒绝' }), els, root, root)).toBe('rePreview')
    expect(els.rePreview.focus).toHaveBeenCalledOnce()
  })

  it('用户已在框内定位其他有效焦点时保留不迁移', () => {
    const positioned = { focus: vi.fn() }
    const root = { focus: vi.fn(), contains: () => true }
    expect(claimDialogFocus(state({ plan: { errors: [], warnings: [] } }), els, positioned, root)).toBeNull()
    expect(els.confirm.focus).not.toHaveBeenCalled()
  })

  it('主控件禁用或 ref 缺失：不认领、不调用 focus', () => {
    const disabledBtn = { disabled: true, focus: vi.fn() }
    expect(claimDialogFocus(state({ error: '拒绝' }), { close: null, rePreview: disabledBtn, confirm: null, warnings: null }, null, null)).toBeNull()
    expect(disabledBtn.focus).not.toHaveBeenCalled()
    const inst = { $el: { disabled: true, focus: vi.fn() } }
    expect(claimDialogFocus(state({ error: '拒绝' }), { close: null, rePreview: inst, confirm: null, warnings: null }, null, null)).toBeNull()
    expect(inst.$el.focus).not.toHaveBeenCalled()
  })

  it('容器缺省（undefined/null）保持 BODY/空语义，退化可用', () => {
    expect(claimDialogFocus(state({ receipt: {} }), els, null)).toBe('close')
    expect(els.close.focus).toHaveBeenCalledOnce()
    expect(claimDialogFocus(state({ plan: { errors: [], warnings: [] } }), els, { focus: vi.fn() })).toBeNull()
  })
})

describe('认焦守卫', () => {
  const els = {
    close: { focus: vi.fn() }, rePreview: { focus: vi.fn() },
    confirm: { focus: vi.fn() }, warnings: { focus: vi.fn() },
  }

  afterEach(() => {
    Object.values(els).forEach((el) => el.focus.mockClear())
  })

  it('焦点已丢失（null/BODY）才认领该态主控件', () => {
    const rejected = state({ error: '发布被拒绝', plan: null })
    expect(claimDialogFocus(rejected, els, null)).toBe('rePreview')
    expect(els.rePreview.focus).toHaveBeenCalledOnce()
    expect(claimDialogFocus(state({ receipt: {} }), els, null)).toBe('close')
    expect(els.close.focus).toHaveBeenCalledOnce()
    expect(claimDialogFocus(state({ plan: { errors: [], warnings: [] } }), els, null)).toBe('confirm')
    expect(els.confirm.focus).toHaveBeenCalledOnce()
    expect(claimDialogFocus(state({ plan: { errors: [], warnings: [{}] } }), els, null)).toBe('warnings')
    expect(els.warnings.focus).toHaveBeenCalledOnce()
  })

  it('焦点已被持住（框内定位或他框持有）一律不迁移', () => {
    const holder = { focus: vi.fn() }
    expect(claimDialogFocus(state({ plan: { errors: [], warnings: [] } }), els, holder)).toBeNull()
    expect(claimDialogFocus(state({ error: '拒绝' }), els, { focus: vi.fn() })).toBeNull()
    expect(els.confirm.focus).not.toHaveBeenCalled()
    expect(els.rePreview.focus).not.toHaveBeenCalled()
  })

  it('弹框关闭或主控件缺失时不认领、不抛错', () => {
    expect(claimDialogFocus(state({ visible: false, error: '拒绝' }), els, null)).toBeNull()
    const missing = { close: null, rePreview: null, confirm: null, warnings: null }
    expect(claimDialogFocus(state({ error: '拒绝' }), missing, null)).toBeNull()
    expect(claimDialogFocus(state({ planning: true }), els, null)).toBeNull()
  })

  it('document BODY 视为焦点已丢失，activeElement 原样交守卫', () => {
    const body = { tag: 'body' }
    const active = { focus: vi.fn() }
    const shim = { activeElement: active as unknown, body }
    Object.defineProperty(globalThis, 'document', { value: shim, configurable: true, writable: true })
    try {
      expect(currentFocusOwner()).toBe(active)
      expect(claimDialogFocus(state({ error: '拒绝' }), els, body)).toBe('rePreview')
      expect(els.rePreview.focus).toHaveBeenCalledOnce()
      expect(claimDialogFocus(state({ error: '拒绝' }), els, active)).toBeNull()
    } finally {
      delete (globalThis as { document?: unknown }).document
    }
  })

  it('无 document 的 node 测试环境视为焦点已丢失', () => {
    expect(currentFocusOwner()).toBeNull()
    expect(claimDialogFocus(state({ receipt: {} }), els, null)).toBe('close')
  })
})
