import * as vue from 'vue'
import { renderToString } from 'vue/server-renderer'
import { QueryClient, useQuery } from '@tanstack/vue-query'
import { ElButton, ElConfigProvider, ElTable } from 'element-plus'
import { describe, expect, it, onTestFinished, vi } from 'vitest'
import type { AlCursor, AlDataDoc, AlFieldDef, AlTypeDef } from '@/api/al'
import { checkRoutePermission } from '@/router/routePermission'
import zhCn from 'element-plus/es/locale/lang/zh-cn.mjs'
import { deferred, findNode, httpError, preparePage, renderPage, settle, setupPage } from '@/test/sfcHarness'
import * as cursorPager from './cursorPager'
import source from './index.vue?raw'

/**
 * AL 数据页失败恢复与读取作用域（Core 合同 phase6/frontend-page-family-detail.md §4——
 * ALData_FailedRefreshRetainsSameContextRows / ALWrite_SaveSuccessRefreshFailureDoesNotRepeat）：
 * 同作用域刷新失败保留旧行并标「旧数据」，首读失败/成功空集/确定失败分别展示；真暂态
 * （网络/5xx/续期抖动）才保留；换类型/有效筛选/页号清旧行与作用域，防抖期间迟到旧响应
 * 不回填；翻页/刷新/重试收敛到生效条件不发混合请求，失败重试按原参数重放只读不写；
 * 读取作用域绑定会话代次/主体/路由读权（task/list readScope 同款现行信号），换代即清。
 */
preparePage(source)

type ListPage = {
  selectedType: vue.Ref<string>
  list: vue.Ref<AlDataDoc[]>
  listError: vue.Ref<string>
  listStale: vue.Ref<boolean>
  listLoading: vue.Ref<boolean>
  pageSize: vue.Ref<number>
  nextCursor: vue.Ref<AlCursor | null>
  cursorStack: vue.Ref<AlCursor[]>
  page: vue.Ref<number>
  filt: { q: string; field: string; value: string }
  detailVisible: vue.Ref<boolean>
  detailRow: vue.Ref<AlDataDoc | null>
  openDetail(row: AlDataDoc): void
  scheduleFiltFetch(): void
  refresh(expectedDetailSession?: number): Promise<void>
  fetchPage(cursor: AlCursor | null): Promise<void>
  retryList(): Promise<void>
  goNext(): void
  onDelete(row: AlDataDoc): Promise<void>
}
const fields: AlFieldDef[] = [{ name: 'name', type: 'string', required: true }]
function row(id: string): AlDataDoc {
  return {
    id, version: 1, status: 'active', data: { name: `合成${id}` },
    created_by: 'synthetic', updated_by: 'synthetic', created_at: '2026-11-01T00:00:00Z', updated_at: '2026-11-01T00:00:00Z',
  }
}
function boundary(at: string): AlCursor {
  return { after_created_at: at, after_id: '1' }
}
type ListResult = { list: AlDataDoc[]; page_size: number; next_cursor: AlCursor | null }
const READ_PERMS = ['route:/al/data', 'route:/home', 'activelist:data:read', 'activelist:data:write']

// 编译并执行真实页面 setup；仅替换网络、路由、会话和渲染依赖，保留 Vue 状态与页面提交逻辑。
// routePermission 用仓内真实模块（纯函数，单语义不镜像）。模板组件按 setup 绑定解析，
// 夹具须提供同名占位才能物化模板 VNode。
async function setup({ perms = READ_PERMS, listAlDataApi, realElTable, queryClient, typeComponents }: {
  perms?: string[]
  listAlDataApi?: ReturnType<typeof vi.fn>
  realElTable?: boolean
  queryClient?: QueryClient
  typeComponents?: Record<string, unknown>
} = {}) {
  const userStore = vue.reactive<{ profile: { id: string } | null; permissions: string[] }>({
    profile: { id: 'u1' }, permissions: [...perms],
  })
  const gens = { value: 7, listeners: new Set<() => void>() }
  const tokens = { valid: true } // 会话在位（setTokens/clearTokens 与代次独立：换代后重新登录即恢复）
  const api = {
    listAlTypesApi: vi.fn(),
    listAlDataApi: listAlDataApi ?? vi.fn().mockResolvedValue({ list: [], page_size: 20, next_cursor: null }),
    createAlDataApi: vi.fn().mockResolvedValue(row('9')),
    updateAlDataApi: vi.fn().mockResolvedValue(row('9')),
    deleteAlDataApi: vi.fn().mockResolvedValue(row('9')),
    restoreAlDataApi: vi.fn().mockResolvedValue(row('9')),
    exportAlDataApi: vi.fn(),
    importAlDataApi: vi.fn().mockResolvedValue({ rows: 1, deleted: 0, max_id: '9' }),
  }
  const definition: AlTypeDef = { type_name: 'synthetic_edit', fields, status: 'active', version: 1, created_at: '', updated_at: '' }
  api.listAlTypesApi.mockResolvedValue({ list: [definition], total: 1 })
  const messages = { success: vi.fn(), info: vi.fn(), error: vi.fn(), warning: vi.fn() }
  const confirm = vi.fn().mockResolvedValue(undefined)
  const typesQuery = { data: vue.ref<{ list: AlTypeDef[]; total: number }>({ list: [definition], total: 1 }), error: vue.ref<unknown>(null), isLoading: vue.ref(false) }
  const components: Record<string, unknown> = {
    ElAlert: {}, ElButton: {}, ElCard: {}, ElCheckbox: {}, ElDescriptions: {}, ElDescriptionsItem: {},
    ElDialog: {}, ElDrawer: {}, ElEmpty: {}, ElForm: {}, ElFormItem: {}, ElInput: {}, ElInputNumber: {},
    ElOptionGroup: {}, ElOption: {}, ElSelect: {}, ElTable: {}, ElTableColumn: {}, ElTag: {}, ...typeComponents,
  }
  if (realElTable) components.ElTable = ElTable // 仅目标组件给真实实现（SSR 实际执行 EP 空态）
  const libs: Record<string, unknown> = {
    'element-plus': { ElMessage: messages, ElMessageBox: { confirm }, ...components },
    'vue-router': { useRouter: () => ({}) },
    '@tanstack/vue-query': { useQuery: queryClient ? (options: Parameters<typeof useQuery>[0]) => useQuery(options, queryClient) : () => typesQuery },
    '@vea/hooks': { useTableFit() {} },
    '@/api/al': api,
    './cursorPager': cursorPager,
    '@/common/auth/tokenStorage': {
      getSessionGeneration: () => gens.value,
      isLoggedIn: () => tokens.valid,
      onSessionGenerationChange: (fn: () => void) => {
        gens.listeners.add(fn)
        return () => gens.listeners.delete(fn)
      },
    },
    '@/store/modules/user': { useUserStore: () => userStore },
    '@/router/routePermission': { checkRoutePermission },
    '@/components/TagsView/tagRefresh': { registerTagRefresh: () => () => {} },
  }
  const { page, lifecycle } = setupPage<ListPage>(source, libs)
  page.selectedType.value = 'synthetic_edit'
  await vue.nextTick()
  await settle()
  const bumpGeneration = (v: number) => {
    gens.value = v
    for (const fn of [...gens.listeners]) fn()
  }
  return { page, api, messages, userStore, tokens, bumpGeneration, activate: () => lifecycle.activate(), deactivate: () => lifecycle.deactivate(), components }
}

