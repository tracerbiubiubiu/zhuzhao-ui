import * as vue from 'vue'
import { describe, expect, it, vi } from 'vitest'
import { deferred, preparePage, renderPage, settle, setupPage } from '@/test/sfcHarness'
import tagsViewSource from './index.vue?raw'
import { HOME_PATH } from '@/router/routes'
import * as tagsViewHelper from './helper'
import * as cursorPager from '@/views/al/data/cursorPager'
import alSource from '@/views/al/data/index.vue?raw'
import type { AlCursor, AlDataDoc, AlTypeDef } from '@/api/al'

/**
 * 页签栏「重新加载」按钮 → 数据页请求的接线回归：渲染真实 TagsView 模板，经按钮
 * 绑定的 onClick（refreshTag——按钮与页签菜单同入口）触发，验证活动数据页当前页签
 * 页内刷新只发一次读取、沿精确已生效类型/真实筛选参数/当前页/原游标；未接入页面与
 * 非当前页签保持原 /redirect 分支。夹具注册表与 src/components/TagsView/tagRefresh.ts
 * 同签名同语义（真实模块由 tagRefresh.test.ts 单测与真实链路集成覆盖）。
 */
preparePage(tagsViewSource)
preparePage(alSource)

type AlPage = {
  selectedType: vue.Ref<string>
  list: vue.Ref<AlDataDoc[]>
  listError: vue.Ref<string>
  listStale: vue.Ref<boolean>
  listLoading: vue.Ref<boolean>
  page: vue.Ref<number>
  filt: { q: string; field: string; value: string }
  scheduleFiltFetch(): void
  retryList(): Promise<void>
  goNext(): void
  goPrev(): void
  refresh(expectedDetailSession?: number, filterScope?: 'applied' | 'visible'): Promise<void>
  onDelete(row: AlDataDoc): Promise<void>
}
const fields = [{ name: 'name', type: 'string', required: true }] as const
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
// 最小注册表夹具（两侧共用同一 Map——页面登记侧与 TagsView 查询侧打通）
const hooks = new Map<string, () => void | Promise<void>>()
const tagRefreshLib = {
  registerTagRefresh: (name: string, hook: () => void | Promise<void>) => {
    hooks.set(name, hook)
    return () => {
      if (hooks.get(name) === hook) hooks.delete(name)
    }
  },
  lookupTagRefresh: (name: unknown) => (typeof name === 'string' ? hooks.get(name) : undefined),
}

async function setupAlPage() {
  const api = {
    listAlTypesApi: vi.fn(),
    listAlDataApi: vi.fn().mockResolvedValue({ list: [], page_size: 20, next_cursor: null }),
    createAlDataApi: vi.fn().mockResolvedValue(row('9')),
    updateAlDataApi: vi.fn().mockResolvedValue(row('9')),
    deleteAlDataApi: vi.fn().mockResolvedValue(row('9')),
    restoreAlDataApi: vi.fn().mockResolvedValue(row('9')),
    exportAlDataApi: vi.fn(),
    importAlDataApi: vi.fn().mockResolvedValue({ rows: 1, deleted: 0, max_id: '9' }),
  }
  const definition: AlTypeDef = { type_name: 'match_2', fields: [...fields], status: 'active', version: 1, created_at: '', updated_at: '' }
  const messages = { success: vi.fn(), info: vi.fn(), error: vi.fn(), warning: vi.fn() }
  const components: Record<string, unknown> = {
    ElAlert: {}, ElButton: {}, ElCard: {}, ElCheckbox: {}, ElDescriptions: {}, ElDescriptionsItem: {},
    ElDialog: {}, ElDrawer: {}, ElEmpty: {}, ElForm: {}, ElFormItem: {}, ElInput: {}, ElInputNumber: {},
    ElOption: {}, ElSelect: {}, ElTable: {}, ElTableColumn: {}, ElTag: {},
  }
  const confirm = vi.fn().mockResolvedValue(undefined)
  const typesQuery = { data: vue.ref<{ list: AlTypeDef[]; total: number }>({ list: [definition], total: 1 }), error: vue.ref<unknown>(null), isLoading: vue.ref(false) }
  const userStore = vue.reactive({ profile: { id: 'u1' }, permissions: ['route:/al/data'] })
  const libs: Record<string, unknown> = {
    'element-plus': { ElMessage: messages, ElMessageBox: { confirm }, ...components },
    'vue-router': { useRouter: () => ({}) },
    '@tanstack/vue-query': { useQuery: () => typesQuery },
    '@vea/hooks': { useTableFit() {} },
    '@/api/al': api,
    './cursorPager': cursorPager,
    '@/common/auth/tokenStorage': { getSessionGeneration: () => 7, isLoggedIn: () => true, onSessionGenerationChange: () => () => {} },
    '@/store/modules/user': { useUserStore: () => userStore },
    '@/router/routePermission': { checkRoutePermission: () => ({ allow: true, degraded: false, reason: 'has-code' as const }) },
    '@/components/TagsView/tagRefresh': tagRefreshLib,
  }
  const { page } = setupPage<AlPage>(alSource, libs)
  page.selectedType.value = 'match_2'
  await vue.nextTick()
  await settle()
  return { page, api, confirm, components }
}

