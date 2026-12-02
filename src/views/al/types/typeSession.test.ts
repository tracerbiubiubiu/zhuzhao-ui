import { QueryClient, QueryObserver } from '@tanstack/vue-query'
import { isRef, onScopeDispose, reactive, shallowRef, unref, watchEffect } from 'vue'
import * as vue from 'vue'
import { renderToString } from 'vue/server-renderer'
import { ElConfigProvider, ElPagination, ElTable } from 'element-plus'
import zhCn from 'element-plus/es/locale/lang/zh-cn.mjs'
import { describe, expect, it, vi } from 'vitest'
import { preparePage, setupPage, renderPage, findNode, deferred, httpError, settle } from '@/test/sfcHarness'
import { SessionChangedError } from '@/common/auth/tokenStorage'
import { checkRoutePermission } from '@/router/routePermission'
import * as queryReadState from '@/utils/queryReadState'
import source from './index.vue?raw'
preparePage(source)

/** 管理页范围化读键（与数据页既有 ['al','types'] 并存隔离） */
const scopeKey = (gen: number, id: string, allow: boolean) => ['al', 'types', JSON.stringify([gen, id, allow])]
/** 适配器用：解包顶层 reactive 选项（queryKey/enabled 为 computed——真 useQuery 内部同款语义） */
const unrefOptions = (options: any): any =>
  Object.fromEntries(Object.entries(options).map(([key, value]) => [key, isRef(value) ? unref(value) : value]))

/** 物化模板 VNode 子树（slot 物化，异常跳过）后按谓词取节点（dataPageRecovery 同款） */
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
    const kids = (node as { children?: unknown }).children
    if (typeof kids === 'string') out.push(kids)
    else if (Array.isArray(kids)) stack.push(...(kids as unknown[]))
    else if (kids && typeof kids === 'object') {
      for (const [name, slot] of Object.entries(kids as Record<string, unknown>)) {
        if (name !== '_' && typeof slot === 'function') {
          let inner: unknown
          try { inner = (slot as (scope?: unknown) => unknown)({ row: {} }) } catch { continue }
          if (Array.isArray(inner)) stack.push(...(inner as unknown[]))
          else stack.push(inner)
        }
      }
    }
  }
  return out
}
/** 真实 EP SSR（ElConfigProvider 注入真实 zh-cn locale——不依赖表面属性或纯 locale 常量） */
async function renderRealHtml(vnode: unknown): Promise<string> {
  return renderToString(vue.createSSRApp({
    render: () => vue.h(ElConfigProvider, { locale: zhCn }, () => vnode),
  }))
}

const row = (type_name: string) => ({ type_name, fields: [{ name: 'name', type: 'string' }], version: 1, status: 'active', created_at: '2026-01-01T00:00:00Z', updated_at: '2026-01-01T00:00:00Z' })
/** 合成读取：排队次数=真实尝试次数（retry:1 口径——503 重试一次，明确拒绝不重试） */
const ok = (list: unknown[]) => async () => ({ list, total: list.length })
const fail = (err: unknown) => async () => { throw err }