/** 物化模板 VNode 子树（行级 slot 以合成 { row } 作用域展开，异常跳过）后按谓词取节点 */
function findVNode(root: unknown, match: (v: { type?: unknown; props?: Record<string, unknown>; children?: unknown }) => boolean): { type?: unknown; props?: Record<string, unknown>; children?: unknown } | undefined {
  const stack: unknown[] = [root]
  while (stack.length) {
    const node = stack.pop()
    if (!node || typeof node !== 'object') continue
    const v = node as { type?: unknown; props?: Record<string, unknown>; children?: unknown }
    if (match(v)) return v
    const kids = v.children
    if (Array.isArray(kids)) stack.push(...(kids as unknown[]))
    else if (kids && typeof kids === 'object') {
      for (const [name, slot] of Object.entries(kids as Record<string, unknown>)) {
        if (name !== '_' && typeof slot === 'function') {
          let out: unknown
          try { out = (slot as (scope?: unknown) => unknown)({ row: {} }) } catch { continue }
          if (Array.isArray(out)) stack.push(...(out as unknown[]))
          else stack.push(out)
        }
      }
    }
  }
  return undefined
}
/** 收集渲染子树全部叶子文本（含物化 slot），用于真实展示文字断言 */
function collectText(root: unknown): string[] {
  const out: string[] = []
  const stack: unknown[] = [root]
  while (stack.length) {
    const node = stack.pop()
    if (node == null) continue
    if (typeof node !== 'object') {
      if (typeof node === 'string' && node.trim()) out.push(node)
      continue
    }
    const v = node as { children?: unknown }
    const kids = v.children
    if (typeof kids === 'string') out.push(kids)
    else if (Array.isArray(kids)) stack.push(...(kids as unknown[]))
    else if (kids && typeof kids === 'object') {
      for (const [name, slot] of Object.entries(kids as Record<string, unknown>)) {
        if (name !== '_' && typeof slot === 'function') {
          let out2: unknown
          try { out2 = (slot as (scope?: unknown) => unknown)({ row: {} }) } catch { continue }
          if (Array.isArray(out2)) stack.push(...(out2 as unknown[]))
          else stack.push(out2)
        }
      }
    }
  }
  return out
}
/** 节点自身或默认 slot 文本（模板文本编译为 text vnode；组件内容在 slot 函数里） */
function hasText(text: string) {
  return (v: { children?: unknown }) => {
    if (Array.isArray(v.children) && (v.children as unknown[]).some((c) => typeof c === 'string' && c === text)) return true
    if (v.children && typeof v.children === 'object' && !Array.isArray(v.children)) {
      for (const [name, slot] of Object.entries(v.children as Record<string, unknown>)) {
        if (name === '_' || typeof slot !== 'function') continue
        let out: unknown
        try { out = (slot as (scope?: unknown) => unknown)({ row: {} }) } catch { continue }
        const flat = Array.isArray(out) ? (out as unknown[]) : [out]
        if (flat.some((c) => typeof c === 'string' && c === text)) return true
        if (flat.some((c) => typeof c === 'object' && c !== null && (c as { children?: unknown }).children === text)) return true
      }
    }
    return false
  }
}

