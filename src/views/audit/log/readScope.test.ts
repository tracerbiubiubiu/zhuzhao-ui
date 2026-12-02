import { describe, expect, it, vi } from 'vitest'
import { reactive, ref } from 'vue'
import { useAutoFilterRun } from '@vea/hooks'
import { preparePage, setupPage, settle } from '@/test/sfcHarness'
import source from './index.vue?raw'
preparePage(source)

function setup({ perms = ['audit:read'], extraLibs = {} as Record<string, unknown> } = {}) {
  const userStore = reactive<{ profile: { id: string } | null; permissions: string[] }>({
    profile: { id: 'auditor1' },
    permissions: [...perms],
  })
  const gens = { value: 3, listeners: new Set<() => void>() }
  const tokens = { valid: true }
  const api = { listAuditLogsApi: vi.fn(), listPanicsApi: vi.fn(), reconcileAuditApi: vi.fn() }
  const { page, lifecycle } = setupPage(source, {
    '@/api/audit': api,
    'element-plus': {},
    'vue-router': { useRoute: () => ({ path: '/audit' }) },
    '@/components/ProTable/index.vue': {},
    '@/components/UserNameText/index.vue': {},
    '@/components/FilterBar/index.vue': {},
    '@/common/auth': { isLoggedIn: () => tokens.valid },
    '@/common/auth/tokenStorage': {
      getSessionGeneration: () => gens.value,
      isLoggedIn: () => tokens.valid,
      onSessionGenerationChange: (fn: () => void) => {
        gens.listeners.add(fn)
        return () => gens.listeners.delete(fn)
      },
    },
    // 与 src/router/routePermission.ts 同语义：豁免外 → 无 route: 码族降级放行 → 有码族查 route:{path}
    '@/router/routePermission': {
      checkRoutePermission: (to: { path: string }, ps: readonly string[]) => {
        if (!ps.some((c) => typeof c === 'string' && c.startsWith('route:'))) {
          return { allow: true, degraded: true, reason: 'degraded' as const }
        }
        return ps.includes(`route:${to.path}`)
          ? { allow: true, degraded: false, reason: 'has-code' as const }
          : { allow: false, degraded: false, reason: 'no-code' as const }
      },
    },
    '@/store/modules/user': { useUserStore: () => userStore },
    ...extraLibs,
  })
  const bumpGeneration = (v: number) => {
    gens.value = v
    for (const fn of [...gens.listeners]) fn()
  }
  return { page, api, userStore, gens, tokens, lifecycle, bumpGeneration }
}

const baseScope = (gen: number, id: string | null, filters: object, perms: string[] = ['audit:read']) =>
  JSON.stringify([gen, id, perms, filters])