function setup(initialReads: Array<() => Promise<unknown>> = [], shared?: { client: QueryClient }, realEl = false) {
  const api = { listAlTypesApi: vi.fn(), listAlTypeHistoryApi: vi.fn(), registerAlTypeApi: vi.fn(), evolveAlTypeApi: vi.fn() }
  for (const read of initialReads) api.listAlTypesApi.mockImplementationOnce(read)
  const message = { success: vi.fn() }
  // 会话/主体/路由读权现行信号（al/data readScope 同源，测试内可控）
  const session = { generation: 1, watchers: [] as Array<() => void> }
  const userState = reactive({ profile: { id: 'u-1' }, permissions: ['route:/al/types'] as string[] })
  // 真实 QueryClient/QueryObserver（口径同 plugins/vueQuery：retry:1、不焦点重拉、staleTime
  // 30s；retryDelay:0 仅压缩重试等待墙钟——次数/终态语义不变）——观察者旧结果如实保留
  // （复核复现同款），键隔离/守卫/缓存收口的真实行为都在此驱动
  const client = shared?.client ?? new QueryClient({ defaultOptions: { queries: { retry: 1, retryDelay: 0, refetchOnWindowFocus: false, staleTime: 30_000 } } })
  const elComponents: Record<string, unknown> = {
    ...Object.fromEntries(['ElAlert', 'ElCard', 'ElDrawer', 'ElFormItem', 'ElInput', 'ElEmpty', 'ElInputNumber', 'ElPagination', 'ElSwitch', 'ElTable', 'ElTableColumn', 'ElTag', 'ElSelect', 'ElOption'].map(name => [name, { name }])),
    ElMessage: message, ElDialog: { name: 'dialog' }, ElForm: { name: 'form' }, ElButton: { name: 'button' },
  }
  // 仅目标组件给真实实现（SSR 实际执行 EP 空态/分页——dataPageRecovery 同款）
  if (realEl) { elComponents.ElTable = ElTable; elComponents.ElPagination = ElPagination }
  const { page, lifecycle } = setupPage(source, {
    '@/api/al': api,
    '@/utils/queryReadState': queryReadState,
    '@/common/auth/tokenStorage': {
      getSessionGeneration: () => session.generation,
      isLoggedIn: () => true,
      onSessionGenerationChange: (fn: () => void) => { session.watchers.push(fn); return () => { session.watchers = session.watchers.filter(f => f !== fn) } },
      SessionChangedError,
    },
    '@/store/modules/user': { useUserStore: () => userState },
    '@/router/routePermission': { checkRoutePermission },
    'element-plus': elComponents,
    '@tanstack/vue-query': {
      // 组件真实 useQuery 入口绑定到真 observer：reactive queryKey/enabled 经 setOptions
      // 如实再绑定（键切换/启停与 TanStack 一致），可观察字段与通知链路如实转发
      useQuery: (rawOptions: any) => {
        const observer = new QueryObserver(client, unrefOptions(rawOptions))
        const initial = observer.getCurrentResult()
        const bound = {
          data: shallowRef<any>(initial.data),
          dataUpdatedAt: shallowRef<number>(initial.dataUpdatedAt),
          error: shallowRef<any>(initial.error),
          isLoading: shallowRef(initial.isLoading),
          isFetching: shallowRef(initial.isFetching),
          refetch: () => observer.refetch() as unknown as Promise<unknown>,
        }
        const stop = observer.subscribe((result: any) => {
          bound.data.value = result.data
          bound.dataUpdatedAt.value = result.dataUpdatedAt
          bound.error.value = result.error
          bound.isLoading.value = result.isLoading
          bound.isFetching.value = result.isFetching
        })
        const stopOptions = watchEffect(() => { observer.setOptions(unrefOptions(rawOptions)) })
        onScopeDispose(() => { stop(); stopOptions() })
        return bound
      },
      useQueryClient: () => client,
    },
  })
  page.formRef.value = { validate: async () => true }
  return {
    page, api, message, lifecycle, client,
    userState,
    bumpGeneration() { session.generation += 1; session.watchers.forEach(fn => fn()) },
    revokeTypesRead() { userState.permissions = ['route:/home'] },
  }
}