describe('AL 数据页同作用域刷新失败保留旧行', () => {
  it.each(['refresh', 'activate'] as const)('同一查询刷新遇暂态 503：保留旧行与该页分页并标旧数据；重试按失败请求原参数只重读（%s 入口）', async (entry) => {
    const { page, api, activate } = await setup()
    api.listAlDataApi.mockResolvedValueOnce({ list: [row('1'), row('2')], page_size: 20, next_cursor: boundary('t1') })
    await page.refresh()
    expect(page.list.value.map((r) => r.id)).toEqual(['1', '2'])
    expect(page.listError.value).toBe('')

    api.listAlDataApi.mockRejectedValueOnce(httpError(503, '合成暂态故障'))
    if (entry === 'refresh') await page.refresh()
    else activate()
    await settle()

    // 父提交红线：catch 清 list，旧行消失且分页状态丢失
    expect(page.list.value.map((r) => r.id)).toEqual(['1', '2'])
    expect(page.listError.value).toContain('合成暂态故障')
    expect(page.listStale.value).toBe(true)
    expect(page.nextCursor.value).toEqual(boundary('t1'))
    expect(page.page.value).toBe(1)

    // 重试：按失败请求原参数重放（首页=无游标、无筛选），只读不写
    api.listAlDataApi.mockClear().mockResolvedValueOnce({ list: [row('3')], page_size: 20, next_cursor: null })
    await page.retryList()
    expect(api.listAlDataApi).toHaveBeenCalledTimes(1)
    expect(api.listAlDataApi.mock.lastCall?.[0]).toBe('synthetic_edit')
    expect(api.listAlDataApi.mock.lastCall?.[1]).toEqual({ page_size: 20, include_deleted: true })
    expect(page.list.value.map((r) => r.id)).toEqual(['3'])
    expect(page.listStale.value).toBe(false)
    expect(page.listError.value).toBe('')
  })

  it('刷新失败旧数据态模板可见：旧数据标记+重试入口+表格行绑定仍在', async () => {
    const { page, api, components } = await setup()
    api.listAlDataApi.mockResolvedValueOnce({ list: [row('1'), row('2')], page_size: 20, next_cursor: boundary('t1') })
    await page.refresh()
    api.listAlDataApi.mockRejectedValueOnce(httpError(503, '合成暂态故障'))
    await page.refresh()
    expect(page.listStale.value).toBe(true)
    const vnode = renderPage(source, page)
    expect(findVNode(vnode, (v) => v.type === components.ElTag && hasText('旧数据')(v))).toBeTruthy()
    expect(findVNode(vnode, (v) => v.type === components.ElButton && hasText('重试')(v))).toBeTruthy()
    const table = findVNode(vnode, (v) => v.type === components.ElTable)
    const boundRows = table?.props?.data as AlDataDoc[] | undefined
    expect(boundRows?.map((r) => r.id)).toEqual(['1', '2'])
    const errorAlert = findVNode(vnode, (v) => v.type === components.ElAlert && String((v.props as { title?: string } | undefined)?.title ?? '').includes('合成暂态故障'))
    expect(errorAlert).toBeTruthy()
  })

  it('网络层错误（无 HTTP 响应）按真暂态：保留旧行并标旧数据', async () => {
    const { page, api } = await setup()
    api.listAlDataApi.mockResolvedValueOnce({ list: [row('1')], page_size: 20, next_cursor: null })
    await page.refresh()
    api.listAlDataApi.mockRejectedValueOnce(new Error('合成网络故障'))
    await page.refresh()
    expect(page.list.value).toHaveLength(1)
    expect(page.listStale.value).toBe(true)
  })

  it('暂态会话抖动（401+__sessionTransient）按暂态处理：保留旧行并标旧数据', async () => {
    const { page, api } = await setup()
    api.listAlDataApi.mockResolvedValueOnce({ list: [row('1')], page_size: 20, next_cursor: null })
    await page.refresh()
    const renewalJitter = { ...httpError(401, '合成续期抖动'), __sessionTransient: true }
    api.listAlDataApi.mockRejectedValueOnce(renewalJitter)
    await page.refresh()
    expect(page.list.value).toHaveLength(1)
    expect(page.listStale.value).toBe(true)
    expect(page.listError.value).toContain('合成续期抖动')
  })

  it('第 1 页写成功回读失败：保留旧行标旧数据，重试只重读不重放已完成写', async () => {
    const { page, api } = await setup()
    api.listAlDataApi.mockResolvedValueOnce({ list: [row('1')], page_size: 20, next_cursor: null })
    await page.refresh()
    api.listAlDataApi.mockRejectedValueOnce(httpError(503, '合成回读故障'))
    await page.onDelete(page.list.value[0])
    // 父提交红线：写后回读失败同样清空旧行（首读+刷新+回读=3 次读取）
    expect(page.list.value.map((r) => r.id)).toEqual(['1'])
    expect(page.listStale.value).toBe(true)
    expect(api.listAlDataApi).toHaveBeenCalledTimes(3)
    api.listAlDataApi.mockClear().mockResolvedValueOnce({ list: [row('1b')], page_size: 20, next_cursor: null })
    await page.retryList()
    expect(api.deleteAlDataApi).toHaveBeenCalledTimes(1)
    expect(api.listAlDataApi).toHaveBeenCalledTimes(1)
    expect(page.list.value.map((r) => r.id)).toEqual(['1b'])
    expect(page.listStale.value).toBe(false)
  })
})

describe('AL 数据页失败三态与确定失败', () => {
  it('首读失败不显示无数据，重试成功空集清错误——错误/空集/旧数据三态区分', async () => {
    const listApi = vi.fn().mockRejectedValueOnce(httpError(503, '合成首读故障')).mockResolvedValue({ list: [], page_size: 20, next_cursor: null })
    const { page } = await setup({ perms: ['activelist:data:read'], listAlDataApi: listApi })
    expect(page.list.value).toEqual([])
    expect(page.listError.value).toContain('合成首读故障')
    expect(page.listStale.value).toBe(false)
    await page.retryList()
    expect(page.listError.value).toBe('')
    expect(page.list.value).toEqual([])
    expect(page.listStale.value).toBe(false)
  })

  it.each([400, 422, 401, 403, 404] as const)('确定失败 %s 清旧行：错误保留但不标旧数据', async (status) => {
    const { page, api } = await setup()
    api.listAlDataApi.mockResolvedValueOnce({ list: [row('1')], page_size: 20, next_cursor: boundary('t1') })
    await page.refresh()
    expect(page.list.value).toHaveLength(1)
    api.listAlDataApi.mockRejectedValueOnce(httpError(status, '合成确定失败'))
    await page.refresh()
    // 父提交红线：400/422 被非终态分支扩成暂态，旧行挂着「旧数据」
    expect(page.list.value).toEqual([])
    expect(page.listError.value).toBeTruthy()
    expect(page.listStale.value).toBe(false)
    expect(page.nextCursor.value).toBeNull()
  })
})

