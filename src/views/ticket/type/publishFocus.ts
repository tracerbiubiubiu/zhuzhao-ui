/**
 * 发布流程规则弹框的异步焦点衔接（纯逻辑——页面与单测共用）
 *
 * 浏览器基线实证（390×844）：提交回包后当前按钮被禁用或随视图替换，焦点落回
 * BODY，Tab 随之漏进背景导航。此处只补「回包安定且焦点已丢失（BODY/空）」时的认焦：
 * - Tab 循环与 Esc 关闭后还焦原行「发布规则」仍由 el-dialog 内置 focus-trap 负责——
 *   不新写 trap、不加全局键监听、不改公共弹框组件；
 * - 弹框已关闭（visible=false）或焦点已被持住（框内已定位、他框持有）一律不动，
 *   不抢焦已关闭或已切换目标的弹框；
 * - 只做状态→主控件的决策与认焦，不改 409/10006、权限与确认/回执/重试协议
 *   （definitionPublication 不变）。
 */

export type PublishFocusKey = 'close' | 'rePreview' | 'confirm' | 'warnings'

/** definitionPublication reactive state 的结构视图（宽度最小耦合，便于单测合成）。 */
export interface PublishFocusStateView {
  visible: boolean
  planning: boolean
  saving: boolean
  warningsAccepted: boolean
  uncertain: boolean
  error: string
  plan: { errors: unknown[]; warnings: unknown[] } | null
  receipt: unknown
}

export type PublishFocusElements = Record<PublishFocusKey, unknown>

interface Focusable {
  focus: () => void
}

interface ElementLike {
  focus?: unknown
  contains?: (node: unknown) => boolean
  isConnected?: boolean
  disabled?: unknown
  $el?: unknown
  parentElement?: ElementLike | null
}

interface BoundaryEvent {
  key?: string
  shiftKey?: boolean
  altKey?: boolean
  ctrlKey?: boolean
  metaKey?: boolean
  defaultPrevented?: boolean
  preventDefault?: () => void
}

interface BoundaryContainer extends ElementLike {
  addEventListener?: (type: string, handler: (event: BoundaryEvent) => void) => void
  removeEventListener?: (type: string, handler: (event: BoundaryEvent) => void) => void
  querySelectorAll?: (selector: string) => Iterable<ElementLike>
  tabIndex?: number
  hidden?: boolean
  type?: string
}

/** 回包安定后弹框应接焦的主控件；planning 在途返回 null（不在加载中迁移焦点）。 */
export function primaryAfterSettle(state: PublishFocusStateView): PublishFocusKey | null {
  if (!state.visible) return null
  if (state.receipt) return 'close'
  if (state.planning) return null
  if (state.uncertain) return 'confirm'
  if (state.error) return 'rePreview'
  if (state.plan) {
    if (state.plan.errors.length) return 'rePreview'
    if (state.plan.warnings.length && !state.warningsAccepted) return 'warnings'
    return 'confirm'
  }
  return 'close'
}

/** 组件实例统一解析出可 focus 节点：el-button 取 $el，el-checkbox 取内层 input；禁用节点不算。 */
export function firstFocusable(inst: unknown): Focusable | null {
  const el = (inst as { $el?: unknown } | null)?.$el ?? inst
  if (!el || typeof el !== 'object') return null
  const querySelector = (el as { querySelector?: (selector: string) => unknown }).querySelector
  const inner = typeof querySelector === 'function' ? querySelector.call(el, 'input,button') : null
  for (const candidate of [inner, el]) {
    if (!candidate || typeof (candidate as Focusable).focus !== 'function') continue
    // disabled 元素的 focus() 是空转，不得据此宣称已转焦。
    if ((candidate as ElementLike).disabled === true) continue
    return candidate as Focusable
  }
  return null
}

/** ElDialog 已暴露 dialogContentRef——其根元素即 .el-dialog（tabindex=-1 的真实 trap 容器）。 */
export function trapContainerOf(dialogInstance: unknown): ElementLike | null {
  // expose 代理对已存在的键返回裸值——dialogContentRef 是模板 ref，须先解 .value。
  const exposed = (dialogInstance as { dialogContentRef?: unknown } | null)?.dialogContentRef
  const content = (exposed as { value?: unknown } | null)?.value ?? exposed
  const root = (content as { $el?: unknown } | null)?.$el
  return root && typeof root === 'object' ? (root as ElementLike) : null
}

/** 当前焦点持有者；node 测试环境无 document 返回 null（视为已丢失）。 */
export function currentFocusOwner(): unknown {
  if (typeof document === 'undefined') return null
  return (document as { activeElement?: unknown }).activeElement ?? null
}

function isBodyLike(node: unknown): boolean {
  return typeof document !== 'undefined' && node === (document as { body?: unknown }).body
}

/** 原焦点持有者是否确因本动作失焦：已被移除（v-if 翻转）或已被禁用（loading/disabled）。 */
export function isActionLostFocus(node: unknown): boolean {
  const el = node as ElementLike | null
  if (!el || typeof el !== 'object') return false
  if (el.isConnected === false) return true
  return el.disabled === true
}

/** patch 前归属确认：owner 此刻必须已在本弹框 trap 容器内（旧按钮仍在树上）。 */
export function holdFocusBelongs(container: unknown, owner: unknown): boolean {
  const root = container as ElementLike | null
  if (!root || typeof root.contains !== 'function' || !owner) return false
  return !!root.contains(owner)
}