describe('活动类型目标及编辑会话', () => {
  it.each(['create', 'evolve'])('%s 校验及保存未结束时真实模板锁住表单、字段增删和关闭；新会话恢复输入', async mode => {
    const { page, api } = setup()
    const validation = deferred(), writing = deferred()
    if (mode === 'create') {
      api.registerAlTypeApi.mockReturnValueOnce(writing.promise)
      page.openCreate()
      page.editorForm.type_name = 'new_type'
      page.editorForm.fields[0].name = 'name'
    } else {
      api.evolveAlTypeApi.mockReturnValueOnce(writing.promise)
      page.openEvolve(row('a'))
    }
    page.editorForm.fields.push({ name: 'second', type: 'string', required: false })
    page.formRef.value.validate = () => validation.promise
    const save = page.submitEditor()
    const assertLocked = (locked: boolean) => {
      const dialog = findNode(renderPage(source, page), n => n.type?.name === 'dialog')
      const body = { children: dialog.children.default() }
      const form = findNode(body, n => n.type?.name === 'form')
      expect(form.props.disabled).toBe(locked)
      const typeName = findNode({ children: findNode({ children: form.children.default() }, n => n.type?.name === 'ElFormItem' && n.props?.label === '类型名').children.default() }, n => n.type?.name === 'ElInput')
      expect(typeName.props.disabled).toBe(locked || page.editorMode.value === 'evolve')
      expect(dialog.props['close-on-press-escape']).toBe(!locked)
      expect(dialog.props['show-close']).toBe(!locked)
      const fields = { children: findNode({ children: form.children.default() }, n => n.type?.name === 'ElFormItem' && n.props?.label === '字段定义').children.default() }
      const add = findNode(fields, n => n.type?.name === 'button' && n.children?.default?.()?.some((v: any) => v.children === '+ 添加字段'))
      expect(add.props.disabled).toBe(locked)
      const remove = findNode(fields, n => n.type?.name === 'button' && n.props?.class === 'ml-auto')
      expect(remove.props.disabled).toBe(locked || page.editorForm.fields.length <= 1)
      const cancel = dialog.children.footer()[0]
      expect(cancel.props.disabled).toBe(locked)
    }
    assertLocked(true)
    const before = page.editorForm.fields.map((field: any) => ({ ...field }))
    page.addFieldRow()
    page.removeFieldRow(0)
    expect(page.editorForm.fields).toEqual(before)
    page.closeEditor()
    expect(page.editorVisible.value).toBe(true)
    validation.resolve(true)
    await settle()
    assertLocked(true)
    writing.reject(httpError(503))
    await save
    assertLocked(false)
    page.openCreate()
    assertLocked(false)
  })

  it.each(['success', 'failure'])('旧保存 %s 不占用新会话保存锁，迟到回包也不释放新锁', async outcome => {
    const { page, api } = setup()
    const old = deferred(), next = deferred()
    api.evolveAlTypeApi.mockReturnValueOnce(old.promise).mockReturnValueOnce(next.promise)
    page.openEvolve(row('a'))
    const first = page.submitEditor()
    await settle()
    page.editorVisible.value = false
    page.openEvolve(row('b'))
    page.editorForm.fields[0].name = 'next_draft'
    const second = page.submitEditor()
    await settle()
    expect(api.evolveAlTypeApi).toHaveBeenCalledTimes(2)
    expect(page.editorSaving.value).toBe(true)
    if (outcome === 'success') old.resolve({})
    else old.reject(httpError(503))
    await first
    expect(page.editorVisible.value).toBe(true)
    expect(page.editorForm.fields[0].name).toBe('next_draft')
    expect(page.editorSaving.value).toBe(true)
    await page.submitEditor()
    expect(api.evolveAlTypeApi).toHaveBeenCalledTimes(2)
    page.closeEditor()
    expect(page.editorVisible.value).toBe(true)
    next.resolve({})
    await second
    expect(page.editorVisible.value).toBe(false)
  })

  it('切类型后历史迟到不覆盖当前内容或 loading', async () => {
    const { page, api } = setup()
    const old = deferred(), next = deferred()
    api.listAlTypeHistoryApi.mockReturnValueOnce(old.promise).mockReturnValueOnce(next.promise)
    const first = page.openHistory(row('a'))
    const second = page.openHistory(row('b'))
    old.resolve({ list: [{ version: 1 }] })
    await first
    expect(page.historyRows.value).toEqual([])
    expect(page.historyLoading.value).toBe(true)
    next.resolve({ list: [{ version: 2 }] })
    await second
    expect(page.historyRows.value).toEqual([{ version: 2 }])
  })
  it('历史失败持续显示，成功空结果清除错误', async () => {
    const { page, api } = setup()
    api.listAlTypeHistoryApi.mockRejectedValueOnce(httpError(503, '历史暂不可用')).mockResolvedValueOnce({ list: [] })
    await page.openHistory(row('a'))
    expect((page.historyError?.value ?? '')).toContain('历史暂不可用')
    await page.openHistory(row('a'))
    expect((page.historyError?.value ?? '')).toBe('')
  })
  it.each(['success', 'failure'])('旧保存%s不关闭或污染重开的草稿', async outcome => {
    const { page, api, message } = setup()
    const old = deferred()
    api.evolveAlTypeApi.mockReturnValueOnce(old.promise)
    page.openEvolve(row('a'))
    const save = page.submitEditor()
    await settle()
    page.editorVisible.value = false
    page.openEvolve(row('b'))
    page.editorForm.fields[0].name = 'new_draft'
    if (outcome === 'success') old.resolve({})
    else old.reject(httpError(409, '旧版本冲突'))
    await save
    expect(page.editorVisible.value).toBe(true)
    expect(page.editorForm.fields[0].name).toBe('new_draft')
    expect(page.editorError.value).toBe('')
    expect(message.success).not.toHaveBeenCalled()
  })
  it('等待校验时重开不向新目标写入，重复点击只发一次', async () => {
    const { page, api } = setup()
    const validation = deferred()
    page.openEvolve(row('a'))
    page.formRef.value.validate = () => validation.promise
    const save = page.submitEditor()
    page.openEvolve(row('b'))
    validation.resolve(true)
    await save
    expect(api.evolveAlTypeApi).not.toHaveBeenCalled()
    page.formRef.value.validate = async () => true
    api.evolveAlTypeApi.mockReturnValue(deferred().promise)
    await Promise.all([page.submitEditor(), page.submitEditor()].map(p => Promise.race([p, settle()])))
    expect(api.evolveAlTypeApi).toHaveBeenCalledTimes(1)
  })
})