describe('AL 数据页作用域变更清旧行', () => {
  it('切类型清旧行与作用域：新类型首读失败不回填旧类型行', async () => {
    const { page, api } = await setup()
    api.listAlDataApi.mockResolvedValueOnce({ list: [row('1')], page_size: 20, next_cursor: boundary('t1') })
    await page.refresh()
    expect(page.list.value).toHaveLength(1)
    api.listAlDataApi.mockRejectedValueOnce(httpError(503, '合成新类型故障'))
    page.selectedType.value = 'synthetic_other'
    await settle()
    expect(page.list.value).toEqual([])
    expect(page.listError.value).toContain('合成新类型故障')
    expect(page.listStale.value).toBe(false)
    expect(api.listAlDataApi.mock.lastCall?.[0]).toBe('synthetic_other')
  })

  it('已应用的筛选变更清旧行：新范围首读失败不保留旧筛选行', async () => {
    vi.useFakeTimers()
    const { page, api } = await setup()
    api.listAlDataApi.mockResolvedValueOnce({ list: [row('1')], page_size: 20, next_cursor: null })
    await page.refresh()
    api.listAlDataApi.mockRejectedValueOnce(httpError(503, '合成筛选故障'))
    page.filt.q = '另一个'
    page.scheduleFiltFetch()
    vi.advanceTimersByTime(300)
    await settle()
    expect(page.list.value).toEqual([])
    expect(page.listError.value).toContain('合成筛选故障')
    expect(page.listStale.value).toBe(false)
    expect(api.listAlDataApi.mock.lastCall?.[1]).toMatchObject({ q: '另一个' })
  })

  it('未成对的 field 草稿不算不同查询：生效读取失败仍保留旧行', async () => {
    vi.useFakeTimers()
    const { page, api } = await setup()
    api.listAlDataApi.mockResolvedValueOnce({ list: [row('1')], page_size: 20, next_cursor: null })
    await page.refresh()
    // 只选了字段没填值——发送参数与当前行作用域相同（成对条件才进请求），是同一查询
    api.listAlDataApi.mockRejectedValueOnce(httpError(503, '合成同查询故障'))
    page.filt.field = 'name'
    page.scheduleFiltFetch()
    vi.advanceTimersByTime(300)
    await settle()
    // 父提交红线：作用域含未发送的 field，同查询失败被当换范围清行
    expect(api.listAlDataApi.mock.lastCall?.[1]).toEqual({ page_size: 20, include_deleted: true })
    expect(page.list.value.map((r) => r.id)).toEqual(['1'])
    expect(page.listStale.value).toBe(true)
  })

  it('筛选防抖期间旧响应先到不回填：迟到响应不得代表新有效范围', async () => {
    vi.useFakeTimers()
    const { page, api } = await setup()
    api.listAlDataApi.mockResolvedValueOnce({ list: [row('1')], page_size: 20, next_cursor: null })
    await page.refresh()
    expect(page.list.value).toHaveLength(1)
    // 旧范围（无筛选）的刷新在途
    const late = deferred<ListResult>()
    api.listAlDataApi.mockReturnValueOnce(late.promise)
    const inflight = page.refresh()
    // 防抖期间编辑筛选（300ms 未到——尚未成为有效范围）
    page.filt.q = '新筛选'
    page.scheduleFiltFetch()
    await vue.nextTick()
    // 旧响应此刻才到：不得回填（父提交在此把迟到行填入列表——红线）
    late.resolve({ list: [row('late')], page_size: 20, next_cursor: null })
    await settle()
    await inflight
    expect(page.list.value.map((r) => r.id)).toEqual(['1'])
    // 防抖到点：新范围读取发起并以实际筛选请求
    api.listAlDataApi.mockResolvedValueOnce({ list: [row('2')], page_size: 20, next_cursor: null })
    vi.advanceTimersByTime(300)
    await settle()
    expect(api.listAlDataApi.mock.lastCall?.[1]).toMatchObject({ q: '新筛选' })
    expect(page.list.value.map((r) => r.id)).toEqual(['2'])
    expect(page.listError.value).toBe('')
    expect(page.listStale.value).toBe(false)
  })
})

describe('AL 数据页请求参数即作用域（防混合请求）', () => {
  it('防抖草稿未生效时翻下一页：按生效条件+游标请求，不发新筛选配旧游标', async () => {
    vi.useFakeTimers()
    const { page, api } = await setup()
    api.listAlDataApi.mockResolvedValueOnce({ list: [row('1')], page_size: 20, next_cursor: boundary('t1') })
    await page.refresh()
    page.filt.q = '草稿新筛选'
    page.scheduleFiltFetch()
    page.goNext()
    await settle()
    // 父提交红线：现场滤值配旧游标发出混合请求
    expect(api.listAlDataApi.mock.lastCall?.[1]).toEqual({ page_size: 20, include_deleted: true, after_created_at: 't1', after_id: '1' })
    api.listAlDataApi.mockResolvedValueOnce({ list: [row('2')], page_size: 20, next_cursor: null })
    vi.advanceTimersByTime(300)
    await settle()
    expect(api.listAlDataApi.mock.lastCall?.[1]).toEqual({ page_size: 20, include_deleted: true, q: '草稿新筛选' })
    expect(page.list.value.map((r) => r.id)).toEqual(['2'])
  })

  it('失败的第 2 页重试：按失败请求原参数重放（含两游标字段），草稿不混入', async () => {
    const { page, api } = await setup()
    api.listAlDataApi.mockResolvedValueOnce({ list: [row('1')], page_size: 20, next_cursor: boundary('t1') })
    await page.refresh()
    api.listAlDataApi.mockRejectedValueOnce(httpError(503, '合成第 2 页故障'))
    page.goNext()
    await settle()
    expect(page.list.value).toEqual([])
    expect(page.listError.value).toContain('合成第 2 页故障')
    // 失败后编辑筛选（防抖未到——尚未生效），重试不得把草稿配进原游标
    page.filt.q = '草稿'
    // 重试一：仍失败——重放参数与失败请求一致（含两游标字段），草稿不混入
    // （父提交红线：重试从可变滤值重拼，发出草稿+旧游标的混合请求）
    api.listAlDataApi.mockRejectedValueOnce(httpError(503, '合成第 2 页故障'))
    await page.retryList()
    expect(api.listAlDataApi.mock.lastCall?.[1]).toEqual({ page_size: 20, include_deleted: true, after_created_at: 't1', after_id: '1' })
    expect(page.listError.value).toContain('合成第 2 页故障')
    // 重试二：交付——仍按原参数，行与页号落位
    api.listAlDataApi.mockClear().mockResolvedValueOnce({ list: [row('2')], page_size: 20, next_cursor: null })
    await page.retryList()
    expect(api.listAlDataApi.mock.lastCall?.[1]).toEqual({ page_size: 20, include_deleted: true, after_created_at: 't1', after_id: '1' })
    expect(page.list.value.map((r) => r.id)).toEqual(['2'])
    expect(page.page.value).toBe(2)
  })
})