type TagViewLite = { path: string; fullPath: string; name?: string; query: Record<string, unknown>; hash: string; affix: boolean }
function setupTagsView(currentPath: string) {
  const router = {
    currentRoute: vue.ref({ path: currentPath, fullPath: currentPath, query: {}, hash: '' }),
    push: vi.fn().mockResolvedValue(undefined),
    replace: vi.fn().mockResolvedValue(undefined),
  }
  const tagsViewStore = vue.reactive({
    visitedViews: [] as TagViewLite[],
    addView: vi.fn(), removeView: vi.fn(), removeAllViews: vi.fn(),
    removeOtherViews: vi.fn(), removeLeftViews: vi.fn(), removeRightViews: vi.fn(),
    removeCachedView: vi.fn(), moveView: vi.fn(),
  })
  const libs: Record<string, unknown> = {
    'element-plus': { ElScrollbar: {} },
    'vue-router': { useRouter: () => router },
    'vue-i18n': { useI18n: () => ({ t: (k: string) => k }) },
    sortablejs: { create: vi.fn(() => ({ destroy() {} })) },
    '@/config/app': { appConfig: { ui: { tagsViewIcon: false } } },
    '@/components/ContextMenu/index.vue': {},
    '@/components/ContextMenu/types': {},
    '@/router/routes': { HOME_PATH },
    '@/store/modules/permission': { usePermissionStore: () => ({ routers: [] }) },
    '@/store/modules/tagsView': { useTagsViewStore: () => tagsViewStore, createTagView: vi.fn(() => undefined) },
    './helper': tagsViewHelper,
    './tagRefresh': tagRefreshLib,
  }
  const { page } = setupPage(tagsViewSource, libs)
  return { router, tagsViewStore, page }
}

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
const reloadButton = (vnode: unknown) =>
  findVNode(vnode, (v) => v.type === 'button' && (v.props as Record<string, unknown> | undefined)?.['aria-label'] === 'common.reload')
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
const alDataTag: TagViewLite = { path: '/al/data', fullPath: '/al/data', name: 'al_data', query: {}, hash: '', affix: false }