it('历史 A→B→A 最新响应先结束，旧成功和错误均不能覆盖', async () => {
  const { page, api } = setup()
  const a = deferred(), b = deferred(), current = deferred()
  api.listAlTypeHistoryApi.mockReturnValueOnce(a.promise).mockReturnValueOnce(b.promise).mockReturnValueOnce(current.promise)
  const p = page.openHistory(row('a')), q = page.openHistory(row('b')), r = page.openHistory(row('a'))
  current.resolve({ list: [{ version: 3 }] })
  await r
  b.reject(httpError(403))
  a.resolve({ list: [{ version: 1 }] })
  await Promise.all([p, q])
  expect(page.historyRows.value).toEqual([{ version: 3 }])
  expect(page.historyError.value).toBe('')
})
it('关闭历史后旧错误不污染同目标重开，关闭编辑后旧成功不弹提示', async () => {
  const { page, api, message } = setup()
  const old = deferred()
  api.listAlTypeHistoryApi.mockReturnValueOnce(old.promise).mockResolvedValueOnce({ list: [] })
  const p = page.openHistory(row('a'))
  page.historyVisible.value = false
  await page.openHistory(row('a'))
  old.reject(httpError(503))
  await p
  expect(page.historyError.value).toBe('')
  const writing = deferred()
  api.evolveAlTypeApi.mockReturnValueOnce(writing.promise)
  page.openEvolve(row('a'))
  const save = page.submitEditor()
  await settle()
  page.editorVisible.value = false
  writing.resolve({})
  await save
  expect(message.success).not.toHaveBeenCalled()
})

it('类型清单首读拒绝不冒充无类型，成功空集清错误', async () => {
  const { page, api } = setup([fail(httpError(403))])
  await settle()
  expect(page.rows.value).toEqual([])
  expect(page.typesError?.value ?? '').toContain('无权')
  api.listAlTypesApi.mockResolvedValueOnce({ list: [], total: 0 })
  await page.typesQuery.refetch()
  await settle()
  expect(page.typesError.value).toBe('')
  expect(page.rows.value).toEqual([])
})