describe('无已确认行加载态展示（真实 EP 空态缺陷回归）', () => {
  it('无已确认行且加载中（真实 EP SSR）：页面实际表格节点渲染「暂无数据」；修复后不挂载表格并给加载占位', async () => {
    // 首读即在途（setup 的 watch 首读消费 deferred）——真「无已确认行」加载态
    const loadingRead = deferred<ListResult>()
    const { page } = await setup({ listAlDataApi: vi.fn().mockReturnValueOnce(loadingRead.promise), realElTable: true })
    expect(page.listLoading.value).toBe(true)
    expect(page.list.value).toEqual([])
    const vnode = renderPage(source, page)
    const tableVnode = findVNode(vnode, (v) => v.type === ElTable)
    if (tableVnode) {
      // 真实执行：Element Plus SSR 渲染页面实际表格节点（ElConfigProvider 注入真实 zh-cn locale）
      expect((tableVnode.props as { data?: unknown[] }).data).toEqual([])
      const html = await renderToString(vue.createSSRApp({
        render: () => vue.h(ElConfigProvider, { locale: zhCn }, () => tableVnode),
      }))
      expect(html).toContain('el-table__empty-text')
      expect(html).toContain('暂无数据')
    }
    // 修复后：加载态不挂载空表格（无「暂无数据」载体），给可见可读加载占位
    expect(tableVnode).toBeUndefined()
    const placeholder = findVNode(vnode, (v) => (v.props as Record<string, unknown> | undefined)?.['data-testid'] === 'al-data-loading')
    expect(placeholder).toBeTruthy()
    expect((placeholder!.props as Record<string, unknown>).role).toBe('status')
    // 占位必须有真实可见文字（父提交仅 v-loading 淡入——role=status 节点无文字，快速返回画空白）
    expect(collectText(placeholder)).toContain('正在加载数据…')
    const texts = collectText(vnode)
    expect(texts).not.toContain('暂无数据')
    expect(texts).not.toContain('写入首条')
    loadingRead.resolve({ list: [], page_size: 20, next_cursor: null })
    await settle()
  })

  it('已确认空集再刷新：加载时只显示加载提示，不挂载空表格透出「暂无数据」', async () => {
    const { page, api } = await setup({ realElTable: true })
    api.listAlDataApi.mockResolvedValueOnce({ list: [], page_size: 20, next_cursor: null })
    await page.refresh()
    // 已确认空集（rowsScope 立、零行）→ 再刷新在途
    const reloadRead = deferred<ListResult>()
    api.listAlDataApi.mockReturnValueOnce(reloadRead.promise)
    void page.refresh()
    await settle()
    expect(page.listLoading.value).toBe(true)
    const vnode = renderPage(source, page)
    const tableVnode = findVNode(vnode, (v) => v.type === ElTable)
    if (tableVnode) {
      const html = await renderToString(vue.createSSRApp({
        render: () => vue.h(ElConfigProvider, { locale: zhCn }, () => tableVnode),
      }))
      expect(html).toContain('暂无数据')
    }
    // 本轮红线（1bf）：rowsScope 使空表仍挂载——加载时无行应只显示加载提示
    expect(tableVnode).toBeUndefined()
    const placeholder = findVNode(vnode, (v) => (v.props as Record<string, unknown> | undefined)?.['data-testid'] === 'al-data-loading')
    expect(placeholder).toBeTruthy()
    expect((placeholder!.props as Record<string, unknown>).role).toBe('status')
    expect(collectText(placeholder)).toContain('正在加载数据…')
    expect(collectText(vnode)).not.toContain('暂无数据')
    reloadRead.resolve({ list: [], page_size: 20, next_cursor: null })
    await settle()
  })

  it('有已确认旧行时加载：表格与行保持原展示', async () => {
    const { page, api, components } = await setup()
    api.listAlDataApi.mockResolvedValueOnce({ list: [row('1'), row('2')], page_size: 20, next_cursor: null })
    await page.refresh()
    const reloadRead = deferred<ListResult>()
    api.listAlDataApi.mockReturnValueOnce(reloadRead.promise)
    void page.refresh()
    await settle()
    const vnode = renderPage(source, page)
    const table = findVNode(vnode, (v) => v.type === components.ElTable)
    expect((table?.props as { data?: AlDataDoc[] } | undefined)?.data?.map((r) => r.id)).toEqual(['1', '2'])
    expect(findVNode(vnode, (v) => (v.props as Record<string, unknown> | undefined)?.['data-testid'] === 'al-data-loading')).toBeUndefined()
    reloadRead.resolve({ list: [row('1'), row('2')], page_size: 20, next_cursor: null })
    await settle()
  })

  it('真实成功空集：按原义显示「暂无数据」与「写入首条」', async () => {
    const { page, api, components } = await setup()
    api.listAlDataApi.mockResolvedValueOnce({ list: [], page_size: 20, next_cursor: null })
    await page.refresh()
    const vnode = renderPage(source, page)
    expect(findVNode(vnode, (v) => v.type === components.ElEmpty && (v.props as { description?: string } | undefined)?.description === '暂无数据')).toBeTruthy()
    expect(findVNode(vnode, (v) => v.type === components.ElButton && hasText('写入首条')(v))).toBeTruthy()
  })
})

