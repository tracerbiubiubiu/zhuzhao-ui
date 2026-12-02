import * as vue from 'vue'
import { describe, expect, it, vi } from 'vitest'
import type { AlCursor, AlDataDoc, AlFieldDef, AlTypeDef } from '@/api/al'
import { deferred, httpError, preparePage, settle, setupPage } from '@/test/sfcHarness'
import * as cursorPager from './cursorPager'
import source from './index.vue?raw'

/**
 * AL 数据页失败恢复（Core 合同 phase6/frontend-page-family-detail.md §4——
 * ALData_FailedRefreshRetainsSameContextRows / ALWrite_SaveSuccessRefreshFailureDoesNotRepeat）：
 * 同作用域刷新失败保留旧行并标「旧数据」，首读失败/成功空集/终态撤权分别展示；
 * 换类型/有效筛选/页号清旧行与作用域，防抖期间迟到旧响应不回填；写后回读失败重试只重读。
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

// 编译并执行真实页面 setup；仅替换网络、路由和渲染依赖，保留 Vue 状态与页面提交逻辑。
async function setup(overrides: { listAlDataApi?: ReturnType<typeof vi.fn> } = {}) {
  const api = {
    listAlTypesApi: vi.fn(),
    listAlDataApi: overrides.listAlDataApi ?? vi.fn().mockResolvedValue({ list: [], page_size: 20, next_cursor: null }),
    createAlDataApi: vi.fn().mockResolvedValue(row('9')),
    updateAlDataApi: vi.fn().mockResolvedValue(row('9')),
    deleteAlDataApi: vi.fn().mockResolvedValue(row('9')),
    restoreAlDataApi: vi.fn().mockResolvedValue(row('9')),
    exportAlDataApi: vi.fn(),
    importAlDataApi: vi.fn().mockResolvedValue({ rows: 1, deleted: 0, max_id: '9' }),
  }
  const definition: AlTypeDef = { type_name: 'synthetic_edit', fields, status: 'active', version: 1, created_at: '', updated_at: '' }
  const messages = { success: vi.fn(), info: vi.fn(), error: vi.fn(), warning: vi.fn() }
  const confirm = vi.fn().mockResolvedValue(undefined)
  const typesQuery = { data: vue.ref<{ list: AlTypeDef[]; total: number }>({ list: [definition], total: 1 }), error: vue.ref<unknown>(null), isLoading: vue.ref(false) }
  const libs: Record<string, unknown> = {
    'element-plus': { ElMessage: messages, ElMessageBox: { confirm } },
    'vue-router': { useRouter: () => ({}) },
    '@tanstack/vue-query': { useQuery: () => typesQuery },
    '@vea/hooks': { useTableFit() {} },
    '@/api/al': api,
    './cursorPager': cursorPager,
  }
  const { page, lifecycle } = setupPage<ListPage>(source, libs)
  page.selectedType.value = 'synthetic_edit'
  await vue.nextTick()
  await settle()
  return { page, api, messages, activate: () => lifecycle.activate() }
}

describe('AL 数据页同作用域刷新失败保留旧行', () => {
  it.each(['refresh', 'activate'] as const)('同一查询刷新遇暂态 503：保留旧行与该页分页并标旧数据；重试按当前页实际参数只重读（%s 入口）', async (entry) => {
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

    // 重试：以失败读取的当前页与实际参数重读（首页=无游标、无筛选），只读不写
    api.listAlDataApi.mockClear().mockResolvedValueOnce({ list: [row('3')], page_size: 20, next_cursor: null })
    await page.retryList()
    expect(api.listAlDataApi).toHaveBeenCalledTimes(1)
    expect(api.listAlDataApi.mock.lastCall?.[0]).toBe('synthetic_edit')
    expect(api.listAlDataApi.mock.lastCall?.[1]).toEqual({ page_size: 20, include_deleted: true })
    expect(page.list.value.map((r) => r.id)).toEqual(['3'])
    expect(page.listStale.value).toBe(false)
    expect(page.listError.value).toBe('')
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

describe('AL 数据页失败三态与终态撤权', () => {
  it('首读失败不显示无数据，重试成功空集清错误——错误/空集/旧数据三态区分', async () => {
    const listApi = vi.fn().mockRejectedValueOnce(httpError(503, '合成首读故障')).mockResolvedValue({ list: [], page_size: 20, next_cursor: null })
    const { page } = await setup({ listAlDataApi: listApi })
    expect(page.list.value).toEqual([])
    expect(page.listError.value).toContain('合成首读故障')
    expect(page.listStale.value).toBe(false)
    await page.retryList()
    expect(page.listError.value).toBe('')
    expect(page.list.value).toEqual([])
    expect(page.listStale.value).toBe(false)
  })

  it.each([401, 403, 404] as const)('终态 %s 读失败清旧行：错误保留但不标旧数据', async (status) => {
    const { page, api } = await setup()
    api.listAlDataApi.mockResolvedValueOnce({ list: [row('1')], page_size: 20, next_cursor: boundary('t1') })
    await page.refresh()
    expect(page.list.value).toHaveLength(1)
    api.listAlDataApi.mockRejectedValueOnce(httpError(status, '合成终态故障'))
    await page.refresh()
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