describe('页签「重新加载」按钮 → 活动数据页页内刷新（真实按钮绑定）', () => {
  it('已筛选第 2 页：沿生效类型/真实筛选/当前页/原游标只发一次读取，不清缓存不重入', async () => {
    vi.useFakeTimers()
    const { page, api } = await setupAlPage()
    // 应用筛选（真实防抖入口）→ 第 1 页；再翻到第 2 页
    api.listAlDataApi.mockResolvedValueOnce({ list: [row('1'), row('2')], page_size: 20, next_cursor: boundary('t1') })
    page.filt.q = 'match_2'
    page.scheduleFiltFetch()
    vi.advanceTimersByTime(300)
    await settle()
    expect(page.list.value.map((r) => r.id)).toEqual(['1', '2'])
    api.listAlDataApi.mockResolvedValueOnce({ list: [row('3')], page_size: 20, next_cursor: null })
    page.goNext()
    await settle()
    expect(page.page.value).toBe(2)

    const { router, tagsViewStore, page: tagsPage } = setupTagsView('/al/data')
    tagsViewStore.visitedViews = [alDataTag]
    api.listAlDataApi.mockClear().mockResolvedValueOnce({ list: [row('3b')], page_size: 20, next_cursor: null })
    const button = reloadButton(renderPage(tagsViewSource, tagsPage))
    expect(button).toBeTruthy()
    await (button!.props as { onClick: () => Promise<void> }).onClick()
    await settle()
    // 只发一次读取，参数=生效类型+真实筛选+当前页原游标（父提交红线：清缓存重入，0 次读）
    expect(api.listAlDataApi).toHaveBeenCalledTimes(1)
    expect(api.listAlDataApi.mock.lastCall?.[0]).toBe('match_2')
    expect(api.listAlDataApi.mock.lastCall?.[1]).toEqual({ page_size: 20, include_deleted: true, q: 'match_2', after_created_at: 't1', after_id: '1' })
    expect(page.list.value.map((r) => r.id)).toEqual(['3b'])
    expect(page.page.value).toBe(2)
    expect(page.listStale.value).toBe(false)
    expect(tagsViewStore.removeCachedView).not.toHaveBeenCalled()
    expect(router.replace).not.toHaveBeenCalled()
  })

  it('重新加载暂态失败保留旧行标旧数据，页内重试两次读参数完全相同且不重放已完成写', async () => {
    const { page, api, components } = await setupAlPage()
    api.listAlDataApi.mockResolvedValueOnce({ list: [row('1')], page_size: 20, next_cursor: null })
    await page.refresh()
    // 已绿场景回环：一次删除写成功，写后回读首页
    api.listAlDataApi.mockResolvedValueOnce({ list: [row('1b')], page_size: 20, next_cursor: null })
    await page.onDelete(page.list.value[0])
    expect(api.deleteAlDataApi).toHaveBeenCalledTimes(1)
    expect(page.list.value.map((r) => r.id)).toEqual(['1b'])

    const { router, tagsViewStore, page: tagsPage } = setupTagsView('/al/data')
    tagsViewStore.visitedViews = [alDataTag]
    api.listAlDataApi.mockClear().mockRejectedValueOnce(httpError(503, '合成刷新故障'))
    const button = reloadButton(renderPage(tagsViewSource, tagsPage))
    await (button!.props as { onClick: () => Promise<void> }).onClick()
    await settle()
    // 暂态失败：原行保留+旧数据标记，不回退 /redirect 重入
    expect(page.list.value.map((r) => r.id)).toEqual(['1b'])
    expect(page.listStale.value).toBe(true)
    expect(page.listError.value).toContain('合成刷新故障')
    expect(tagsViewStore.removeCachedView).not.toHaveBeenCalled()
    expect(router.replace).not.toHaveBeenCalled()
    // 页内重试（真实模板重试按钮）：与失败读取参数完全相同；已完成写不被重放
    const failedParams = api.listAlDataApi.mock.lastCall?.[1]
    api.listAlDataApi.mockClear().mockResolvedValueOnce({ list: [row('1c')], page_size: 20, next_cursor: null })
    const retryButton = findVNode(renderPage(alSource, page), (v) => v.type === components.ElButton && hasText('重试')(v))
    expect(retryButton).toBeTruthy()
    await (retryButton!.props as { onClick: () => Promise<void> }).onClick()
    await settle()
    expect(api.listAlDataApi).toHaveBeenCalledTimes(1)
    expect(api.listAlDataApi.mock.lastCall?.[1]).toEqual(failedParams)
    expect(failedParams).toEqual({ page_size: 20, include_deleted: true })
    expect(page.list.value.map((r) => r.id)).toEqual(['1c'])
    expect(api.deleteAlDataApi).toHaveBeenCalledTimes(1)
  })

  it('已生效筛选第 2 页+未生效草稿：页签刷新暂态失败标旧数据，模板重试按原读重发；新筛选生效后旧回包不采纳', async () => {
    vi.useFakeTimers()
    const { page, api, components } = await setupAlPage()
    // 已生效筛选 → 第 1 页 → 第 2 页
    api.listAlDataApi.mockResolvedValueOnce({ list: [row('1'), row('2')], page_size: 20, next_cursor: boundary('t1') })
    page.filt.q = 'match_2'
    page.scheduleFiltFetch()
    vi.advanceTimersByTime(300)
    await settle()
    api.listAlDataApi.mockResolvedValueOnce({ list: [row('3')], page_size: 20, next_cursor: null })
    page.goNext()
    await settle()
    expect(page.page.value).toBe(2)
    // 改草稿（防抖未到，尚未生效）后点页签刷新按钮
    page.filt.q = '新草稿'
    page.scheduleFiltFetch()
    const { tagsViewStore, page: tagsPage } = setupTagsView('/al/data')
    tagsViewStore.visitedViews = [alDataTag]
    api.listAlDataApi.mockClear().mockRejectedValueOnce(httpError(503, '合成刷新故障'))
    const button = reloadButton(renderPage(tagsViewSource, tagsPage))
    await (button!.props as { onClick: () => Promise<void> }).onClick()
    await settle()
    // 父提交红线：非 replay 回包被可见草稿守卫静默丢弃——旧行无「旧数据」标记、无重试入口
    expect(page.list.value.map((r) => r.id)).toEqual(['3'])
    expect(page.listStale.value).toBe(true)
    expect(page.listError.value).toContain('合成刷新故障')
    const retryButton = findVNode(renderPage(alSource, page), (v) => v.type === components.ElButton && hasText('重试')(v))
    expect(retryButton).toBeTruthy()
    // 页内模板重试按钮：与失败读取参数/游标完全相同（已生效筛选+当前页原游标）
    const retryRead = deferred<ListResult>()
    api.listAlDataApi.mockClear().mockReturnValueOnce(retryRead.promise)
    const retrying = (retryButton!.props as { onClick: () => Promise<void> }).onClick()
    await settle()
    expect(api.listAlDataApi.mock.lastCall?.[1]).toEqual({ page_size: 20, include_deleted: true, q: 'match_2', after_created_at: 't1', after_id: '1' })
    // 新筛选生效（防抖到点发起新范围读取）后，在途重试的旧回包不得采纳
    api.listAlDataApi.mockResolvedValueOnce({ list: [row('9')], page_size: 20, next_cursor: null })
    vi.advanceTimersByTime(300)
    await settle()
    expect(api.listAlDataApi.mock.lastCall?.[1]).toEqual({ page_size: 20, include_deleted: true, q: '新草稿' })
    retryRead.resolve({ list: [row('late-old')], page_size: 20, next_cursor: null })
    await retrying
    await settle()
    expect(page.list.value.map((r) => r.id)).toEqual(['9'])
    expect(page.listError.value).toBe('')
    expect(page.listStale.value).toBe(false)
  })

  it('已生效筛选第 2 页首读失败+未生效草稿：页签刷新沿已应用 match+原游标只读一次；草稿生效后发 match_24 首页无 cursor，旧迟到不进入', async () => {
    vi.useFakeTimers()
    const { page, api, components } = await setupAlPage()
    // 已生效筛选 match → 第 1 页成功（cursor t1）→ 第 2 页首读暂态失败（此页无成功行）
    api.listAlDataApi.mockResolvedValueOnce({ list: [row('1'), row('2')], page_size: 20, next_cursor: boundary('t1') })
    page.filt.q = 'match'
    page.scheduleFiltFetch()
    vi.advanceTimersByTime(300)
    await settle()
    api.listAlDataApi.mockRejectedValueOnce(httpError(503, '合成第 2 页故障'))
    page.goNext()
    await settle()
    expect(page.list.value).toEqual([])
    expect(page.listError.value).toContain('合成第 2 页故障')
    // 输入待防抖草稿 match_24，防抖到前点真实页签重新加载
    page.filt.q = 'match_24'
    page.scheduleFiltFetch()
    const { tagsViewStore, page: tagsPage } = setupTagsView('/al/data')
    tagsViewStore.visitedViews = [alDataTag]
    const reloadRead = deferred<ListResult>()
    api.listAlDataApi.mockClear().mockReturnValueOnce(reloadRead.promise)
    const button = reloadButton(renderPage(tagsViewSource, tagsPage))
    const reloading = (button!.props as { onClick: () => Promise<void> }).onClick()
    await settle()
    // 父提交红线：effectiveFilter 无成功行时回退草稿——发出新 q 配旧游标的混合读
    expect(api.listAlDataApi).toHaveBeenCalledTimes(1)
    expect(api.listAlDataApi.mock.lastCall?.[1]).toEqual({ page_size: 20, include_deleted: true, q: 'match', after_created_at: 't1', after_id: '1' })
    // 未成功+加载间无假空：零行、无错误标记、不渲染「暂无数据」
    expect(page.list.value).toEqual([])
    expect(page.listError.value).toBe('')
    expect(page.listStale.value).toBe(false)
    expect(page.listLoading.value).toBe(true)
    expect(findVNode(renderPage(alSource, page), (v) => v.type === components.ElEmpty && (v.props as { description?: string } | undefined)?.description === '暂无数据')).toBeUndefined()
    // 草稿生效：发 match_24 首页（无 cursor），结果正确落位
    api.listAlDataApi.mockResolvedValueOnce({ list: [row('9')], page_size: 20, next_cursor: null })
    vi.advanceTimersByTime(300)
    await settle()
    expect(api.listAlDataApi.mock.lastCall?.[1]).toEqual({ page_size: 20, include_deleted: true, q: 'match_24' })
    expect(page.list.value.map((r) => r.id)).toEqual(['9'])
    // 排定旧回包最后到：不进入新范围
    reloadRead.resolve({ list: [row('late')], page_size: 20, next_cursor: null })
    await reloading
    await settle()
    expect(page.list.value.map((r) => r.id)).toEqual(['9'])
    expect(page.listError.value).toBe('')
  })

  it('已失败第 2 页返回首页：仍按已生效筛选读取，不借未生效草稿', async () => {
    vi.useFakeTimers()
    const { page, api } = await setupAlPage()
    api.listAlDataApi.mockResolvedValueOnce({ list: [row('1'), row('2')], page_size: 20, next_cursor: boundary('t1') })
    page.filt.q = 'match'
    page.scheduleFiltFetch()
    vi.advanceTimersByTime(300)
    await settle()
    api.listAlDataApi.mockRejectedValueOnce(httpError(503, '合成第 2 页故障'))
    page.goNext()
    await settle()
    page.filt.q = 'match_24'
    page.scheduleFiltFetch()
    // 返回首页：已生效筛选（match），无游标（父提交红线：借草稿发 match_24）
    api.listAlDataApi.mockClear().mockResolvedValueOnce({ list: [row('1')], page_size: 20, next_cursor: null })
    page.goPrev()
    await settle()
    expect(api.listAlDataApi.mock.lastCall?.[1]).toEqual({ page_size: 20, include_deleted: true, q: 'match' })
  })

  it('未接入页内刷新的页签走原 /redirect 分支', async () => {
    await setupAlPage() // 登记的是 al_data
    const { router, tagsViewStore, page: tagsPage } = setupTagsView('/other')
    const otherTag: TagViewLite = { path: '/other', fullPath: '/other', name: 'other_page', query: {}, hash: '', affix: false }
    tagsViewStore.visitedViews = [otherTag]
    const button = reloadButton(renderPage(tagsViewSource, tagsPage))
    await (button!.props as { onClick: () => Promise<void> }).onClick()
    await settle()
    expect(tagsViewStore.removeCachedView).toHaveBeenCalledWith('other_page')
    expect(router.replace).toHaveBeenCalledWith({ path: '/redirect/other', query: {}, hash: '' })
  })

  it('非当前页签（已登记路由名）的刷新走原 /redirect 分支，不拦原行为', async () => {
    await setupAlPage()
    const { router, tagsViewStore, page: tagsPage } = setupTagsView('/home')
    tagsViewStore.visitedViews = [alDataTag]
    // 页签菜单「重新加载」同入口：refreshTag(view)——view 非当前活跃
    await (tagsPage as unknown as { refreshTag: (view?: TagViewLite) => Promise<void> }).refreshTag(alDataTag)
    await settle()
    expect(tagsViewStore.removeCachedView).toHaveBeenCalledWith('al_data')
    expect(router.replace).toHaveBeenCalledWith({ path: '/redirect/al/data', query: {}, hash: '' })
  })
})

function httpError(status: number, message?: string) {
  return { response: { status, data: { message } } }
}