describe('AL 数据页读取作用域（会话代次/主体/路由读权）', () => {
  it('同类型同筛选下账号切换（会话换代）：旧行与旧详情立即清空，旧在途回包不得采用；新会话经正常入口可读', async () => {
    const { page, api, userStore, tokens, bumpGeneration } = await setup()
    api.listAlDataApi.mockResolvedValueOnce({ list: [row('1')], page_size: 20, next_cursor: null })
    await page.refresh()
    page.openDetail(page.list.value[0])
    expect(page.detailVisible.value).toBe(true)
    // 旧会话的刷新在途
    const late = deferred<ListResult>()
    api.listAlDataApi.mockReturnValueOnce(late.promise)
    const inflight = page.refresh()
    // 账号切换：会话拆除换代（暂未登录）→ 新主体经正常登录载入
    bumpGeneration(8)
    tokens.valid = false
    userStore.profile = { id: 'u2' }
    await vue.nextTick()
    // 父提交红线：无换代监听，旧行与旧详情原样挂着
    expect(page.list.value).toEqual([])
    expect(page.detailVisible.value).toBe(false)
    expect(page.detailRow.value).toBeNull()
    expect(page.listError.value).toBe('')
    // 旧请求迟到：不得采用（父提交红线：回填进新会话页面）
    late.resolve({ list: [row('late')], page_size: 20, next_cursor: null })
    await settle()
    await inflight
    expect(page.list.value).toEqual([])
    // 新会话登录完成后经正常入口（刷新）仍可成功读
    tokens.valid = true
    api.listAlDataApi.mockClear().mockResolvedValueOnce({ list: [row('9')], page_size: 20, next_cursor: null })
    await page.refresh()
    expect(page.list.value.map((r) => r.id)).toEqual(['9'])
  })

  it('读取授权撤回（页未卸载）：行立即清空且不发新读；恢复经正常入口可读；仅写权限丢失不清行', async () => {
    const { page, api, userStore } = await setup()
    api.listAlDataApi.mockResolvedValueOnce({ list: [row('1')], page_size: 20, next_cursor: null })
    await page.refresh()
    expect(page.list.value).toHaveLength(1)
    // 撤回 route:/al/data（route 码族存在——精确撤权，非降级形态）
    userStore.permissions = ['route:/home', 'activelist:data:read', 'activelist:data:write']
    await vue.nextTick()
    // 父提交红线：无读权信号监听，旧行原样保留
    expect(page.list.value).toEqual([])
    expect(api.listAlDataApi).toHaveBeenCalledTimes(2) // 撤回不补发新读
    // 恢复授权也不自动发读；经正常入口重读成功
    userStore.permissions = [...READ_PERMS]
    await vue.nextTick()
    expect(api.listAlDataApi).toHaveBeenCalledTimes(2)
    api.listAlDataApi.mockClear().mockResolvedValueOnce({ list: [row('8')], page_size: 20, next_cursor: null })
    await page.refresh()
    expect(page.list.value.map((r) => r.id)).toEqual(['8'])
    // 仅写权限丢失不误当读撤权：行保留
    userStore.permissions = ['route:/al/data', 'route:/home', 'activelist:data:read']
    await settle()
    expect(page.list.value.map((r) => r.id)).toEqual(['8'])
    expect(api.listAlDataApi).toHaveBeenCalledTimes(1) // 恢复后经正常入口重读，仍无自动补读
  })

  it('撤权后排队中的筛选防抖到点不发读：迟到成功回包不回填，也不以「暂无数据」冒充空集', async () => {
    vi.useFakeTimers()
    const { page, api, userStore, components } = await setup()
    api.listAlDataApi.mockResolvedValueOnce({ list: [row('1')], page_size: 20, next_cursor: null })
    await page.refresh()
    expect(page.list.value).toHaveLength(1)
    // 输入启动 300ms 防抖（尚未发出）
    api.listAlDataApi.mockResolvedValueOnce({ list: [row('late')], page_size: 20, next_cursor: null })
    page.filt.q = '撤权后草稿'
    page.scheduleFiltFetch()
    // 撤权：sync 清行，防抖取消
    userStore.permissions = ['route:/home', 'activelist:data:read', 'activelist:data:write']
    await vue.nextTick()
    expect(page.list.value).toEqual([])
    // 父提交红线：撤权清行后无已成功请求期间，「暂无数据」冒充成功空集
    expect(findVNode(renderPage(source, page), (v) => v.type === components.ElEmpty && (v.props as { description?: string } | undefined)?.description === '暂无数据')).toBeUndefined()
    // 推进定时器：撤后不得发读；即便合成成功回包也不得回填
    vi.advanceTimersByTime(300)
    await settle()
    expect(api.listAlDataApi).toHaveBeenCalledTimes(2) // 首读+刷新；撤后防抖未发（父红：3 次且回填）
    expect(page.list.value).toEqual([])
  })

  it('会话换代（clearTokens 同源）后排队中的筛选防抖到点不发读，迟到回包不回填', async () => {
    vi.useFakeTimers()
    const { page, api, tokens, bumpGeneration } = await setup()
    api.listAlDataApi.mockResolvedValueOnce({ list: [row('1')], page_size: 20, next_cursor: null })
    await page.refresh()
    expect(page.list.value).toHaveLength(1)
    api.listAlDataApi.mockResolvedValueOnce({ list: [row('late2')], page_size: 20, next_cursor: null })
    page.filt.q = '换代后草稿'
    page.scheduleFiltFetch()
    bumpGeneration(8)
    tokens.valid = false
    await vue.nextTick()
    expect(page.list.value).toEqual([])
    vi.advanceTimersByTime(300)
    await settle()
    expect(api.listAlDataApi).toHaveBeenCalledTimes(2) // 父红：换代后防抖仍发读并回填
    expect(page.list.value).toEqual([])
  })

  it('keep-alive 离台取消已排队的筛选防抖；返回按可见筛选回读首页并采用结果', async () => {
    vi.useFakeTimers()
    const { page, api, activate, deactivate } = await setup()
    api.listAlDataApi.mockResolvedValueOnce({ list: [row('1')], page_size: 20, next_cursor: null })
    await page.refresh()
    expect(page.list.value).toHaveLength(1)
    page.filt.q = '离台草稿'
    page.scheduleFiltFetch()
    deactivate()
    vi.advanceTimersByTime(300)
    await settle()
    expect(api.listAlDataApi).toHaveBeenCalledTimes(2) // 离台确认为零读（父红：排队防抖仍发读）
    expect(page.list.value.map((r) => r.id)).toEqual(['1'])
    // 返回合法页：按可见 q（离台前输入、timer 已取消）只读一次首页且采用结果
    // （父红：refresh 沿旧 rowsScope 发无 q 读，回包被可见 q 丢弃，页面长期停在旧行+新筛选混合态）
    api.listAlDataApi.mockClear().mockResolvedValueOnce({ list: [row('7')], page_size: 20, next_cursor: null })
    activate()
    await settle()
    expect(api.listAlDataApi).toHaveBeenCalledTimes(1)
    expect(api.listAlDataApi.mock.lastCall?.[1]).toEqual({ page_size: 20, include_deleted: true, q: '离台草稿' })
    expect(page.list.value.map((r) => r.id)).toEqual(['7'])
    expect(page.page.value).toBe(1)
    expect(page.listError.value).toBe('')
  })

  it('同一范围返回（无待应用筛选）遇 503：仍保留旧行标旧数据', async () => {
    const { page, api, activate, deactivate } = await setup()
    api.listAlDataApi.mockResolvedValueOnce({ list: [row('1')], page_size: 20, next_cursor: null })
    await page.refresh()
    deactivate() // 无排队防抖——正常离台
    api.listAlDataApi.mockClear().mockRejectedValueOnce(httpError(503, '合成返回故障'))
    activate()
    await settle()
    expect(api.listAlDataApi).toHaveBeenCalledTimes(1)
    expect(page.list.value.map((r) => r.id)).toEqual(['1'])
    expect(page.listStale.value).toBe(true)
    expect(page.listError.value).toContain('合成返回故障')
  })
})

