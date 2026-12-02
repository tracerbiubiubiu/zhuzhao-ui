import { describe, expect, it, vi } from 'vitest'
import { reactive } from 'vue'

import { useAutoFilterRun } from '@vea/hooks'
import { preparePage, renderPage, setupPage, settle } from '@/test/sfcHarness'
import * as guidance from './maintenanceGuidance'
import source from './index.vue?raw'
preparePage(source)

const ADMIN = ['task:manage', 'task:submit']
const TASK_CODES = ['route:/tasks', 'route:/tickets', ...ADMIN]

function setup({ perms = ADMIN, extraLibs = {} as Record<string, unknown>, query = {} as Record<string, string | undefined> } = {}) {
  const userStore = reactive<{ profile: { id: string } | null; permissions: string[] }>({
    profile: { id: 'u1' },
    permissions: [...perms],
  })
  const gens = { value: 7, listeners: new Set<() => void>() }
  const tokens = { valid: true }
  const routeMock = { query, path: '/tasks' }
  const api = {
    cancelTaskApi: vi.fn(), createJobApi: vi.fn(), getTaskApi: vi.fn(), listDeadLettersApi: vi.fn(),
    listJobActionsApi: vi.fn(), listJobsApi: vi.fn(), listRunsApi: vi.fn(), retryTaskApi: vi.fn(),
    submitTaskApi: vi.fn(), triggerJobApi: vi.fn(), updateJobApi: vi.fn(), RUN_STATUS: {},
  }
  const { page, lifecycle } = setupPage(source, {
    '@/api/task': api,
    'element-plus': {},
    'vue-router': { useRoute: () => routeMock },
    '@/common/auth': {
      usePermission: () => ({ hasPerm: (code: string) => userStore.permissions.includes(code) }),
      isLoggedIn: () => tokens.valid,
    },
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
    './maintenanceGuidance': guidance,
    '@/components/FilterBar/index.vue': {},
    '@/components/ProTable/index.vue': {},
    '@/components/CronBuilder/index.vue': {},
    ...extraLibs,
  })
  const bumpGeneration = (v: number) => {
    gens.value = v
    for (const fn of [...gens.listeners]) fn()
  }
  return { page, api, userStore, gens, tokens, lifecycle, bumpGeneration, routeMock }
}

