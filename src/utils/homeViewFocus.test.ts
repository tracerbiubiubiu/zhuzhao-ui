import { afterEach, describe, expect, it, vi } from 'vitest'
import {
  claimHomeEntryFocus, currentFocusOwner, installHomeFocusBridge, markHomeEntryFocus,
  rememberHomeTrigger, restoreHomeTrigger, resetHomeViewFocusState,
} from './homeViewFocus'

const focusable = () => ({ focus: vi.fn(), isConnected: true })
const detached = () => ({ focus: vi.fn(), isConnected: false })
const userHeld = { focus: vi.fn() }

/** vue-router 结构替身：afterEach 捕获挂钩，position 可编程推进（push 递增/后退回退/replace 持平）。 */
function fakeRouter() {
  let hook: ((to: { name?: unknown }) => void) | null = null
  const router = {
    options: { history: { state: { position: 1 } as { position?: number } } },
    afterEach: (fn: (to: { name?: unknown }) => void) => {
      hook = fn
      return () => {
        hook = null
      }
    },
    navigate(to: { name?: unknown }, nextPosition: number) {
      router.options.history.state.position = nextPosition
      hook?.(to)
    },
    hasHook: () => hook != null,
  }
  return router
}

afterEach(() => {
  resetHomeViewFocusState()
})

describe('403 返回首页的认焦意图', () => {
  it('意图存在且焦点已丢（BODY/空）→ 聚焦页首标题并消费意图', () => {
    markHomeEntryFocus()
    const heading = focusable()
    expect(claimHomeEntryFocus(heading, null)).toBe(true)
    expect(heading.focus).toHaveBeenCalledTimes(1)
    // 一次性消费：二次调用不再聚焦
    expect(claimHomeEntryFocus(heading, null)).toBe(false)
    expect(heading.focus).toHaveBeenCalledTimes(1)
  })

  it('无意图一律不认焦（普通进入首页不迁移焦点）', () => {
    const heading = focusable()
    expect(claimHomeEntryFocus(heading, null)).toBe(false)
    expect(heading.focus).not.toHaveBeenCalled()
  })

  it('目标未就绪（异步渲染）→ 意图保留，安定后重试可成', () => {
    markHomeEntryFocus()
    expect(claimHomeEntryFocus(null, null)).toBe(false)
    expect(claimHomeEntryFocus(undefined, null)).toBe(false)
    expect(claimHomeEntryFocus({ isConnected: true }, null)).toBe(false)
    const heading = focusable()
    expect(claimHomeEntryFocus(heading, null)).toBe(true)
    expect(heading.focus).toHaveBeenCalledTimes(1)
  })

  it('用户已主动持有焦点（非 BODY 具体节点）→ 不抢，意图随之作废', () => {
    markHomeEntryFocus()
    const heading = focusable()
    expect(claimHomeEntryFocus(heading, userHeld)).toBe(false)
    expect(heading.focus).not.toHaveBeenCalled()
    expect(claimHomeEntryFocus(heading, null)).toBe(false)
  })
})