describe('AL 写成功回读首页（游标分页语义保留）', () => {
  it('第 2 页写成功回读首页：不以第 2 页旧行作首页；回读失败重试只重读不重放写', async () => {
    const { page, api } = await setup()
    api.listAlDataApi.mockResolvedValueOnce({ list: [row('1')], page_size: 20, next_cursor: boundary('t1') })
    await page.refresh()
    api.listAlDataApi.mockResolvedValueOnce({ list: [row('2')], page_size: 20, next_cursor: null })
    page.goNext()
    await settle()
    expect(page.page.value).toBe(2)
    expect(api.listAlDataApi.mock.lastCall?.[1]).toMatchObject({ after_created_at: 't1', after_id: '1' })
    api.deleteAlDataApi.mockResolvedValueOnce(row('2'))
    const refetch = deferred<ListResult>()
    api.listAlDataApi.mockReturnValueOnce(refetch.promise)
    const work = page.onDelete(page.list.value[0])
    await settle()
    // 回读首页已发起：第 2 页旧行立即让位（父提交此处仍挂着旧行——红线）
    expect(page.page.value).toBe(1)
    expect(page.list.value).toEqual([])
    refetch.reject(httpError(503, '合成回读故障'))
    await work
    await settle()
    expect(page.list.value).toEqual([])
    expect(page.listError.value).toContain('合成回读故障')
    expect(page.listStale.value).toBe(false)
    api.listAlDataApi.mockClear().mockResolvedValueOnce({ list: [row('9')], page_size: 20, next_cursor: null })
    await page.retryList()
    expect(api.deleteAlDataApi).toHaveBeenCalledTimes(1)
    expect(api.listAlDataApi.mock.lastCall?.[1]).not.toHaveProperty('after_created_at')
    expect(page.list.value.map((r) => r.id)).toEqual(['9'])
    expect(page.page.value).toBe(1)
  })
})