/**
 * patch 后复核并接管：同一可见、仍在途的弹框（触发的 busy 态仍为 true），
 * 原持有者确因本动作被禁用或移除（v-if 移除后已 detached，不再查 contains——
 * 归属已在 patch 前确认，容器同一性由调用方复核），且当前无人接焦
 * （BODY/空/仍停在原持有者）才把焦点交给容器（tabindex=-1）——等待期
 * Tab/Shift+Tab 事件经容器委托监听由组件 focus-trap 处理，不漏背景。
 * caller 持有的外部焦点（含其他弹框）一律不接受。返回是否接管。
 */
export function holdFocusWhileBusy(
  state: PublishFocusStateView,
  busy: 'saving' | 'planning',
  container: unknown,
  owner: unknown,
  current: unknown,
): boolean {
  if (!state.visible || state[busy] !== true) return false
  const root = container as ElementLike | null
  if (!root || typeof root.focus !== 'function') return false
  if (!isActionLostFocus(owner)) return false
  if (current && !isBodyLike(current) && current !== owner) return false
  root.focus()
  return true
}

// ─── 页面局部 Tab 边界（EP 非键盘焦点原因不回绕的补位，规则与其 getEdges 一致）───

function isShownWithin(node: ElementLike, container: ElementLike): boolean {
  const styleOf = typeof window !== 'undefined' ? window.getComputedStyle : null
  let cur: ElementLike | null = node
  while (cur && cur !== container) {
    if (styleOf) {
      const style = styleOf.call(window, cur as Element)
      if (style.display === 'none' || style.visibility === 'hidden') return false
    }
    cur = (cur as { parentElement?: ElementLike | null }).parentElement ?? null
  }
  return true
}

/** 与 EP obtainAllFocusableElements 同规则的框内可聚焦节点（enabled、非隐藏、tabIndex≥0 或当前持有者）。 */
function collectTabbables(container: BoundaryContainer, active: unknown): ElementLike[] {
  const nodes = Array.from(container.querySelectorAll?.('*') ?? [])
  return nodes.filter((node) => {
    if ((node as { disabled?: unknown }).disabled === true) return false
    if ((node as { tagName?: string }).tagName === 'INPUT' && (node as { type?: string }).type === 'hidden') return false
    if ((node as { hidden?: boolean }).hidden === true) return false
    const tabIndex = (node as { tabIndex?: number }).tabIndex
    if (!(tabIndex !== undefined && tabIndex >= 0) && node !== active) return false
    return isShownWithin(node, container)
  })
}

/**
 * Tab 边界回绕目标（规则同 EP trap 的边缘回绕）：
 * - 正向在末位（或容器）→ 首位；反向在首位（或容器）→ 末位；
 * - 中间元素不回绕（浏览器自然序仍在框内）；
 * - 焦点序为空（在途全禁用）→ 容器自身（把 Tab 留在框内）。
 */
export function tabWrapTarget(container: BoundaryContainer | ElementLike | null, active: unknown, shift: boolean): ElementLike | null {
  if (!container) return null
  const nodes = collectTabbables(container as BoundaryContainer, active)
  if (!nodes.length) return container as ElementLike
  const first = nodes[0]
  const last = nodes[nodes.length - 1]
  if (shift) return active === first || active === container ? last : null
  return active === last || active === container ? first : null
}

export interface PublishTabBoundaryHandle {
  detach: () => void
}

/**
 * 在本弹框 trap 容器上挂页面局部 Tab 边界：EP trap 在 focusReason=pointer（鼠标开框、
 * 程序化认焦后用户首次按键）时会被 dialog 的 focusout-prevented 处理拦截而不回绕，
 * 边缘 Tab 随浏览器默认序漏出弹框落 BODY。此处只在 EP 未处理（keydown 未被
 * preventDefault）时补位回绕；EP 以 keyboard 原因自行回绕时不重复动作。
 * 监听仅挂在弹框自身容器上，随容器卸载，非全局监听。
 */
export function attachTabBoundary(
  container: BoundaryContainer | ElementLike | null,
  options?: { getOwner?: () => unknown },
): PublishTabBoundaryHandle | null {
  const target = container as BoundaryContainer | null
  if (!target || typeof target.addEventListener !== 'function' || typeof target.removeEventListener !== 'function') return null
  const getOwner = options?.getOwner ?? currentFocusOwner
  const onKeydown = (event: BoundaryEvent) => {
    if (!event || event.key !== 'Tab' || event.altKey || event.ctrlKey || event.metaKey) return
    if (event.defaultPrevented) return
    const wrapTo = tabWrapTarget(target, getOwner(), !!event.shiftKey)
    if (!wrapTo) return
    event.preventDefault?.()
    if (typeof wrapTo.focus === 'function') wrapTo.focus()
  }
  // DOM 方法必须以容器为 this 调用——解构裸调用会把监听错挂（this=undefined）。
  const detach = target.removeEventListener.bind(target)
  target.addEventListener('keydown', onKeydown)
  return { detach: () => detach('keydown', onKeydown) }
}

/**
 * 认焦：仅在「弹框仍处于该状态、且焦点已丢失（BODY/空）或停在我们等待期放入的
 * trap 容器上」时把焦点交给该态主控件。用户在框内定位的其他有效焦点保留不动，
 * 他框持有（非 BODY 的具体节点）不迁移——不抢焦已关闭或已切换目标的弹框。
 * 主控件 ref 缺失或禁用（firstFocusable 拒绝）不算已转焦。返回实际认焦的控件键，
 * 未认焦返回 null。
 */
export function claimDialogFocus(
  state: PublishFocusStateView,
  els: PublishFocusElements,
  current: unknown,
  container?: unknown,
): PublishFocusKey | null {
  const key = primaryAfterSettle(state)
  if (!key) return null
  const root = container as ElementLike | null
  const reclaimable = current == null || isBodyLike(current) || (root != null && current === root)
  if (!reclaimable) return null
  const target = firstFocusable(els[key])
  if (!target) return null
  target.focus()
  return key
}