describe('任务中心读取作用域接线（与 ticket 列表同款）', () => {
  it('runs 作用域绑定会话代次/主体/权限/当前过滤，fetcher 与作用域同源', async () => {
    const { page, api, userStore, bumpGeneration } = setup()
    expect(page.runsReadScope.value).toBe(JSON.stringify([7, 'u1', ADMIN, {}]))
    // jobs 无过滤维度：仅身份三维
    expect(page.jobsReadScope.value).toBe(JSON.stringify([7, 'u1', ADMIN]))
    await page.fetchRuns({ page: 1, page_size: 20 })
    expect(api.listRunsApi.mock.lastCall).toEqual([{ page: 1, page_size: 20 }])
    page.runsSearch.seq = '135'
    expect(page.runsReadScope.value).toBe(JSON.stringify([7, 'u1', ADMIN, { id: '135' }]))
    await page.fetchRuns({ page: 2, page_size: 20 })
    expect(api.listRunsApi.mock.lastCall).toEqual([{ page: 2, page_size: 20, id: '135' }])
    // 主体变化作用域随动
    userStore.profile = { id: 'u2' }
    expect(page.runsReadScope.value).toBe(JSON.stringify([7, 'u2', ADMIN, { id: '135' }]))
    // 直调 clearTokens 型代次变化（非反应式）经既有代次观察即时失效旧范围
    bumpGeneration(8)
    expect(page.runsReadScope.value).toBe(JSON.stringify([8, 'u2', ADMIN, { id: '135' }]))
    expect(page.jobsReadScope.value).toBe(JSON.stringify([8, 'u2', ADMIN]))
  })

  it('换号（激活在台）：作用域真实变化，runs/jobs 各经合法入口恰补一次读', async () => {
    const { page, userStore, lifecycle } = setup()
    const runsRefresh = vi.fn(), jobsRefresh = vi.fn()
    page.runsTableRef.value = { refresh: runsRefresh }
    page.jobsTableRef.value = { refresh: jobsRefresh }
    lifecycle.activate()
    userStore.profile = { id: 'u2' }
    await settle()
    expect(runsRefresh).toHaveBeenCalledTimes(1)
    expect(runsRefresh).toHaveBeenCalledWith({ resetPage: true })
    expect(jobsRefresh).toHaveBeenCalledTimes(1)
    expect(jobsRefresh).toHaveBeenCalledWith({ resetPage: true })
  })

  it('同 tick profile+permissions 双写（resetState/loadSession 同型）只补一次', async () => {
    const { page, userStore, lifecycle } = setup()
    const runsRefresh = vi.fn(), jobsRefresh = vi.fn()
    page.runsTableRef.value = { refresh: runsRefresh }
    page.jobsTableRef.value = { refresh: jobsRefresh }
    lifecycle.activate()
    userStore.profile = { id: 'u2' }
    userStore.permissions = ['task:manage', 'ticket:read']
    await settle()
    expect(runsRefresh).toHaveBeenCalledTimes(1)
    expect(jobsRefresh).toHaveBeenCalledTimes(1)
  })

  it('路由码撤销（仍有其他 route: 码）：零新读，恢复后恰补一次', async () => {
    const { page, userStore, lifecycle } = setup({ perms: TASK_CODES })
    const runsRefresh = vi.fn(), jobsRefresh = vi.fn()
    page.runsTableRef.value = { refresh: runsRefresh }
    page.jobsTableRef.value = { refresh: jobsRefresh }
    lifecycle.activate()
    userStore.permissions = ['route:/tickets', 'task:manage', 'task:submit']
    await settle()
    expect(runsRefresh).toHaveBeenCalledTimes(0)
    expect(jobsRefresh).toHaveBeenCalledTimes(0)
    expect(page.runsReadScope.value)
      .toBe(JSON.stringify([7, 'u1', ['route:/tickets', 'task:manage', 'task:submit'], {}]))
    userStore.permissions = [...TASK_CODES]
    await settle()
    expect(runsRefresh).toHaveBeenCalledTimes(1)
    expect(jobsRefresh).toHaveBeenCalledTimes(1)
    expect(runsRefresh).toHaveBeenCalledWith({ resetPage: true })
  })

  it('排队后实际发出前离台：零读，激活恢复恰补一次', async () => {
    const { page, userStore, lifecycle } = setup()
    const runsRefresh = vi.fn(), jobsRefresh = vi.fn()
    page.runsTableRef.value = { refresh: runsRefresh }
    page.jobsTableRef.value = { refresh: jobsRefresh }
    lifecycle.activate()
    userStore.profile = { id: 'u2' }
    await Promise.resolve() // pre watcher 已排队
    lifecycle.deactivate() // 同轮渲染期离台（发出前）
    await settle()
    expect(runsRefresh).toHaveBeenCalledTimes(0)
    expect(jobsRefresh).toHaveBeenCalledTimes(0)
    lifecycle.activate()
    await settle()
    expect(runsRefresh).toHaveBeenCalledTimes(1)
    expect(jobsRefresh).toHaveBeenCalledTimes(1)
    expect(page.runsReadScope.value).toBe(JSON.stringify([7, 'u2', ADMIN, {}]))
  })

  it('撤权（ref 未及卸载）：runs 补读一次，jobs 零请求；复权（正例对照）jobs 恰一次', async () => {
    const { page, userStore, lifecycle } = setup()
    const runsRefresh = vi.fn(), jobsRefresh = vi.fn()
    page.runsTableRef.value = { refresh: runsRefresh }
    page.jobsTableRef.value = { refresh: jobsRefresh }
    lifecycle.activate()
    userStore.permissions = ['task:submit', 'ticket:read']
    await settle()
    expect(page.canManageJobs.value).toBe(false)
    expect(runsRefresh).toHaveBeenCalledTimes(1)
    expect(jobsRefresh).toHaveBeenCalledTimes(0)
    // 复权正例对照：已挂载权限变化，jobs 随作用域恰补一次
    userStore.permissions = [...ADMIN]
    await settle()
    expect(runsRefresh).toHaveBeenCalledTimes(2)
    expect(jobsRefresh).toHaveBeenCalledTimes(1)
    expect(jobsRefresh).toHaveBeenCalledWith({ resetPage: true })
  })

  it('登出（会话清空，token 已拆 profile 残留同型）：零新增读取，作用域失效为空会话', async () => {
    const { page, userStore, lifecycle, tokens } = setup()
    const runsRefresh = vi.fn(), jobsRefresh = vi.fn()
    page.runsTableRef.value = { refresh: runsRefresh }
    page.jobsTableRef.value = { refresh: jobsRefresh }
    lifecycle.activate()
    tokens.valid = false
    userStore.profile = null
    userStore.permissions = []
    await settle()
    expect(runsRefresh).toHaveBeenCalledTimes(0)
    expect(jobsRefresh).toHaveBeenCalledTimes(0)
    expect(page.runsReadScope.value).toBe(JSON.stringify([7, null, [], {}]))
    expect(page.jobsReadScope.value).toBe(JSON.stringify([7, null, []]))
  })

  it('无会话的 stale 激活零读；会话与权限恢复后一次补读不丢', async () => {
    const { page, userStore, lifecycle, tokens } = setup()
    const runsRefresh = vi.fn(), jobsRefresh = vi.fn()
    page.runsTableRef.value = { refresh: runsRefresh }
    page.jobsTableRef.value = { refresh: jobsRefresh }
    lifecycle.activate()
    tokens.valid = false
    userStore.profile = null
    userStore.permissions = []
    await settle()
    lifecycle.deactivate()
    lifecycle.activate() // 无会话激活（守卫现实不放行——防御性零读，stale 保留）
    await settle()
    expect(runsRefresh).toHaveBeenCalledTimes(0)
    expect(jobsRefresh).toHaveBeenCalledTimes(0)
    // 会话与权限恢复 → 恰补一次
    tokens.valid = true
    userStore.profile = { id: 'u2' }
    userStore.permissions = [...TASK_CODES]
    await settle()
    expect(runsRefresh).toHaveBeenCalledTimes(1)
    expect(jobsRefresh).toHaveBeenCalledTimes(1)
    expect(page.runsReadScope.value).toBe(JSON.stringify([7, 'u2', TASK_CODES, {}]))
  })

  it('stale 激活补读排队后实际发出前撤 task:manage：jobs 零读', async () => {
    const { page, userStore, lifecycle } = setup({ perms: TASK_CODES })
    const runsRefresh = vi.fn(), jobsRefresh = vi.fn()
    page.runsTableRef.value = { refresh: runsRefresh }
    page.jobsTableRef.value = { refresh: jobsRefresh }
    lifecycle.activate()
    lifecycle.deactivate()
    userStore.profile = { id: 'u2' }
    await settle()
    lifecycle.activate() // 补读排队（replayJobs 以离台前挂载态为据，此时仍有 task:manage）
    userStore.permissions = ['route:/tasks', 'route:/tickets', 'task:submit'] // 发出前撤权
    await settle()
    expect(jobsRefresh).toHaveBeenCalledTimes(0)
    expect(runsRefresh).toHaveBeenCalledWith({ resetPage: true })
  })

  it('获权首挂（在台）：watcher 不补 jobs 读，避免与 immediate 首查双读', async () => {
    const { page, userStore, lifecycle } = setup({ perms: ['task:submit'] })
    const runsRefresh = vi.fn(), jobsRefresh = vi.fn()
    page.runsTableRef.value = { refresh: runsRefresh }
    lifecycle.activate()
    userStore.permissions = [...ADMIN]
    // 生产顺序：pre watcher 先捕获「jobs 未挂载」（放行一轮微任务），随后 v-if 才挂载置 ref
    await Promise.resolve()
    page.jobsTableRef.value = { refresh: jobsRefresh }
    await settle()
    expect(page.canManageJobs.value).toBe(true)
    expect(runsRefresh).toHaveBeenCalledTimes(1)
    expect(jobsRefresh).toHaveBeenCalledTimes(0)
  })

  it('无 route: 码族（降级放行）：换代补读照常', async () => {
    const { page, userStore, lifecycle } = setup({ perms: [...ADMIN] })
    const runsRefresh = vi.fn(), jobsRefresh = vi.fn()
    page.runsTableRef.value = { refresh: runsRefresh }
    page.jobsTableRef.value = { refresh: jobsRefresh }
    lifecycle.activate()
    userStore.profile = { id: 'u2' }
    await settle()
    expect(runsRefresh).toHaveBeenCalledTimes(1)
    expect(jobsRefresh).toHaveBeenCalledTimes(1)
  })

  it('无 task:manage：任务定义 Tab 不渲染（零 listJobsApi 面）；有权限两表均绑 read-scope', () => {
    const denied = setup({ perms: ['task:submit'] })
    expect(denied.page.canManageJobs.value).toBe(false)
    expect(denied.api.listJobsApi).not.toHaveBeenCalled()
    const allowed = setup()
    expect(allowed.page.canManageJobs.value).toBe(true)
    // 模板接线：两张 ProTable 分别绑 runs/jobs 作用域（迟到回包丢弃由共享 ProTable 契约保证）
    expect(source).toContain(':read-scope="runsReadScope"')
    expect(source).toContain(':read-scope="jobsReadScope"')
    expect(source).toContain('v-if="canManageJobs"')
  })

  it('既有过滤行为：真实防抖 300ms 收敛为一次查询，条件与作用域同步', async () => {
    vi.useFakeTimers()
    const { page, lifecycle } = setup({ extraLibs: { '@vea/hooks': { useTableFit() {}, useAutoFilterRun } } })
    lifecycle.activate()
    const refresh = vi.fn()
    page.runsTableRef.value = { refresh }
    page.runsSearch.status = 'failed'
    await settle()
    page.runsSearch.status = 'dead'
    await settle()
    vi.advanceTimersByTime(300)
    await settle()
    expect(refresh).toHaveBeenCalledTimes(1)
    expect(refresh).toHaveBeenCalledWith({ resetPage: true })
    expect(page.runsReadScope.value).toContain('"status":"dead"')
  })

  it('重置与水位跳转：同 tick 改条件后刷新延至 nextTick（子表先收新作用域），各恰一次', async () => {
    const { page, lifecycle } = setup()
    lifecycle.activate()
    const refresh = vi.fn()
    page.runsTableRef.value = { refresh }
    page.runsSearch.status = 'failed'
    await settle()
    page.onResetRuns()
    expect(refresh).toHaveBeenCalledTimes(0)
    await settle()
    expect(refresh).toHaveBeenCalledTimes(1)
    expect(refresh).toHaveBeenCalledWith({ resetPage: true })
    expect(page.runsReadScope.value).toBe(JSON.stringify([7, 'u1', ADMIN, {}]))
    page.jumpWaterline('dead') // 切死信 Tab：不动 runs 表
    page.jumpWaterline('failed')
    await settle()
    expect(refresh).toHaveBeenCalledTimes(2)
    expect(page.runsReadScope.value).toContain('"status":"failed"')
  })
})