describe('类型清单刷新恢复（同范围暂态留旧标旧；确定失败清行）', () => {
  it('首次成功有行，同范围 503 回读失败保留全部行并标陈旧，筛选沿旧数据不变，页内重试只重发读取', async () => {
    const { page, api } = setup([ok([row('alpha'), row('beta')])])
    await settle()
    expect(page.rows.value.map((t: any) => t.type_name)).toEqual(['alpha', 'beta'])
    expect(page.typesError.value).toBe('')
    expect(page.typesStale.value).toBe(false)
    api.listAlTypesApi.mockImplementationOnce(fail(httpError(503, '类型服务暂不可用')))
      .mockImplementationOnce(fail(httpError(503, '类型服务暂不可用')))
    await page.typesQuery.refetch()
    // 复核前父提交此处清单已被错误清空（rows=[]）——错误不冒充零条
    expect(page.rows.value.map((t: any) => t.type_name)).toEqual(['alpha', 'beta'])
    expect(page.typesError.value).toContain('刷新失败')
    expect(page.typesError.value).toContain('类型服务暂不可用')
    expect(page.typesError.value).toContain('上次更新')
    expect(page.typesStale.value).toBe(true)
    // 客户端筛选/分页沿保留的旧行照常（类型清单无服务端分页/游标——口径不变）
    page.typeFilter.value = 'alpha'
    expect(page.filteredRows.value.map((t: any) => t.type_name)).toEqual(['alpha'])
    page.typeFilter.value = ''
    // 可见标旧：「旧数据」tag + 警告级 alert；重试沿现有页内重读入口
    const vnode = renderPage(source, page)
    const card = findNode(vnode, n => n.type?.name === 'ElCard')
    const body = { children: card.children.default() }
    expect(findNode(body, n => n.props?.['data-testid'] === 'al-types-stale')).toBeTruthy()
    expect(findNode(body, n => n.type?.name === 'ElAlert')?.props.type).toBe('warning')
    api.listAlTypesApi.mockImplementationOnce(ok([row('alpha'), row('beta'), row('gamma')]))
    await page.typesQuery.refetch()
    await settle()
    expect(page.rows.value.map((t: any) => t.type_name)).toEqual(['alpha', 'beta', 'gamma'])
    expect(page.typesError.value).toBe('')
    expect(page.typesStale.value).toBe(false)
  })

  it('首读 503 无快照可保：失败不冒充无类型也不标旧，成功空集清错误', async () => {
    const { page, api } = setup([fail(httpError(503, '首读暂不可用')), fail(httpError(503, '首读暂不可用'))])
    // 首读挂载自动读取含 retry 链路——等终态错误出现再断言
    await vi.waitFor(() => expect(page.typesError.value).toContain('首读暂不可用'))
    expect(page.rows.value).toEqual([])
    expect(page.typesError.value).toContain('首读暂不可用')
    expect(page.typesError.value).not.toContain('刷新失败')
    expect(page.typesStale.value).toBe(false)
    api.listAlTypesApi.mockImplementationOnce(ok([]))
    await page.typesQuery.refetch()
    await settle()
    expect(page.rows.value).toEqual([])
    expect(page.typesError.value).toBe('')
    expect(page.typesStale.value).toBe(false)
  })

  it('403 即清旧行与共享缓存不留旧清单，授权恢复仅显新回读', async () => {
    const { page, api, client } = setup([ok([row('old')])])
    await settle()
    expect(page.rows.value).toHaveLength(1)
    api.listAlTypesApi.mockImplementationOnce(fail(httpError(403)))
    await page.typesQuery.refetch()
    await settle()
    expect(page.rows.value).toEqual([])
    expect(page.typesError.value).toContain('无权')
    expect(client.getQueryData(scopeKey(1, 'u-1', true))).toBeUndefined()
    api.listAlTypesApi.mockImplementationOnce(ok([row('new')]))
    await page.typesQuery.refetch()
    await settle()
    expect(page.rows.value.map((t: any) => t.type_name)).toEqual(['new'])
    expect(page.typesError.value).toBe('')
    expect(page.typesStale.value).toBe(false)
  })

  it('确定性 404 清行不标旧（仅暂态可留行），新成功回读才重挂', async () => {
    const { page, api } = setup([ok([row('alpha')])])
    await settle()
    expect(page.rows.value).toHaveLength(1)
    api.listAlTypesApi.mockImplementationOnce(fail(httpError(404, '类型不存在')))
      .mockImplementationOnce(fail(httpError(404, '类型不存在')))
    await page.typesQuery.refetch()
    await settle()
    // 确定失败：清旧行+错误级提示，不借「旧数据」标旧（复核前此处保行并标旧）
    expect(page.rows.value).toEqual([])
    expect(page.typesError.value).toContain('类型不存在')
    expect(page.typesError.value).not.toContain('刷新失败')
    expect(page.typesStale.value).toBe(false)
    api.listAlTypesApi.mockImplementationOnce(ok([row('beta')]))
    await page.typesQuery.refetch()
    await settle()
    expect(page.rows.value.map((t: any) => t.type_name)).toEqual(['beta'])
    expect(page.typesError.value).toBe('')
  })

  it('回读挂起期旧行与标旧保持不闪空，回包落定才更新', async () => {
    const { page, api } = setup([ok([row('keep')])])
    await settle()
    api.listAlTypesApi.mockImplementationOnce(fail(httpError(503))).mockImplementationOnce(fail(httpError(503)))
    await page.typesQuery.refetch()
    expect(page.typesStale.value).toBe(true)
    const slow = deferred()
    api.listAlTypesApi.mockImplementationOnce(() => slow.promise)
    const retrying = page.typesQuery.refetch()
    await settle()
    expect(page.typesQuery.isFetching.value).toBe(true)
    expect(page.rows.value.map((t: any) => t.type_name)).toEqual(['keep'])
    expect(page.typesStale.value).toBe(true)
    slow.resolve({ list: [row('keep'), row('fresh')], total: 2 })
    await settle()
    expect(page.typesQuery.isFetching.value).toBe(false)
    expect(page.rows.value.map((t: any) => t.type_name)).toEqual(['keep', 'fresh'])
    expect(page.typesStale.value).toBe(false)
    await retrying
  })

  it('注册成功后回读故障只重读：invalidate 链路自动回读不重复写', async () => {
    const { page, api, message } = setup([ok([row('exists')])])
    await settle()
    api.registerAlTypeApi.mockResolvedValueOnce({})
    api.listAlTypesApi.mockImplementationOnce(fail(httpError(503, '回读暂不可用')))
      .mockImplementationOnce(fail(httpError(503, '回读暂不可用')))
    page.openCreate()
    page.editorForm.type_name = 'fresh_type'
    page.editorForm.fields[0].name = 'name'
    await page.submitEditor()
    expect(message.success).toHaveBeenCalledWith('类型「fresh_type」已注册')
    expect(api.registerAlTypeApi).toHaveBeenCalledTimes(1)
    // 写成功 invalidate 触发的同键回读已故障（含 retry 链路）：清单沿旧快照保留并标旧
    await vi.waitFor(() => expect(page.typesStale.value).toBe(true))
    expect(page.rows.value.map((t: any) => t.type_name)).toEqual(['exists'])
    expect(page.typesStale.value).toBe(true)
    expect(page.typesError.value).toContain('刷新失败')
    api.listAlTypesApi.mockImplementationOnce(ok([row('exists'), row('fresh_type')]))
    await page.refresh()
    await settle()
    expect(api.registerAlTypeApi).toHaveBeenCalledTimes(1)
    expect(page.rows.value.map((t: any) => t.type_name)).toEqual(['exists', 'fresh_type'])
    expect(page.typesError.value).toBe('')
  })

  it('首读在途挂起：loading 不冒充结果，落位前清单为空', async () => {
    const slow = deferred()
    const { page } = setup([() => slow.promise])
    await settle()
    expect(page.typesQuery.isLoading.value).toBe(true)
    expect(page.rows.value).toEqual([])
    expect(page.typesError.value).toBe('')
    slow.resolve({ list: [row('later')], total: 1 })
    await settle()
    expect(page.typesQuery.isLoading.value).toBe(false)
    expect(page.rows.value.map((t: any) => t.type_name)).toEqual(['later'])
  })
})

