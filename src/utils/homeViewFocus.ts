/**
 * 首页两条键盘返回路径的焦点衔接（纯逻辑——403 页与首页共用）
 *
 * 实测缺陷：403「返回首页」Enter 到首页后活动元素落 BODY
 * （focus-visible=false，不可见不可续操作）；首页「我提交的任务」Enter 进入任务页
 * 再浏览器后退，焦点同样落 BODY。模式与 views/ticket/type/publishFocus 同款：
 * 只补「导航安定且焦点已丢失（BODY/空）」时的认焦，不做全局路由接管——
 *
 * - 路径一（403 → 首页）：点击「返回首页」时记录一次性认焦意图；首页挂载安定后
 *   把焦点交给页首标题（tabindex=-1，有可见 :focus 轮廓）。目标未就绪（异步渲染）
 *   时意图保留待重试；用户已主动持焦则意图作废不抢。
 * - 路径二（首页触发 → 浏览器后退）：激活触发控件时记录引用；后退经 router.afterEach
 *   的 history position 前后比较判定（浏览器后退与 router.back 同源、无 popstate
 *   投递时序依赖——实测 vue-router 5 的 pop 导航在监听器内同步完成，popstate 事件
 *   相对导航完成存在投递延迟，不可作判定源）；首页重激活安定后原控件仍在文档时还焦。
 *   keep-alive 还原时即原节点；缓存被逐重挂则引用脱离文档，不还焦（仍存在时才恢复）。
 *
 * 两条意图均一次性消费；桥只在 afterEach 上挂钩（无全局事件监听常驻）。
 */

interface Focusable {
  focus: () => void
}

interface ElementLike {
  focus?: unknown
  isConnected?: unknown
}

/**
 * afterEach 挂钩与 history 状态的最小结构视图（vue-router 兼容，便于单测合成；
 * afterEach 与 position 均可缺省——缺省时桥不置后退标记，仅保留保护性降级）。
 */
interface RouterLike {
  afterEach?: (hook: (to: { name?: unknown }) => void) => () => void
  options?: { history?: { state?: { position?: unknown } | null } }
}

/** 首页路由名（constantRoutes 的 home_page——菜单下发去重后同名承载）。 */
const HOME_ROUTE_NAME = 'home_page'

let entryFocusPending = false
let backNavigationPending = false
let rememberedTrigger: ElementLike | null = null
let bridge: { detach: () => void } | null = null
let lastSeenPosition: number | null = null

/** 当前焦点持有者；node 测试环境无 document 返回 null（视为已丢失）。 */
export function currentFocusOwner(): unknown {
  if (typeof document === 'undefined') return null
  return (document as { activeElement?: unknown }).activeElement ?? null
}

function isBodyLike(node: unknown): boolean {
  return typeof document !== 'undefined' && node === (document as { body?: unknown }).body
}

function isFocusable(node: unknown): node is Focusable {
  return !!node && typeof node === 'object' && typeof (node as Focusable).focus === 'function'
}

/** 路径一：403「返回首页」点击时记录一次性认焦意图。 */
export function markHomeEntryFocus(): void {
  entryFocusPending = true
}

/**
 * 路径一：首页挂载安定后认焦页首标题。
 * - 意图缺失 → 一律不动（普通进入首页不迁移焦点）；
 * - 目标未就绪（异步渲染，标题尚未挂上）→ 意图保留，调用方安定后重试；
 * - 焦点已被用户主动持有（非 BODY 的具体节点）→ 不抢，意图作废；
 * - 命中 → 聚焦标题并消费意图。返回是否认焦。
 */
export function claimHomeEntryFocus(target: ElementLike | null | undefined, current: unknown): boolean {
  if (!entryFocusPending) return false
  if (!isFocusable(target)) return false
  entryFocusPending = false
  if (current != null && !isBodyLike(current)) return false
  target.focus()
  return true
}

/** 路径二：首页触发控件激活时记录引用（只记最新——旧引用不复活）。 */
export function rememberHomeTrigger(el: unknown): void {
  rememberedTrigger = !!el && typeof el === 'object' ? (el as ElementLike) : null
}

/**
 * 路径二：首页重激活安定后还焦原触发控件。
 * 后退标记与触发引用均一次性消费（无论是否命中）；原控件已脱离文档
 * （keep-alive 缓存被逐后重挂）或用户已主动持焦时不还焦。返回是否还焦。
 */
export function restoreHomeTrigger(current: unknown): boolean {
  const pending = backNavigationPending
  backNavigationPending = false
  const el = rememberedTrigger
  rememberedTrigger = null
  if (!pending || !el || el.isConnected === false || !isFocusable(el)) return false
  if (current != null && !isBodyLike(current)) return false
  el.focus()
  return true
}

/**
 * 后退判定桥：挂在 router.afterEach 上，用 vue-router history state 的 position
 * 前后比较识别历史后退（position 回退=后退；push 递增、replace 持平不误判）。
 * 落点非首页即清除标记（正向 Logo/菜单进入首页不误还焦）。幂等安装、不叠加挂钩；
 * detach 后可重装。返回句柄供组件卸载时解挂。
 */
export function installHomeFocusBridge(router: RouterLike): { detach: () => void } {
  if (bridge) return bridge
  const detachRoute = router.afterEach?.((to) => {
    const position = router.options?.history?.state?.position
    if (typeof position === 'number') {
      if (lastSeenPosition != null && position < lastSeenPosition) backNavigationPending = true
      lastSeenPosition = position
    }
    if (to?.name !== HOME_ROUTE_NAME) backNavigationPending = false
  })
  bridge = {
    detach: () => {
      detachRoute?.()
      lastSeenPosition = null
      bridge = null
    },
  }
  return bridge
}

/** 测试隔离：清空全部一次性状态与桥（生产代码不得调用）。 */
export function resetHomeViewFocusState(): void {
  entryFocusPending = false
  backNavigationPending = false
  rememberedTrigger = null
  bridge?.detach()
}