describe('排程读行为边界（独验 #100 行为红例）', () => {
  /** 合成 ProTable 替身：refresh 按真实契约以首页触发 fetcher——按 API 路径计请求数 */
  function wireRequestCounting(page: any) {
    page.runsTableRef.value = { refresh: () => { void page.fetchRuns({ page: 1, page_size: 20 }) } }
    page.jobsTableRef.value = { refresh: () => { void page.fetchJobs({ page: 1, page_size: 20 }) } }
  }

  it('重置同 tick 离页：零后台读；恢复激活按重置条件恰补一次', async () => {
    const { page, api, lifecycle } = setup()
    wireRequestCounting(page)
    lifecycle.activate()
    page.onResetRuns()
    lifecycle.deactivate()
    await settle()
    expect(api.listRunsApi).toHaveBeenCalledTimes(0)
    // 水位探测（page_size=1）独立计数：本场景零触发
    expect(api.listRunsApi.mock.calls.every((c: unknown[]) => (c[0] as { page_size?: number }).page_size !== 1)).toBe(true)
    lifecycle.activate()
    await settle()
    expect(api.listRunsApi).toHaveBeenCalledTimes(1)
    expect(api.listRunsApi.mock.lastCall?.[0]).toMatchObject({ page: 1, page_size: 20 })
  })

  it('水位跳转（非 dead）同 tick 离页：零后台读；恢复激活按跳转条件恰补一次', async () => {
    const { page, api, lifecycle } = setup()
    wireRequestCounting(page)
    lifecycle.activate()
    page.runsSearch.status = 'failed'
    await settle()
    api.listRunsApi.mockClear()
    page.jumpWaterline('pending')
    lifecycle.deactivate()
    await settle()
    expect(api.listRunsApi).toHaveBeenCalledTimes(0)
    lifecycle.activate()
    await settle()
    expect(api.listRunsApi).toHaveBeenCalledTimes(1)
    expect(api.listRunsApi.mock.lastCall?.[0]).toMatchObject({ status: 'pending', page: 1, page_size: 20 })
  })

  it('筛选防抖离台到点：零后台读；恢复激活按有效条件恰补一次', async () => {
    vi.useFakeTimers()
    const { page, api, lifecycle } = setup({ extraLibs: { '@vea/hooks': { useTableFit() {}, useAutoFilterRun } } })
    wireRequestCounting(page)
    lifecycle.activate()
    page.runsSearch.status = 'failed'
    await settle() // watch（pre）排空，300ms 防抖计时器挂上
    lifecycle.deactivate()
    vi.advanceTimersByTime(300)
    await settle()
    expect(api.listRunsApi).toHaveBeenCalledTimes(0)
    lifecycle.activate()
    await settle()
    expect(api.listRunsApi).toHaveBeenCalledTimes(1)
    expect(api.listRunsApi.mock.lastCall?.[0]).toMatchObject({ status: 'failed', page: 1, page_size: 20 })
  })

  it('返回 ?mine=1 确实改变筛选：显式读与防抖合并为一条首页读取', async () => {
    vi.useFakeTimers()
    const { page, api, lifecycle, routeMock } = setup({ extraLibs: { '@vea/hooks': { useTableFit() {}, useAutoFilterRun } } })
    wireRequestCounting(page)
    lifecycle.activate()
    await settle()
    api.listRunsApi.mockClear()
    lifecycle.deactivate() // 真实离台后的复访才重放深链
    routeMock.query.mine = '1'
    lifecycle.activate()
    await settle()
    vi.advanceTimersByTime(300)
    await settle()
    expect(api.listRunsApi).toHaveBeenCalledTimes(1)
    expect(api.listRunsApi.mock.lastCall?.[0]).toMatchObject({ submitted_by: 'me', page: 1, page_size: 20 })
  })

  it('排队后换号：旧意图让位，新范围恰补一次', async () => {
    const { page, api, userStore, lifecycle } = setup()
    wireRequestCounting(page)
    lifecycle.activate()
    page.onResetRuns()
    userStore.profile = { id: 'u2' }
    await settle()
    expect(api.listRunsApi).toHaveBeenCalledTimes(1)
    expect(api.listRunsApi.mock.lastCall?.[0]).toMatchObject({ page: 1, page_size: 20 })
  })

  it('A→B→A 作用域重入：防抖去重不抵消重入读', async () => {
    vi.useFakeTimers()
    const { page, api, lifecycle } = setup({ extraLibs: { '@vea/hooks': { useTableFit() {}, useAutoFilterRun } } })
    wireRequestCounting(page)
    lifecycle.activate()
    page.runsSearch.status = 'failed' // A
    await settle()
    vi.advanceTimersByTime(300)
    await settle()
    expect(api.listRunsApi).toHaveBeenCalledTimes(1)
    page.runsSearch.status = 'dead' // B：只等 flush（防抖未到点）
    await settle()
    page.runsSearch.status = 'failed' // 回 A
    await settle()
    vi.advanceTimersByTime(300)
    await settle()
    // ProTable 在每次真实作用域变化时清上次读数——重入 A 必须重新读取，不得被 covered 抵消
    expect(api.listRunsApi).toHaveBeenCalledTimes(2)
    expect(api.listRunsApi.mock.lastCall?.[0]).toMatchObject({ status: 'failed', page: 1, page_size: 20 })
  })

  it('同批先换号再同步重置：runs 与 jobs 各一次（jobs 补读不被同范围吞并）', async () => {
    const { page, api, userStore, lifecycle, bumpGeneration } = setup()
    wireRequestCounting(page)
    lifecycle.activate()
    userStore.profile = { id: 'u2' } // 先设新主体
    bumpGeneration(8) // 新代次（经既有代次观察）
    page.onResetRuns() // 同步重置——以新身份现值排程（无 jobs 意图）
    await settle()
    expect(api.listRunsApi).toHaveBeenCalledTimes(1)
    expect(api.listRunsApi.mock.lastCall?.[0]).toMatchObject({ page: 1, page_size: 20 })
    // jobs 作用域独立于 runs 筛选：同批有效换号必须补一次任务定义读
    expect(api.listJobsApi).toHaveBeenCalledTimes(1)
    expect(page.runsReadScope.value).toBe(JSON.stringify([8, 'u2', ADMIN, {}]))
  })

  it('首次正常挂载（不走 keep-alive activate）：重置与防抖照常读取；水位独立', async () => {
    vi.useFakeTimers()
    const { page, api, lifecycle } = setup({ extraLibs: { '@vea/hooks': { useTableFit() {}, useAutoFilterRun } } })
    wireRequestCounting(page)
    lifecycle.mount() // 真实首挂形态：mounted=1、activated=0（AppView :include 由 post watch 后置）
    page.onResetRuns()
    await settle()
    const mainReads = () => api.listRunsApi.mock.calls.filter((c: unknown[]) => (c[0] as { page_size?: number }).page_size !== 1)
    expect(mainReads().length).toBe(1)
    // 水位探测（page_size=1）独立计数，不随主表门控变化
    expect(api.listRunsApi.mock.calls.filter((c: unknown[]) => (c[0] as { page_size?: number }).page_size === 1).length).toBe(4)
    page.runsSearch.status = 'failed'
    await settle()
    vi.advanceTimersByTime(300)
    await settle()
    expect(mainReads().length).toBe(2)
    expect(api.listRunsApi.mock.lastCall?.[0]).toMatchObject({ status: 'failed', page: 1, page_size: 20 })
  })

  it('实际销毁/同路径轮换：先前排队读作废不发', async () => {
    const { page, api, lifecycle } = setup()
    wireRequestCounting(page)
    lifecycle.activate()
    page.onResetRuns()
    lifecycle.unmount()
    await settle()
    expect(api.listRunsApi.mock.calls.filter((c: unknown[]) => (c[0] as { page_size?: number }).page_size !== 1).length).toBe(0)
  })

  it('runs 筛选防抖离台恢复：runs 1 按精确筛选，jobs 不被借发', async () => {
    vi.useFakeTimers()
    const { page, api, lifecycle } = setup({ extraLibs: { '@vea/hooks': { useTableFit() {}, useAutoFilterRun } } })
    wireRequestCounting(page)
    lifecycle.activate()
    page.runsSearch.status = 'failed'
    await settle()
    lifecycle.deactivate()
    vi.advanceTimersByTime(300)
    await settle()
    expect(api.listRunsApi).toHaveBeenCalledTimes(0)
    expect(api.listJobsApi).toHaveBeenCalledTimes(0)
    lifecycle.activate()
    await settle()
    expect(api.listRunsApi).toHaveBeenCalledTimes(1)
    expect(api.listRunsApi.mock.lastCall?.[0]).toMatchObject({ status: 'failed', page: 1, page_size: 20 })
    // runs 筛选意图不携带任务定义补读：恢复后 jobs 零额外读
    expect(api.listJobsApi).toHaveBeenCalledTimes(0)
  })

  it('首访 mount-only 深链（?mine=1）：初始化恰一读；真实离台复访重放恰一读且开关打开', async () => {
    const { page, api, lifecycle } = setup({ query: { mine: '1' } })
    lifecycle.mount()
    page.runsTableRef.value = { refresh: () => { void page.fetchRuns({ page: 1, page_size: 20 }) } }
    // 模拟实际 ProTable immediate 首读：初始化参数已带本人筛选
    expect(page.runsSearch.mine).toBe(true)
    void page.fetchRuns({ page: 1, page_size: 20 })
    expect(api.listRunsApi.mock.lastCall?.[0]).toMatchObject({ submitted_by: 'me', page: 1, page_size: 20 })
    api.listRunsApi.mockClear()
    lifecycle.deactivate()
    lifecycle.activate()
    await settle()
    expect(page.runsSearch.mine).toBe(true)
    expect(api.listRunsApi).toHaveBeenCalledTimes(1)
    expect(api.listRunsApi.mock.lastCall?.[0]).toMatchObject({ submitted_by: 'me', page: 1, page_size: 20 })
  })

  it('mounted+activated 首访：仅初始化一读；真实复访重放恰一', async () => {
    const { page, api, lifecycle } = setup({ query: { mine: '1' } })
    lifecycle.mount()
    page.runsTableRef.value = { refresh: () => { void page.fetchRuns({ page: 1, page_size: 20 }) } }
    void page.fetchRuns({ page: 1, page_size: 20 }) // immediate 首读
    lifecycle.activate() // 首访 activate 无真实离台：不重放（避免与 immediate 双读）
    await settle()
    // 主表请求计数避开水位探测（page_size=1）
    const mainReads = () => api.listRunsApi.mock.calls.filter((c: unknown[]) => (c[0] as { page_size?: number }).page_size !== 1)
    expect(mainReads().length).toBe(1)
    api.listRunsApi.mockClear()
    lifecycle.deactivate()
    lifecycle.activate()
    await settle()
    expect(mainReads().length).toBe(1)
    expect(api.listRunsApi.mock.lastCall?.[0]).toMatchObject({ submitted_by: 'me', page: 1, page_size: 20 })
  })
})