describe('审计日志读取作用域接线（与 ticket 列表同款）', () => {
  it('作用域绑定会话代次/主体/权限/当前过滤，fetcher 与作用域同源', async () => {
    const { page, api, userStore, bumpGeneration } = setup()
    expect(page.readScope.value).toBe(baseScope(3, 'auditor1', {}))
    await page.fetcher({ page: 1, page_size: 20 })
    expect(api.listAuditLogsApi.mock.lastCall).toEqual([{ page: 1, page_size: 20 }])
    page.search.path = '/api/v1/users'
    page.search.range = ['2026-01-01', '2026-01-31']
    expect(page.readScope.value)
      .toBe(baseScope(3, 'auditor1', { path: '/api/v1/users', start: '2026-01-01', end: '2026-01-31' }))
    await page.fetcher({ page: 2, page_size: 20 })
    expect(api.listAuditLogsApi.mock.lastCall).toEqual([{
      page: 2, page_size: 20, path: '/api/v1/users', start: '2026-01-01', end: '2026-01-31',
    }])
    // 主体变化作用域随动
    userStore.profile = { id: 'auditor2' }
    expect(page.readScope.value)
      .toBe(baseScope(3, 'auditor2', { path: '/api/v1/users', start: '2026-01-01', end: '2026-01-31' }))
    // 直调 clearTokens 型代次变化（非反应式）经既有代次观察即时失效旧范围
    bumpGeneration(4)
    expect(page.readScope.value)
      .toBe(baseScope(4, 'auditor2', { path: '/api/v1/users', start: '2026-01-01', end: '2026-01-31' }))
  })

  it('换号（激活在台）：作用域真实变化并经合法入口恰补一次读（resetPage 回首页）', async () => {
    const { page, userStore, lifecycle } = setup()
    const refresh = vi.fn()
    page.tableRef.value = { refresh }
    lifecycle.activate()
    userStore.profile = { id: 'auditor2' }
    await settle()
    expect(refresh).toHaveBeenCalledTimes(1)
    expect(refresh).toHaveBeenCalledWith({ resetPage: true })
  })

  it('同 tick profile+permissions 双写（resetState/loadSession 同型）只补一次', async () => {
    const { page, userStore, lifecycle } = setup()
    const refresh = vi.fn()
    page.tableRef.value = { refresh }
    lifecycle.activate()
    userStore.profile = { id: 'auditor2' }
    userStore.permissions = ['audit:read', 'ticket:read']
    await settle()
    expect(refresh).toHaveBeenCalledTimes(1)
    expect(refresh).toHaveBeenCalledWith({ resetPage: true })
  })

  it('路由码撤销（仍有其他 route: 码）：零新读，恢复后恰补一次', async () => {
    const { page, userStore, lifecycle } = setup({ perms: ['route:/audit', 'route:/tickets', 'audit:read'] })
    const refresh = vi.fn()
    page.tableRef.value = { refresh }
    lifecycle.activate()
    userStore.permissions = ['route:/tickets', 'audit:read']
    await settle()
    expect(refresh).toHaveBeenCalledTimes(0)
    expect(page.readScope.value).toBe(baseScope(3, 'auditor1', {}, ['route:/tickets', 'audit:read']))
    userStore.permissions = ['route:/audit', 'route:/tickets', 'audit:read']
    await settle()
    expect(refresh).toHaveBeenCalledTimes(1)
    expect(refresh).toHaveBeenCalledWith({ resetPage: true })
  })

  it('登出（会话清空，token 已拆 profile 残留同型）：零后台刷新，作用域失效为空会话', async () => {
    const { page, userStore, lifecycle, tokens } = setup()
    const refresh = vi.fn()
    page.tableRef.value = { refresh }
    lifecycle.activate()
    tokens.valid = false
    userStore.profile = null
    userStore.permissions = []
    await settle()
    expect(refresh).toHaveBeenCalledTimes(0)
    expect(page.readScope.value).toBe(baseScope(3, null, {}, []))
  })

  it('无会话的 stale 激活零读；会话与权限恢复后一次补读不丢', async () => {
    const { page, userStore, lifecycle, tokens } = setup()
    const refresh = vi.fn()
    page.tableRef.value = { refresh }
    lifecycle.activate()
    tokens.valid = false
    userStore.profile = null
    userStore.permissions = []
    await settle()
    lifecycle.deactivate()
    lifecycle.activate() // 无会话激活（守卫现实不放行——防御性零读，stale 保留）
    await settle()
    expect(refresh).toHaveBeenCalledTimes(0)
    tokens.valid = true
    userStore.profile = { id: 'auditor2' }
    userStore.permissions = ['audit:read']
    await settle()
    expect(refresh).toHaveBeenCalledTimes(1)
    expect(refresh).toHaveBeenCalledWith({ resetPage: true })
    expect(page.readScope.value).toBe(baseScope(3, 'auditor2', {}))
  })

  it('离台缓存：作用域变化零后台刷新；激活按最新 scope 恰补一次', async () => {
    const { page, userStore, lifecycle } = setup()
    const refresh = vi.fn()
    page.tableRef.value = { refresh }
    lifecycle.activate()
    lifecycle.deactivate()
    userStore.profile = { id: 'auditor9' }
    userStore.permissions = ['audit:read', 'ticket:read']
    await settle()
    expect(refresh).toHaveBeenCalledTimes(0)
    lifecycle.activate()
    await settle()
    expect(refresh).toHaveBeenCalledTimes(1)
    expect(refresh).toHaveBeenCalledWith({ resetPage: true })
    expect(page.readScope.value).toBe(baseScope(3, 'auditor9', {}, ['audit:read', 'ticket:read']))
  })

  it('代次变化（直调 clearTokens 型）：作用域即时失效，无会话不发读', async () => {
    const { page, userStore, lifecycle, tokens, bumpGeneration } = setup()
    const refresh = vi.fn()
    page.tableRef.value = { refresh }
    lifecycle.activate()
    bumpGeneration(4)
    expect(page.readScope.value).toBe(baseScope(4, 'auditor1', {}))
    tokens.valid = false // 直调 clearTokens：token 已拆，profile 可能残留
    userStore.profile = null
    userStore.permissions = []
    await settle()
    expect(refresh).toHaveBeenCalledTimes(0)
    expect(page.readScope.value).toBe(baseScope(4, null, {}, []))
  })

  it('重置：刷新延至 nextTick（子表先收新作用域）恰一次，作用域回基线', async () => {
    const { page, lifecycle } = setup()
    lifecycle.activate()
    const refresh = vi.fn()
    page.tableRef.value = { refresh }
    page.search.method = ['GET']
    await settle()
    page.onReset()
    expect(refresh).toHaveBeenCalledTimes(0)
    await settle()
    expect(refresh).toHaveBeenCalledTimes(1)
    expect(refresh).toHaveBeenCalledWith({ resetPage: true })
    expect(page.readScope.value).toBe(baseScope(3, 'auditor1', {}))
  })

  it('既有过滤行为：真实防抖 300ms 收敛为一次查询，作用域随筛选更新', async () => {
    vi.useFakeTimers()
    const { page, lifecycle } = setup({
      extraLibs: {
        '@vea/hooks': {
          useTableFit() {},
          useAutoFilterRun,
          useDatePresetRange: () => ({ preset: ref(''), range: ref(null), apply() {}, reset() {} }),
        },
      },
    })
    lifecycle.activate()
    const refresh = vi.fn()
    page.tableRef.value = { refresh }
    page.search.employee_no = 'E1'
    await settle()
    page.search.employee_no = 'E000001'
    await settle()
    vi.advanceTimersByTime(300)
    await settle()
    expect(refresh).toHaveBeenCalledTimes(1)
    expect(refresh).toHaveBeenCalledWith({ resetPage: true })
    expect(page.readScope.value).toContain('"employee_no":"E000001"')
  })

  it('模板接线：ProTable 绑当前作用域计算值', () => {
    const { page } = setup()
    expect(source).toContain(':read-scope="readScope"')
    expect(page.readScope.value).toBe(baseScope(3, 'auditor1', {}))
  })
})