describe('首页触发控件的后退还焦', () => {
  it('后退（position 回退）+ 触发控件仍在文档 + 焦点已丢 → 还焦原控件并一次性消费', () => {
    const router = fakeRouter()
    rememberHomeTrigger(focusable())
    // 无后退标记（如正向 Logo 进入）不还焦（引用按一次性语义随之消费）
    expect(restoreHomeTrigger(null)).toBe(false)
    const trigger = focusable()
    rememberHomeTrigger(trigger)
    installHomeFocusBridge(router)
    router.navigate({ name: 'task_list_page' }, 2) // push 进入任务页
    router.navigate({ name: 'home_page' }, 1) // 浏览器后退回首页
    expect(restoreHomeTrigger(null)).toBe(true)
    expect(trigger.focus).toHaveBeenCalledTimes(1)
    // 一次性：标记与触发控件均已消费
    router.navigate({ name: 'home_page' }, 1)
    expect(restoreHomeTrigger(null)).toBe(false)
    expect(trigger.focus).toHaveBeenCalledTimes(1)
  })

  it('触发控件已脱离文档（缓存被逐后重挂）→ 不还焦，标记仍消费', () => {
    const router = fakeRouter()
    rememberHomeTrigger(detached())
    installHomeFocusBridge(router)
    router.navigate({ name: 'task_list_page' }, 2)
    router.navigate({ name: 'home_page' }, 1)
    expect(restoreHomeTrigger(null)).toBe(false)
    router.navigate({ name: 'home_page' }, 1)
    expect(restoreHomeTrigger(null)).toBe(false)
  })

  it('后退落定前用户已主动持焦 → 不抢', () => {
    const router = fakeRouter()
    rememberHomeTrigger(focusable())
    installHomeFocusBridge(router)
    router.navigate({ name: 'task_list_page' }, 2)
    router.navigate({ name: 'home_page' }, 1)
    expect(restoreHomeTrigger(userHeld)).toBe(false)
  })

  it('只记最新触发控件（旧引用不复活）', () => {
    const router = fakeRouter()
    const old = focusable()
    rememberHomeTrigger(old)
    const latest = focusable()
    rememberHomeTrigger(latest)
    installHomeFocusBridge(router)
    router.navigate({ name: 'task_list_page' }, 2)
    router.navigate({ name: 'home_page' }, 1)
    expect(restoreHomeTrigger(null)).toBe(true)
    expect(old.focus).not.toHaveBeenCalled()
    expect(latest.focus).toHaveBeenCalled()
  })

  it('replace（position 持平）不误判为后退；首航（无前值）不置标', () => {
    const router = fakeRouter()
    rememberHomeTrigger(focusable())
    installHomeFocusBridge(router)
    router.navigate({ name: 'home_page' }, 1) // replace 回首页（如守卫重导航）
    expect(restoreHomeTrigger(null)).toBe(false)
    router.navigate({ name: 'task_list_page' }, 2)
    router.navigate({ name: 'home_page' }, 2) // replace 到首页（position 持平）
    expect(restoreHomeTrigger(null)).toBe(false)
  })

  it('后退落点非首页 → 标记被清，随后回到首页不再误还焦', () => {
    const router = fakeRouter()
    rememberHomeTrigger(focusable())
    installHomeFocusBridge(router)
    router.navigate({ name: 'task_list_page' }, 2)
    router.navigate({ name: 'task_list_page' }, 1) // 后退落在另一业务页
    expect(restoreHomeTrigger(null)).toBe(false)
    router.navigate({ name: 'home_page' }, 1)
    expect(restoreHomeTrigger(null)).toBe(false)
  })
})

describe('后退判定桥（afterEach + position）', () => {
  it('幂等安装不叠加挂钩，detach 后停止置标且可重装', () => {
    const router = fakeRouter()
    const bridge = installHomeFocusBridge(router)
    const again = installHomeFocusBridge(router)
    expect(again).toBe(bridge)
    expect(router.hasHook()).toBe(true)
    rememberHomeTrigger(focusable())
    router.navigate({ name: 'task_list_page' }, 2)
    router.navigate({ name: 'home_page' }, 1)
    expect(restoreHomeTrigger(null)).toBe(true)

    bridge.detach()
    expect(router.hasHook()).toBe(false)
    rememberHomeTrigger(focusable())
    router.navigate({ name: 'task_list_page' }, 2)
    router.navigate({ name: 'home_page' }, 1)
    expect(restoreHomeTrigger(null)).toBe(false)

    const third = installHomeFocusBridge(router)
    expect(router.hasHook()).toBe(true)
    third.detach()
  })

  it('无 afterEach 的 router 替身不崩（保护性降级）', () => {
    const bridge = installHomeFocusBridge({})
    bridge.detach()
    expect(currentFocusOwner()).toBeNull()
  })
})