describe('类型清单读取范围（会话代次/主体/路由读码——键隔离，同范围才暴露成功行）', () => {
  it('换号即切键清旧管理键条目，新代次由键切换自动读落位', async () => {
    const { page, api, client, bumpGeneration } = setup([ok([row('a-gen1')])])
    await settle()
    expect(page.rows.value.map((t: any) => t.type_name)).toEqual(['a-gen1'])
    api.listAlTypesApi.mockImplementationOnce(ok([row('b-gen2')]))
    bumpGeneration()
    // 键切换由 TanStack 承载：新键无数据自动读，旧行不跨范围暴露，旧条目即清
    await vi.waitFor(() => expect(page.rows.value.map((t: any) => t.type_name)).toEqual(['b-gen2']))
    expect(page.typesError.value).toBe('')
    expect(page.typesStale.value).toBe(false)
    expect(client.getQueryData(scopeKey(1, 'u-1', true))).toBeUndefined()
    expect(client.getQueryData(scopeKey(2, 'u-1', true))).toEqual({ list: [row('b-gen2')], total: 1 })
  })

  it('撤读权即清本页条目且不补发新读，数据页既有键条目不动；恢复授权新成功为准', async () => {
    const { page, api, client, userState, revokeTypesRead } = setup([ok([row('secret')])], undefined, true)
    await settle()
    expect(page.rows.value.map((t: any) => t.type_name)).toEqual(['secret'])
    // 数据页既有键独立条目（al/data 同键）
    client.setQueryData(['al', 'types'], { list: [row('data-page')], total: 1 })
    const callsAfterLoad = api.listAlTypesApi.mock.calls.length
    revokeTypesRead()
    await settle()
    expect(page.rows.value).toEqual([])
    expect(page.typesError.value).toBe('')
    expect(page.typesStale.value).toBe(false)
    // 撤权只清本页管理键条目，数据页条目原样，且不补发新读
    expect(client.getQueryData(['al', 'types'])).toEqual({ list: [row('data-page')], total: 1 })
    expect(client.getQueryData(scopeKey(1, 'u-1', false))).toBeUndefined()
    expect(api.listAlTypesApi.mock.calls.length).toBe(callsAfterLoad)
    // 停用闲置（无在途新读）不渲染虚假态：无错误空态表格、未知分页或虚假加载文字
    const revokedView = renderPage(source, page)
    expect(findVNode(revokedView, (v: any) => (v.props as Record<string, unknown> | undefined)?.role === 'status')).toBeUndefined()
    expect(findVNode(revokedView, (v: any) => v.type === ElTable)).toBeUndefined()
    expect(findVNode(revokedView, (v: any) => v.type === ElPagination)).toBeUndefined()
    // 恢复授权：enabled 恢复自动读，旧条目已清——以新成功为准（不显示撤权前旧行）
    userState.permissions = ['route:/al/types']
    api.listAlTypesApi.mockImplementationOnce(ok([row('fresh')]))
    await vi.waitFor(() => expect(page.rows.value.map((t: any) => t.type_name)).toEqual(['fresh']))
    expect(page.typesError.value).toBe('')
  })

  it('同范围鲜缓存复用挂载只显示不发读', async () => {
    const first = setup([ok([row('cached')])])
    await settle()
    expect(first.page.rows.value.map((t: any) => t.type_name)).toEqual(['cached'])
    expect(first.api.listAlTypesApi).toHaveBeenCalledTimes(1)
    const second = setup([], { client: first.client })
    await settle()
    // 鲜缓存（staleTime 30s 现行口径）挂载直接显示，不重发读——沿用既有缓存命中行为
    expect(second.page.rows.value.map((t: any) => t.type_name)).toEqual(['cached'])
    expect(second.api.listAlTypesApi).toHaveBeenCalledTimes(0)
  })

  it('写成功沿既有前缀失效：管理键自动重读，数据页旧键同失效', async () => {
    const { page, api, client, message } = setup([ok([row('exists')])])
    await settle()
    client.setQueryData(['al', 'types'], { list: [row('data-page')], total: 1 })
    expect(client.getQueryState(['al', 'types'])!.isInvalidated).toBe(false)
    api.registerAlTypeApi.mockResolvedValueOnce({})
    api.listAlTypesApi.mockImplementationOnce(ok([row('exists'), row('fresh_type')]))
    page.openCreate()
    page.editorForm.type_name = 'fresh_type'
    page.editorForm.fields[0].name = 'name'
    await page.submitEditor()
    expect(message.success).toHaveBeenCalledWith('类型「fresh_type」已注册')
    expect(api.registerAlTypeApi).toHaveBeenCalledTimes(1)
    // 前缀失效联动：管理键重读落位（两页保持现行写后刷新）
    await vi.waitFor(() => expect(page.rows.value.map((t: any) => t.type_name)).toEqual(['exists', 'fresh_type']))
    expect(client.getQueryState(['al', 'types'])!.isInvalidated).toBe(true)
    expect(page.typesError.value).toBe('')
  })

  it('撤权落在重试链路内：守卫发出前生效，重试不再触发 API', async () => {
    const slow = deferred()
    const { page, api, revokeTypesRead } = setup([() => slow.promise])
    await settle()
    slow.reject(httpError(503))
    // 同步撤权先于 retryDelay(0) 的重试——守卫在发出前拦截（父上重试仍会发出第 2 次）
    revokeTypesRead()
    await vi.waitFor(() => expect(page.typesQuery.isFetching.value).toBe(false))
    expect(api.listAlTypesApi).toHaveBeenCalledTimes(1)
    expect(page.rows.value).toEqual([])
  })

  it('旧代次成功回包后到不带回旧行，新代次键切换自动读落位', async () => {
    const oldRead = deferred()
    const { page, api, bumpGeneration } = setup([() => oldRead.promise])
    await settle()
    expect(page.rows.value).toEqual([])
    api.listAlTypesApi.mockImplementationOnce(ok([row('fresh-gen2')]))
    bumpGeneration()
    oldRead.resolve({ list: [row('stale-gen1')], total: 1 })
    await settle()
    // 旧代次回包后到：不带回旧行不显示旧错误；新代次键切换自动读已落位
    expect(page.rows.value.map((t: any) => t.type_name)).toEqual(['fresh-gen2'])
    expect(page.typesError.value).toBe('')
  })

  it('旧代次 403 后到不清新范围也不显示旧范围拒绝', async () => {
    const oldRead = deferred()
    const { page, api, bumpGeneration } = setup([() => oldRead.promise])
    await settle()
    api.listAlTypesApi.mockImplementationOnce(ok([row('fresh-gen2')]))
    bumpGeneration()
    oldRead.reject(httpError(403))
    await settle()
    // 旧代次 403 后到：已取消的在途不得清除新范围/显示旧范围拒绝；新代次已自动落位
    expect(page.typesError.value).toBe('')
    expect(page.rows.value.map((t: any) => t.type_name)).toEqual(['fresh-gen2'])
  })

  it('确定 404 作废旧快照后，同范围新 503 不复活已作废数据', async () => {
    const { page, api } = setup([ok([row('old')])])
    await settle()
    expect(page.rows.value).toHaveLength(1)
    api.listAlTypesApi.mockImplementationOnce(fail(httpError(404, '类型不存在')))
      .mockImplementationOnce(fail(httpError(404, '类型不存在')))
    await page.typesQuery.refetch()
    await settle()
    expect(page.rows.value).toEqual([])
    api.listAlTypesApi.mockImplementationOnce(fail(httpError(503, '回读暂不可用')))
      .mockImplementationOnce(fail(httpError(503, '回读暂不可用')))
    await page.typesQuery.refetch()
    await settle()
    // 已作废旧快照不得借暂态失败复活（复核前此处 rows 回来并标旧）
    expect(page.rows.value).toEqual([])
    expect(page.typesStale.value).toBe(false)
    expect(page.typesError.value).toContain('回读暂不可用')
    expect(page.typesError.value).not.toContain('刷新失败')
  })
})