describe('排程读行为边界（独验 #100 行为红例）', () => {
  /** 合成 ProTable 替身：refresh 按真实契约以首页触发 fetcher——按 API 路径计请求数 */
  function wireRequestCounting(page: any) {
    page.tableRef.value = { refresh: () => { void page.fetcher({ page: 1, page_size: 20 }) } }
  }

  it('重置同 tick 离页：零后台读；恢复激活恰补一次', async () => {
    const { page, api, lifecycle } = setup()
    wireRequestCounting(page)
    lifecycle.activate()
    page.onReset()
    lifecycle.deactivate()
    await settle()
    expect(api.listAuditLogsApi).toHaveBeenCalledTimes(0)
    lifecycle.activate()
    await settle()
    expect(api.listAuditLogsApi).toHaveBeenCalledTimes(1)
    expect(api.listAuditLogsApi.mock.lastCall?.[0]).toMatchObject({ page: 1, page_size: 20 })
  })

  it('筛选防抖离台到点：零后台读；恢复激活按有效条件恰补一次', async () => {
    vi.useFakeTimers()
    const { page, api, lifecycle } = setup({
      extraLibs: {
        '@vea/hooks': {
          useTableFit() {},
          useAutoFilterRun,
          useDatePresetRange: () => ({ preset: ref(''), range: ref(null), apply() {}, reset() {} }),
        },
      },
    })
    wireRequestCounting(page)
    lifecycle.activate()
    page.search.employee_no = 'E000001'
    await settle() // watch（pre）排空，300ms 防抖计时器挂上
    lifecycle.deactivate()
    vi.advanceTimersByTime(300)
    await settle()
    expect(api.listAuditLogsApi).toHaveBeenCalledTimes(0)
    lifecycle.activate()
    await settle()
    expect(api.listAuditLogsApi).toHaveBeenCalledTimes(1)
    expect(api.listAuditLogsApi.mock.lastCall?.[0]).toMatchObject({ employee_no: 'E000001', page: 1, page_size: 20 })
  })

  it('A→B→A 作用域重入：防抖去重不抵消重入读', async () => {
    vi.useFakeTimers()
    const { page, api, lifecycle } = setup({
      extraLibs: {
        '@vea/hooks': {
          useTableFit() {},
          useAutoFilterRun,
          useDatePresetRange: () => ({ preset: ref(''), range: ref(null), apply() {}, reset() {} }),
        },
      },
    })
    wireRequestCounting(page)
    lifecycle.activate()
    page.search.employee_no = 'E000001' // A
    await settle()
    vi.advanceTimersByTime(300)
    await settle()
    expect(api.listAuditLogsApi).toHaveBeenCalledTimes(1)
    page.search.employee_no = 'E000002' // B：只等 flush（防抖未到点）
    await settle()
    page.search.employee_no = 'E000001' // 回 A
    await settle()
    vi.advanceTimersByTime(300)
    await settle()
    // ProTable 在每次真实作用域变化时清上次读数——重入 A 必须重新读取，不得被 covered 抵消
    expect(api.listAuditLogsApi).toHaveBeenCalledTimes(2)
    expect(api.listAuditLogsApi.mock.lastCall?.[0]).toMatchObject({ employee_no: 'E000001', page: 1, page_size: 20 })
  })

  it('首次正常挂载（不走 keep-alive activate）：重置照常读取', async () => {
    const { page, api, lifecycle } = setup()
    wireRequestCounting(page)
    lifecycle.mount() // 真实首挂形态：mounted=1、activated=0（AppView :include 由 post watch 后置）
    page.onReset()
    await settle()
    expect(api.listAuditLogsApi).toHaveBeenCalledTimes(1)
    expect(api.listAuditLogsApi.mock.lastCall?.[0]).toMatchObject({ page: 1, page_size: 20 })
  })

  it('实际销毁/同路径轮换：先前排队读作废不发', async () => {
    const { page, api, lifecycle } = setup()
    wireRequestCounting(page)
    lifecycle.activate()
    page.onReset()
    lifecycle.unmount()
    await settle()
    expect(api.listAuditLogsApi).toHaveBeenCalledTimes(0)
  })
})