describe('深链开关可见控件与行数模型（m479 验收补证）', () => {
  const EP_STUBS = { ElAlert: {}, ElBadge: {}, ElButton: {}, ElCard: {}, ElDialog: {}, ElDescriptions: {}, ElDescriptionsItem: {}, ElDrawer: {}, ElForm: {}, ElFormItem: {}, ElInput: {}, ElInputNumber: {}, ElMessage: {}, ElMessageBox: {}, ElOption: {}, ElSelect: {}, ElSwitch: {}, ElTabPane: {}, ElTabs: {}, ElTable: {}, ElTableColumn: {}, ElTag: {} }

  it('首访 mount-only 深链一读（本人 0/0）；可见开关关闭→全量首页 3/3；真实离台复访恢复开关，防抖回声合并后仍恰一条本人查询 0/0', async () => {
    vi.useFakeTimers()
    // 复用本文件已有 setup：仅补渲染所需 EP 组件替身与真实防抖；API 按 wire 条件应答
    //（本人 submitted_by=me → 0/0；全量 → 3/3，合成数据）
    const { page, api, lifecycle, routeMock } = setup({
      query: { mine: '1' },
      extraLibs: {
        'element-plus': EP_STUBS,
        '@vea/hooks': { useTableFit() {}, useAutoFilterRun },
      },
    })
    api.listRunsApi.mockImplementation((params: Record<string, unknown>) => {
      const rows = params.submitted_by === 'me' ? [] : [{ id: 1 }, { id: 2 }, { id: 3 }]
      return Promise.resolve({ list: rows, total: rows.length, page: (params.page as number) ?? 1 })
    })
    page.runsTableRef.value = { refresh: () => { void page.fetchRuns({ page: 1, page_size: 20 }) } }
    const mainReads = () => api.listRunsApi.mock.calls.filter((c: unknown[]) => (c[0] as { page_size?: number }).page_size !== 1)
    /** 物化 slot 子树后按 active-text 精确取「只看我提交的」开关 vnode（仿 appliedFilters.test.ts materialize；
        行级 slot 以合成 { row } 作用域调用，单槽异常跳过不阻断遍历） */
    const mineSwitch = (): any => {
      const stack: unknown[] = [renderPage(source, page)]
      while (stack.length) {
        const node = stack.pop()
        if (!node || typeof node !== 'object') continue
        const v = node as { type?: unknown; props?: Record<string, unknown>; children?: unknown }
        if (v.type === (page as Record<string, unknown>).ElSwitch && v.props?.['active-text'] === '只看我提交的') return v
        const kids = v.children
        if (Array.isArray(kids)) stack.push(...(kids as unknown[]))
        else if (kids && typeof kids === 'object' && !Array.isArray(kids)) {
          for (const [name, slot] of Object.entries(kids as Record<string, unknown>)) {
            if (name !== '_' && typeof slot === 'function') {
              let out: unknown
              try { out = (slot as (scope?: unknown) => unknown)({ row: {} }) } catch { continue }
              if (Array.isArray(out)) stack.push(...out)
              else stack.push(out)
            }
          }
        }
      }
      return undefined
    }
    lifecycle.mount()
    void page.fetchRuns({ page: 1, page_size: 20 }) // 模拟实际 ProTable immediate 首读（初始化已带本人筛选）
    await settle()
    expect(mainReads().length).toBe(1)
    expect(api.listRunsApi.mock.calls.filter((c: unknown[]) => (c[0] as { page_size?: number }).page_size === 1).length).toBe(4) // 水位另计
    expect(api.listRunsApi.mock.lastCall?.[0]).toMatchObject({ submitted_by: 'me', page: 1, page_size: 20 })
    expect(await (api.listRunsApi.mock.results[api.listRunsApi.mock.calls.length - 1] as { value: unknown }).value).toEqual({ list: [], total: 0, page: 1 }) // 本人 0/0
    const sw = mineSwitch()
    expect(sw).toBeDefined()
    expect(sw.props.modelValue).toBe(true) // 可见开关当前打开
    api.listRunsApi.mockClear()
    sw.props['onUpdate:modelValue'](false) // 真实控件回调关闭
    expect(page.runsSearch.mine).toBe(false)
    await settle()
    vi.advanceTimersByTime(300)
    await settle()
    expect(mainReads().length).toBe(1) // 关闭后恰一次全量首页读
    expect(api.listRunsApi.mock.lastCall?.[0]).toMatchObject({ page: 1, page_size: 20 })
    expect((api.listRunsApi.mock.lastCall?.[0] as Record<string, unknown>).submitted_by).toBeUndefined()
    const full = await (api.listRunsApi.mock.results[api.listRunsApi.mock.calls.length - 1] as { value: { total: number; list: unknown[] } }).value
    expect(full.total).toBe(3)
    expect(full.list.length).toBe(3) // 全量 3/3
    // 导航离开 /audit 再复访 /tasks?mine=1：开关恢复打开，重放读与防抖回声合并——仍恰一条本人首页查询
    routeMock.path = '/audit'
    lifecycle.deactivate()
    routeMock.path = '/tasks'
    routeMock.query.mine = '1'
    api.listRunsApi.mockClear()
    lifecycle.activate()
    await settle()
    expect(mineSwitch()?.props.modelValue).toBe(true) // 开关恢复打开
    vi.advanceTimersByTime(300) // 复访 assign 触发的防抖回声到点：被 covered 让位，不产生第二条
    await settle()
    expect(mainReads().length).toBe(1)
    expect(api.listRunsApi.mock.lastCall?.[0]).toMatchObject({ submitted_by: 'me', page: 1, page_size: 20 })
    expect(await (api.listRunsApi.mock.results[api.listRunsApi.mock.calls.length - 1] as { value: unknown }).value).toEqual({ list: [], total: 0, page: 1 }) // 读回 0/0
  })
})