// 挂载真实左栏模板、ElButton 和 Vue Query。Node 宿主只模拟布局、焦点及控件 focus API。
async function mountTypePane({ cold = false } = {}) {
  let width = 390
  class Host {
    constructor(readonly tag: string) {}
    parent: Host | null = null
    children: Host[] = []
    props: Record<string, any> = {}
    getClientRects() {
      const narrow = width <= 767
      const shown = this.tag === 'combobox' ? narrow : this.tag === 'search' ? !narrow : true
      return shown ? [{}] : []
    }
    focus() {
      if (doc.activeElement === this || !this.getClientRects().length || this.props.disabled) return
      doc.activeElement = this
      doc.dispatchEvent(new Event('focusin'))
    }
    find(tag: string): Host | undefined {
      if (this.tag === tag) return this
      for (const child of this.children) {
        const found = child.find(tag)
        if (found) return found
      }
    }
  }
  const body = new Host('body')
  const doc = Object.assign(new EventTarget(), { body, activeElement: body })
  class HostClick {
    constructor(readonly currentTarget: Host) {}
  }
  vi.stubGlobal('MouseEvent', HostClick)
  vi.stubGlobal('document', doc)
  onTestFinished(() => { vi.unstubAllGlobals() })
  const renderer = vue.createRenderer<Host, Host>({
    createElement: tag => new Host(tag), createText: () => new Host('text'), createComment: () => new Host('comment'),
    setText() {}, setElementText() {},
    patchProp: (el, key, _prev, value) => { el.props[key] = value },
    insert(el, parent, anchor) {
      el.parent = parent
      parent.children.splice(anchor ? parent.children.indexOf(anchor) : parent.children.length, 0, el)
    },
    remove(el) {
      for (let node: Host | null = doc.activeElement; node; node = node.parent) {
        if (node === el) doc.activeElement = body
      }
      el.parent?.children.splice(el.parent.children.indexOf(el), 1)
      el.parent = null
    },
    parentNode: el => el.parent,
    nextSibling: el => el.parent?.children[el.parent.children.indexOf(el) + 1] ?? null,
  })
  function control(tag: string) {
    return vue.defineComponent({
      setup(_, { expose }) {
        const input = vue.shallowRef<Host>()
        expose({ focus: () => input.value!.focus() })
        return () => vue.h(tag, { ref: input })
      },
    })
  }
  const client = new QueryClient({ defaultOptions: { queries: { retry: false, gcTime: Infinity } } })
  onTestFinished(() => client.clear())
  const container = vue.defineComponent({ setup: (_, { slots }) => () => vue.h('section', slots.default?.()) })
  const state = await setup({ queryClient: client, typeComponents: {
    ElAlert: container, ElCard: container, ElButton, ElSelect: control('combobox'), ElInput: control('search'),
  } })
  const key = ['al', 'types']
  const cached = client.getQueryData(key)
  expect(cached).toBeDefined()
  const refetch = () => client.refetchQueries({ queryKey: key })
  state.api.listAlTypesApi.mockRejectedValueOnce(httpError(503, '合成类型清单不可用'))
  if (cold) await client.resetQueries({ queryKey: key })
  else await refetch()
  const app = renderer.createApp({
    setup: () => ({ ...state.page }),
    render: () => findNode(renderPage(source, state.page), v => v.props?.class?.includes('al-pane--left')),
  })
  app.directive('permission', {})
  app.directive('loading', {})
  app.mount(body)
  onTestFinished(() => app.unmount())
  const retry = body.find('button')!
  const select = body.find('combobox')!
  const search = body.find('search')!
  expect(select.props.disabled).toBe(true)
  const request = deferred()
  state.api.listAlTypesApi.mockClear().mockReturnValueOnce(request.promise)
  state.api.listAlDataApi.mockClear()
  return {
    ...state, body, doc, retry, select, search, refetch,
    click: () => retry.props.onClick(new HostClick(retry)),
    resize: (px: number) => { width = px },
    async finish(success = true) {
      if (success) request.resolve(cached)
      else request.reject(httpError(503, '合成重试失败'))
      await vi.waitFor(() => expect(client.isFetching()).toBe(0))
      await settle()
    },
  }
}

describe('类型清单重试焦点', () => {
  it.each([[390, 390], [1280, 1280], [1280, 390], [390, 1280]])('%ipx 发起，%ipx 恢复后聚焦可用控件', async (from, to) => {
    const p = await mountTypePane()
    p.resize(from)
    p.retry.focus()
    p.click()
    p.resize(to)
    await p.finish()
    expect(p.select.props.disabled).toBe(false)
    expect(p.doc.activeElement.tag).toBe(to === 390 ? 'combobox' : 'search')
    expect(p.page.selectedType.value).toBe('synthetic_edit')
    expect(p.api.listAlTypesApi).toHaveBeenCalledTimes(1)
    expect(p.api.listAlDataApi).not.toHaveBeenCalled()
  })

  it.each([false, true])('无缓存重试提前卸载告警，等待期间主动移焦=%s', async moved => {
    const p = await mountTypePane({ cold: true })
    p.resize(1280)
    p.retry.focus()
    p.click()
    await settle()
    expect(p.doc.activeElement.tag).toBe('body')
    if (moved) {
      p.search.focus()
      p.body.focus()
    }
    await p.finish()
    expect(p.doc.activeElement.tag).toBe(moved ? 'body' : 'search')
    expect(p.api.listAlTypesApi).toHaveBeenCalledTimes(1)
    expect(p.api.listAlDataApi).not.toHaveBeenCalled()
  })

  it.each(['再次失败', '后台恢复', '无焦点点击', '移到其他控件', '主动失焦到 body'])('%s 时不接管焦点', async scenario => {
    const p = await mountTypePane()
    if (scenario !== '无焦点点击') p.retry.focus()
    if (scenario === '后台恢复') void p.refetch()
    else p.click()
    const other = p.search
    if (scenario === '移到其他控件') { p.resize(1280); other.focus() }
    if (scenario === '主动失焦到 body') p.body.focus()
    await p.finish(scenario !== '再次失败')
    expect(p.doc.activeElement.tag).toBe(scenario === '再次失败' ? 'button' : scenario === '移到其他控件' ? 'search' : 'body')
    expect(p.select.props.disabled).toBe(scenario === '再次失败')
    expect(p.api.listAlTypesApi).toHaveBeenCalledTimes(1)
    expect(p.api.listAlDataApi).not.toHaveBeenCalled()
  })

  type Pane = Awaited<ReturnType<typeof mountTypePane>>
  const changes: [string, (p: Pane) => void, number][] = [
    ['离开', p => p.deactivate(), 0],
    ['离开再返回', p => { p.deactivate(); p.activate() }, 1],
    ['更换主体', p => { p.userStore.profile = { id: 'synthetic_other' } }, 0],
    ['会话换代', p => p.bumpGeneration(8), 0],
    ['登录已失效', p => { p.tokens.valid = false }, 0],
    ['撤权再恢复', p => {
      p.userStore.permissions = ['route:/home']
      p.userStore.permissions = [...READ_PERMS]
    }, 0],
  ]
  it.each(changes)('%s 后旧请求不接管焦点', async (_scenario, change, activationReads) => {
    const p = await mountTypePane()
    p.retry.focus()
    p.click()
    change(p)
    await p.finish()
    expect(p.doc.activeElement.tag).toBe('body')
    expect(p.api.listAlTypesApi).toHaveBeenCalledTimes(1)
    expect(p.api.listAlDataApi).toHaveBeenCalledTimes(activationReads)
  })
})