// ─── 三态实屏（真实 EP 组件 SSR 证明——dataPageRecovery 同款机制，不依赖表面属性或纯 locale 常量）───
describe('类型管理三态实屏（真实 EP SSR 证明）', () => {
  it('首次加载等待：不挂零条表格分页，给 role=status 可见加载文字（父版真实空表渲染「暂无数据」）', async () => {
    const slow = deferred()
    const { page } = setup([() => slow.promise], undefined, true)
    await settle()
    const vnode = renderPage(source, page)
    const tableVnode = findVNode(vnode, (v: any) => v.type === ElTable)
    const paginationVnode = findVNode(vnode, (v: any) => v.type === ElPagination)
    if (tableVnode) {
      // 父版实屏证据：等待中挂出真实空表格，EP 默认「暂无数据」经真实 zh-cn locale 渲染
      expect((tableVnode.props as { data?: unknown[] }).data).toEqual([])
      const html = await renderRealHtml(tableVnode)
      expect(html).toContain('el-table__empty-text')
      expect(html).toContain('暂无数据')
    }
    if (paginationVnode) {
      const html = await renderRealHtml(paginationVnode)
      expect(html).toContain('共 0 条')
    }
    // 修复后：等待不挂表格/分页（未知零条不展示），普通可见 role=status 加载文字
    expect(tableVnode).toBeUndefined()
    expect(paginationVnode).toBeUndefined()
    const status = findVNode(vnode, (v: any) => (v.props as Record<string, unknown> | undefined)?.role === 'status')
    expect(status).toBeTruthy()
    expect(collectText(status).join('')).toContain('正在读取活动类型')
    expect(collectText(vnode).join('')).not.toContain('暂无数据')
    slow.resolve({ list: [], total: 0 })
    await settle()
  })

  it('首次失败：现有错误与只读重试保留，不挂零条表格分页（父版真实空表渲染「暂无数据」）', async () => {
    const { page } = setup([fail(httpError(503, '首读暂不可用')), fail(httpError(503, '首读暂不可用'))], undefined, true)
    await vi.waitFor(() => expect(page.typesError.value).toContain('首读暂不可用'))
    const vnode = renderPage(source, page)
    const tableVnode = findVNode(vnode, (v: any) => v.type === ElTable)
    const paginationVnode = findVNode(vnode, (v: any) => v.type === ElPagination)
    if (tableVnode) {
      const html = await renderRealHtml(tableVnode)
      expect(html).toContain('暂无数据')
    }
    // 修复后：失败只挂错误+重试，未知零条表格分页不出现
    expect(tableVnode).toBeUndefined()
    expect(paginationVnode).toBeUndefined()
    const alert = findVNode(vnode, (v: any) => v.type?.name === 'ElAlert')
    expect(alert).toBeTruthy()
    expect(String((alert!.props as { title?: string }).title ?? '')).toContain('首读暂不可用')
    const retry = findVNode(vnode, (v: any) => collectText(v).join('') === '重试')
    expect(retry).toBeTruthy()
    expect(collectText(vnode).join('')).not.toContain('暂无数据')
  })

  it('成功空集：提示外置不被表体裁切（父版提示在真实表体空块内）', async () => {
    const { page } = setup([ok([])], undefined, true)
    await settle()
    const vnode = renderPage(source, page)
    const tableVnode = findVNode(vnode, (v: any) => v.type === ElTable)
    if (tableVnode) {
      // 父版证据：自定义提示经 #empty 落在真实表体空块（固定高表体内的裁切位）
      const html = await renderRealHtml(tableVnode)
      expect(html).toContain('el-table__empty-block')
      expect(html).toContain('暂无活动类型')
    }
    // 修复后：表格让位外置提示，文字与现行「注册类型」入口不变
    expect(tableVnode).toBeUndefined()
    const hint = findVNode(vnode, (v: any) => collectText(v).join('').includes('暂无活动类型'))
    expect(hint).toBeTruthy()
    expect(findVNode(vnode, (v: any) => v.type === ElPagination)).toBeTruthy()
  })

  it('已读清单筛选空结果：语义保持（提示含调整筛选，分页在）', async () => {
    const { page } = setup([ok([row('alpha')])], undefined, true)
    await settle()
    page.typeFilter.value = 'nomatch'
    await settle()
    const vnode = renderPage(source, page)
    expect(findVNode(vnode, (v: any) => v.type === ElTable)).toBeUndefined()
    const hint = findVNode(vnode, (v: any) => collectText(v).join('').includes('或调整筛选'))
    expect(hint).toBeTruthy()
    expect(findVNode(vnode, (v: any) => v.type === ElPagination)).toBeTruthy()
  })

  it('已读有行与旧数据正对照：真实表格行/分页/标旧齐备', async () => {
    const { page, api } = setup([ok([row('alpha'), row('beta')])], undefined, true)
    await settle()
    let vnode = renderPage(source, page)
    const tableVnode = findVNode(vnode, (v: any) => v.type === ElTable)
    expect(tableVnode).toBeTruthy()
    // 行数据经真实表格节点承载（行单元格由 EP 客户端 store 渲染——SSR 只证外壳与空态）
    expect((tableVnode!.props as { data: Array<{ type_name: string }> }).data.map(r => r.type_name)).toEqual(['alpha', 'beta'])
    expect(findVNode(vnode, (v: any) => v.type === ElPagination)).toBeTruthy()
    // 暂态回读失败 → 旧数据标旧正对照：表格与行保留
    api.listAlTypesApi.mockImplementationOnce(fail(httpError(503, '类型服务暂不可用')))
      .mockImplementationOnce(fail(httpError(503, '类型服务暂不可用')))
    await page.typesQuery.refetch()
    expect(page.typesStale.value).toBe(true)
    vnode = renderPage(source, page)
    const staleTable = findVNode(vnode, (v: any) => v.type === ElTable)
    expect((staleTable!.props as { data: Array<{ type_name: string }> }).data.map(r => r.type_name)).toEqual(['alpha', 'beta'])
    const stale = findVNode(vnode, (v: any) => v.type?.name === 'ElTag' && collectText(v).join('').includes('旧数据'))
    expect(stale).toBeTruthy()
  })
})
