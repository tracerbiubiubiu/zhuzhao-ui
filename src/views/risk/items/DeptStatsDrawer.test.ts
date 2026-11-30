import { reactive, shallowRef, type Ref, type VNode } from 'vue'
import { describe, expect, it, vi } from 'vitest'
import { deferred, preparePage, renderPage, setupPage, settle } from '@/test/sfcHarness'
import type { DeptStatsDetailPage, DeptStatsDetailQuery, DispatchDeptStats } from '@/api/risk/dispatch'
import * as realTokenStorage from '@/common/auth/tokenStorage'
import * as realDeptStatsReads from './deptStatsReads'
import source from './DeptStatsDrawer.vue?raw'

preparePage(source)

type StatsState =
  | { kind: 'idle' | 'loading' }
  | { kind: 'ready'; stats: DispatchDeptStats }
  | { kind: 'empty' }
  | { kind: 'error'; message: string }
  | { kind: 'denied'; message: string }

// 0 与 null 在服务端是两个分组键，投影为同显示键（dept_id=0）两行——合成数据保留两行。
const sampleAsOf = '2026-11-30T09:00:00.123456Z'
const statsA = (): DispatchDeptStats => ({
  as_of: sampleAsOf,
  current: [
    { dept_id: '10', dept_name: '合成安全部', open_tickets: 2, open_risks: 3, overdue_open_risks: 1, open_risks_without_deadline: 1 },
    { dept_id: '0', dept_name: '', open_tickets: 1, open_risks: 1 },
  ],
  history: [
    { owner_user_id: '71', owner_name: '冻结甲', dept_id: '20', dept_name: '合成运维部', dispatches: 2, tickets: 2, risks: 3 },
    { owner_user_id: '72', owner_name: '', dept_id: '0', dept_name: '', dispatches: 1, tickets: 1, risks: 1 },
    { owner_user_id: '72', owner_name: '', dept_id: '0', dept_name: '', dispatches: 1, tickets: 1, risks: 2 },
  ],
})

// 与 riskPage.test 同款遍历：插槽对象 children 需调用 default() 展开。
function findNodes(node: unknown, predicate: (node: VNode) => boolean, out: VNode[] = []): VNode[] {
  if (Array.isArray(node)) {
    for (const item of node) findNodes(item, predicate, out)
    return out
  }
  if (!node || typeof node !== 'object') return out
  const vnode = node as VNode
  if (predicate(vnode)) out.push(vnode)
  const children = vnode.children
  if (Array.isArray(children)) for (const child of children) findNodes(child, predicate, out)
  else if (children && typeof children === 'object' && typeof (children as { default?: unknown }).default === 'function') {
    try {
      findNodes((children as { default: () => unknown }).default(), predicate, out)
    } catch {
      /* 带行参的插槽（如 { row }）不能无参调用，跳过 */
    }
  }
  return out
}

function nodeText(node: unknown): string {
  if (node == null || typeof node === 'boolean') return ''
  if (typeof node === 'string' || typeof node === 'number') return String(node)
  if (Array.isArray(node)) return node.map(nodeText).join('')
  if (typeof node === 'object') {
    const children = (node as VNode).children
    if (typeof children === 'function') {
      try {
        return nodeText((children as () => unknown)())
      } catch {
        return ''
      }
    }
    if (children && typeof children === 'object' && typeof (children as { default?: unknown }).default === 'function') {
      try {
        return nodeText((children as { default: () => unknown }).default())
      } catch {
        return ''
      }
    }
    return nodeText(children)
  }
  return ''
}

interface Page {
  close(): void
  closeDetail(): void
  changeDetailPage(page: number): void
  openDetails(kind: DeptStatsDetailQuery['detail'], row: unknown, label: string): void
  detailState: ReturnType<typeof realDeptStatsReads.useDeptStatsDetailReads>['state']
  reload(): void
  /** setupPage 返回未解包上下文：真状态机经 .value 读取 */
  state: { value: StatsState }
  currentRows: Ref<any[]>
  historyRows: Ref<any[]>
  statusElement: Ref<{ focus(): void } | null>
  currentFetcher: (params: { page: number, page_size: number }) => Promise<{ list: any[], total: number }>
  historyFetcher: (params: { page: number, page_size: number }) => Promise<{ list: any[], total: number }>
  focusStatus(): Promise<void>
  deptUnattributed(row: { dept_id: string, dept_name: string }): boolean
}

function fixture(options: { real?: boolean } = {}) {
  const props = reactive({ modelValue: false, canRead: true })
  const state = shallowRef<StatsState>({ kind: 'idle' })
  const fetch = vi.fn(async (_signal?: AbortSignal) => {
    state.value = { kind: 'ready', stats: statsA() }
    return statsA()
  })
  const clear = vi.fn(() => { state.value = { kind: 'idle' } })
  const detailFetch = vi.fn(async (query: DeptStatsDetailQuery, _signal?: AbortSignal): Promise<DeptStatsDetailPage> => ({
    list: [], total: 0, page: query.page, page_size: query.page_size,
  }))
  const components = Object.fromEntries(
    ['ElAlert', 'ElButton', 'ElDrawer', 'ElEmpty', 'ElPagination', 'ElTag', 'UserNameText'].map(name => [name, { name }]),
  )
  const sessionListeners: (() => void)[] = []
  const { page } = setupPage<Page>(source, {
    'element-plus': Object.fromEntries(Object.entries(components).filter(([name]) => name.startsWith('El'))),
    '@/components/ProTable/index.vue': { name: 'ProTable' },
    '@/components/UserNameText/index.vue': components.UserNameText,
    '@/api/risk/dispatch': { getDispatchStatisticsApi: fetch, getDispatchStatisticsDetailApi: detailFetch },
    '@/common/auth/tokenStorage': options.real ? realTokenStorage : {
      onSessionGenerationChange: (listener: () => void) => {
        sessionListeners.push(listener)
        return () => {
          const index = sessionListeners.indexOf(listener)
          if (index >= 0) sessionListeners.splice(index, 1)
        }
      },
    },
    './deptStatsReads': options.real ? realDeptStatsReads : {
      useDeptStatsReads: () => ({ state, fetch, clear }),
      useDeptStatsDetailReads: realDeptStatsReads.useDeptStatsDetailReads,
    },
  }, props)
  return { props, page, state, fetch, clear, components, sessionListeners, detailFetch }
}

const curRowOf = (dept_id: string, dept_name: string, open_tickets = 1, open_risks = 1) => (
  { dept_id, dept_name, open_tickets, open_risks })

describe('部门派单统计抽屉', () => {
  it('打开即取最新统计，两表按服务返回逐行渲染', async () => {
    const { props, page, fetch, components } = fixture()
    props.modelValue = true
    await settle()
    expect(fetch).toHaveBeenCalledTimes(1)
    expect(page.currentRows.value).toHaveLength(2)
    expect(page.historyRows.value).toHaveLength(3)

    const tree = renderPage(source, page, props)
    const current = findNodes(tree, node => node.type === components.ElDrawer)
      .flatMap(drawer => findNodes(drawer, node => node.props?.['data-testid'] === 'dept-stats-current'))[0]
    const history = findNodes(tree, node => node.type === components.ElDrawer)
      .flatMap(drawer => findNodes(drawer, node => node.props?.['data-testid'] === 'dept-stats-history'))[0]
    expect(current).toBeDefined()
    expect(history).toBeDefined()
    // 0/无名称按未归属提示；具名部门显示服务端名称
    const currentSlots = current.children as unknown as Record<string, (args: { row: any }) => VNode[]>
    expect(nodeText(currentSlots.dept({ row: page.currentRows.value[1] }))).toContain('部门未记录或未归属')
    expect(nodeText(currentSlots.dept({ row: page.currentRows.value[0] }))).toContain('合成安全部')
    // 冻结责任人：只显示服务端冻结姓名，缺失降级为冻结 ID（不借当前目录回填）
    const historySlots = history.children as unknown as Record<string, (args: { row: any }) => VNode[]>
    const historyOwner = findNodes(historySlots.owner({ row: page.historyRows.value[0] }), node => node.type === components.UserNameText)[0]
    const historyOwnerFallback = findNodes(historySlots.owner({ row: page.historyRows.value[1] }), node => node.type === components.UserNameText)[0]
    expect(historyOwner?.props?.name).toBe('冻结甲')
    expect(historyOwner?.props?.fallback).toBe('71')
    expect(historyOwnerFallback?.props?.name).toBe('')
    expect(historyOwnerFallback?.props?.fallback).toBe('72')
    // 同投影两行均保留（0/null 分组不去重）
    const historyDept0 = page.historyRows.value.filter(row => row.dept_id === '0')
    expect(historyDept0).toHaveLength(2)
    expect(historyDept0.map(row => row._key)).toEqual(['h-1-0-72', 'h-2-0-72'])
  })

  it('仅在当前部门表标注逾期在办风险条目', async () => {
    const { props, page } = fixture()
    props.modelValue = true
    await settle()
    const tree = renderPage(source, page, props)
    const [current] = findNodes(tree, node => node.props?.['data-testid'] === 'dept-stats-current')
    const [history] = findNodes(tree, node => node.props?.['data-testid'] === 'dept-stats-history')
    expect(current?.props?.columns).toEqual(expect.arrayContaining([
      expect.objectContaining({ label: '逾期在办风险条目', prop: 'overdue_open_risks' }),
    ]))
    expect(history?.props?.columns).not.toEqual(expect.arrayContaining([
      expect.objectContaining({ prop: 'overdue_open_risks' }),
    ]))
  })

  it('逾期明细复用汇总时刻，换页只接收指定页', async () => {
    const { props, page, detailFetch } = fixture()
    props.modelValue = true
    await settle()
    const earlier = deferred<DeptStatsDetailPage>()
    detailFetch.mockReturnValueOnce(earlier.promise).mockResolvedValueOnce({
      list: [{ id: '21', title: '次页合成条目' }], total: 21, page: 2, page_size: 20,
    })
    page.openDetails('current_overdue_risks', page.currentRows.value[0], '逾期在办风险条目')
    page.changeDetailPage(2)
    await settle()
    earlier.resolve({ list: [{ id: '1', title: '前页合成条目' }], total: 21, page: 1, page_size: 20 })
    await settle()
    expect(detailFetch.mock.calls.map(([query]) => query)).toEqual([1, 2].map(page => ({
      detail: 'current_overdue_risks', dept_id: '10', as_of: sampleAsOf, page, page_size: 20,
    })))
    expect(detailFetch.mock.calls[0]?.[1]?.aborted).toBe(true)
    expect(page.detailState.value).toEqual({
      kind: 'ready', page: { list: [{ id: '21', title: '次页合成条目' }], total: 21, page: 2, page_size: 20 },
    })
  })

  it.each(['关窗', '换号', '撤权'])('%s后上一明细响应无法回填', async (action) => {
    const { props, page, detailFetch, sessionListeners } = fixture()
    props.modelValue = true
    await settle()
    const pending = deferred<DeptStatsDetailPage>()
    detailFetch.mockReturnValueOnce(pending.promise)
    page.openDetails('current_tickets', page.currentRows.value[0], '在办工单')
    if (action === '关窗') page.closeDetail()
    else if (action === '换号') sessionListeners.forEach(notify => notify())
    else props.canRead = false
    pending.resolve({ list: [{ id: '83', title: '旧会话记录' }], total: 1, page: 1, page_size: 20 })
    await settle()
    expect(detailFetch.mock.calls[0]?.[1]?.aborted).toBe(true)
    expect(page.detailState.value).toEqual({ kind: 'idle' })
  })

  it('fetcher 输出逐页原样行集，不重分桶不加总', async () => {
    const { props, page } = fixture()
    props.modelValue = true
    await settle()
    const full = await page.historyFetcher({ page: 1, page_size: 20 })
    expect(full.total).toBe(3)
    expect(full.list.map(row => row.dispatches)).toEqual([2, 1, 1])
    expect(full.list.map(row => row.risks)).toEqual([3, 1, 2])
    const paged = await page.historyFetcher({ page: 2, page_size: 2 })
    expect(paged.list).toHaveLength(1)
    expect(paged.list[0].owner_user_id).toBe('72')
  })

  it('全空按空态呈现；错误态提供重试并恢复', async () => {
    const { props, page, state, fetch, components } = fixture()
    props.modelValue = true
    await settle()
    const hasTables = () => {
      const tree = renderPage(source, page, props)
      return findNodes(tree, node => ['dept-stats-current', 'dept-stats-history']
        .includes(node.props?.['data-testid']))
    }
    state.value = { kind: 'empty' }
    expect(hasTables()).toEqual([])
    const empty = findNodes(renderPage(source, page, props), node => node.type === components.ElEmpty)[0]
    expect(empty?.props?.description).toContain('暂无部门派单统计')

    state.value = { kind: 'error', message: '统计加载失败，请重试' }
    expect(hasTables()).toEqual([])
    const errorTree = renderPage(source, page, props)
    const alert = findNodes(errorTree, node => node.type === components.ElAlert)[0]
    expect(alert?.props?.title).toContain('统计加载失败')
    const retry = findNodes(errorTree,
      node => node.props?.['data-testid'] === 'dept-stats-retry' && node.type === components.ElButton)[0]
    expect(nodeText(retry)).toContain('重试')
    page.reload()
    expect(fetch).toHaveBeenCalledTimes(2)
    await settle()
    expect(page.currentRows.value).toHaveLength(2)
    expect(hasTables()).toHaveLength(2)
  })

  it('loading 期刷新禁用，ready 态提供刷新入口', async () => {
    const { props, page, state, components } = fixture()
    props.modelValue = true
    state.value = { kind: 'loading' }
    const retryOf = () => findNodes(renderPage(source, page, props),
      node => node.props?.['data-testid'] === 'dept-stats-retry' && node.type === components.ElButton)[0]
    expect(retryOf()?.props?.disabled).toBe(true)
    state.value = { kind: 'ready', stats: statsA() }
    const retry = retryOf()
    expect(retry?.props?.disabled).toBe(false)
    expect(nodeText(retry)).toContain('刷新')
  })

  it('撤权取消在途并清结果；无权时不发起请求，恢复权限后随重开拉取', async () => {
    const { props, page, fetch, clear } = fixture()
    props.modelValue = true
    await settle()
    expect(fetch).toHaveBeenCalledTimes(1)
    props.canRead = false
    expect(clear).toHaveBeenCalled()
    // 父组件随关闭意图联动 v-model；撤权期间重开不请求
    props.modelValue = false
    await settle()
    props.modelValue = true
    await settle()
    expect(fetch).toHaveBeenCalledTimes(1)
    // 恢复权限后由父组件重开触发拉取
    props.modelValue = false
    await settle()
    props.canRead = true
    props.modelValue = true
    await settle()
    expect(fetch).toHaveBeenCalledTimes(2)
    expect(page.currentRows.value).toHaveLength(2)
  })

  it('denied 态卸载数据区（就地关闭的关闭意图由真实弹层链路验证）', async () => {
    const { props, page, state } = fixture()
    props.modelValue = true
    await settle()
    state.value = { kind: 'denied', message: '无权查看，请联系管理员' }
    await settle()
    const tree = renderPage(source, page, props)
    expect(findNodes(tree, node => ['dept-stats-current', 'dept-stats-history'].includes(node.props?.['data-testid']))).toEqual([])
    expect(nodeText(tree)).not.toContain('合成安全部')
  })

  it('原生状态焦点可用；抽屉 ESC 可关、窄屏取全宽、口径说明随状态区呈现', async () => {
    const { props, page, components } = fixture()
    const focus = vi.fn()
    page.statusElement.value = { focus }
    props.modelValue = true
    await page.focusStatus()
    expect(focus).toHaveBeenCalled()
    const tree = renderPage(source, page, props)
    const drawer = findNodes(tree, node => node.type === components.ElDrawer)[0]
    expect(drawer?.props?.direction).toBe('rtl')
    expect(drawer?.props?.['close-on-press-escape']).toBe(true)
    expect(drawer?.props?.size).toBe('min(760px, 100vw)')
    expect(findNodes(tree, node => node.props?.['data-testid'] === 'dept-stats-drawer')).toHaveLength(1)
    const statusText = nodeText(findNodes(tree, node => node.props?.role === 'status')[0])
    expect(statusText).toContain('冻结')
    expect(statusText).toContain('风险条目')
    expect(statusText).toContain('按风险条目去重')
  })
})

it('m55 会话代际变更：立即清表、取消在途并结束 loading（clearTokens 路径；同主体续期 setTokens 不走该通知）', async () => {
  const { props, state, fetch, clear, sessionListeners } = fixture()
  expect(sessionListeners).toHaveLength(1) // 挂载即订阅，卸载即退订
  props.modelValue = true
  await settle()
  expect(fetch).toHaveBeenCalledTimes(1)
  state.value = { kind: 'ready', stats: statsA() }
  sessionListeners.forEach(notify => notify()) // 模拟 clearTokens 的同步代际通知
  expect(clear).toHaveBeenCalledTimes(1)
  expect(state.value).toEqual({ kind: 'idle' }) // 已显示表与 loading 一并拆除
})

it('m55 历史口径文案：冻结责任人与部门 ID，名称为服务端当前回填标签', async () => {
  const { props, page, state } = fixture()
  props.modelValue = true
  state.value = { kind: 'ready', stats: statsA() }
  const tree = renderPage(source, page, props)
  const statusText = nodeText(findNodes(tree, node => node.props?.role === 'status')[0])
  expect(statusText).toContain('冻结')
  expect(statusText).toContain('当前回填')
  expect(statusText).toContain('同 ID 改名')
  expect(statusText).toContain('不跨分桶加总')
  const historySection = findNodes(tree, node => typeof node.props?.['aria-label'] === 'string'
    && node.props['aria-label'].includes('冻结'))[0]
  expect(historySection).toBeDefined()
})

it('m55 同 ID 改名、ID 回退与单侧空按服务端返回逐行呈现', async () => {
  const { props, page, state, components } = fixture()
  props.modelValue = true
  const deptCellText = () => {
    const tree = renderPage(source, page, props)
    const table = findNodes(tree, node => node.props?.['data-testid'] === 'dept-stats-current')[0]
    const slots = table.children as unknown as Record<string, (args: { row: any }) => VNode[]>
    return nodeText(slots.dept({ row: page.currentRows.value[0] }))
  }
  // 同 ID 改名：同一 dept_id 两次响应名称不同，显示跟随服务端标签（不缓存旧名）
  state.value = { kind: 'ready', stats: { ...statsA(), current: [curRowOf('20', '旧部门名')] } }
  expect(deptCellText()).toContain('旧部门名')
  state.value = { kind: 'ready', stats: { ...statsA(), current: [curRowOf('20', '新部门名')] } }
  expect(deptCellText()).toContain('新部门名')
  expect(deptCellText()).not.toContain('旧部门名')
  // ID 回退：同名称不同 dept_id（组织删除重建），归属判定跟 ID 不跟名称
  state.value = { kind: 'ready', stats: { ...statsA(), current: [curRowOf('31', '新部门名')] } }
  expect(deptCellText()).toContain('新部门名')
  // 单侧空：有 ID 无名称、或 ID 为 0 有名称，均按未归属提示
  expect(page.deptUnattributed({ dept_id: '5', dept_name: '' })).toBe(true)
  expect(page.deptUnattributed({ dept_id: '0', dept_name: '有名无ID' })).toBe(true)
  expect(page.deptUnattributed({ dept_id: '5', dept_name: '完整' })).toBe(false)
  expect(components.ElTag).toBeDefined()
})

it('补齐：两侧独立显式空态——一侧为空另一侧数据保留（ProTable 不转发 #empty）', async () => {
  const { props, page, state } = fixture()
  props.modelValue = true
  // 例一：current 空、history 非空
  state.value = { kind: 'ready', stats: { current: [], history: [statsA().history[0]] } }
  let tree = renderPage(source, page, props)
  const currentEmpty = findNodes(tree, node => node.props?.['data-testid'] === 'dept-stats-current-empty')[0]
  expect(currentEmpty).toBeDefined()
  expect(currentEmpty.props?.description).toContain('当前无在办派单待办')
  expect(page.historyRows.value).toHaveLength(1)
  expect(findNodes(tree, node => node.props?.['data-testid'] === 'dept-stats-history-empty')).toEqual([])

  // 例二：current 非空、history 空
  state.value = { kind: 'ready', stats: { current: statsA().current, history: [] } }
  tree = renderPage(source, page, props)
  const historyEmpty = findNodes(tree, node => node.props?.['data-testid'] === 'dept-stats-history-empty')[0]
  expect(historyEmpty).toBeDefined()
  expect(historyEmpty.props?.description).toContain('暂无历史派单记录')
  expect(page.currentRows.value).toHaveLength(2)
  expect(findNodes(tree, node => node.props?.['data-testid'] === 'dept-stats-current-empty')).toEqual([])
})

it('补齐：历史侧同冻结 owner/dept ID 改显示标签、缺姓名回退冻结责任人 ID、单侧空', async () => {
  const { props, page, state, components } = fixture()
  props.modelValue = true
  const ownerNameOf = (row: any) => {
    const tree = renderPage(source, page, props)
    const table = findNodes(tree, node => node.props?.['data-testid'] === 'dept-stats-history')[0]
    const slots = table.children as unknown as Record<string, (args: { row: any }) => VNode[]>
    const owner = findNodes(slots.owner({ row }), node => node.type === components.UserNameText)[0]
    return { name: owner?.props?.name as string, fallback: owner?.props?.fallback as string }
  }
  const deptCell = (row: any) => {
    const tree = renderPage(source, page, props)
    const table = findNodes(tree, node => node.props?.['data-testid'] === 'dept-stats-history')[0]
    const slots = table.children as unknown as Record<string, (args: { row: any }) => VNode[]>
    return nodeText(slots.dept({ row }))
  }
  const frozenOwner = { owner_user_id: '71', owner_name: '旧姓名', dept_id: '20', dept_name: '旧部门名', dispatches: 1, tickets: 1, risks: 1 }
  state.value = { kind: 'ready', stats: { current: statsA().current, history: [frozenOwner] } }
  // 同一冻结 owner/dept ID：显示标签跟随服务端当前回填，ID 不变
  expect(ownerNameOf(frozenOwner)).toEqual({ name: '旧姓名', fallback: '71' })
  expect(deptCell(frozenOwner)).toContain('旧部门名')
  const renamed = { ...frozenOwner, owner_name: '新姓名', dept_name: '新部门名' }
  expect(ownerNameOf(renamed)).toEqual({ name: '新姓名', fallback: '71' })
  expect(deptCell(renamed)).toContain('新部门名')
  expect(deptCell(renamed)).not.toContain('旧部门名')
  // 缺姓名：降级显示冻结责任人 ID（名称与 ID 不混）
  const noName = { ...frozenOwner, owner_name: '' }
  expect(ownerNameOf(noName)).toEqual({ name: '', fallback: '71' })
  // 单侧空（历史侧）：有 ID 无名称 → 未归属；ID 为 0 有名称 → 仍未归属
  expect(deptCell({ ...frozenOwner, dept_name: '' })).toContain('部门未记录或未归属')
  expect(deptCell({ ...frozenOwner, dept_id: '0' })).toContain('部门未记录或未归属')
  expect(deptCell(frozenOwner)).not.toContain('部门未记录或未归属')
})

it('同挂载同读权：真实 clearTokens 单独触发——已显示数据立即清除（不跳路由、不依赖权限投影）', async () => {
  const { props, page, fetch } = fixture({ real: true })
  realTokenStorage.setTokens({ access_token: 'mount-at', refresh_token: 'mount-rt' })
  props.modelValue = true
  await settle()
  expect(fetch).toHaveBeenCalledTimes(1)
  expect(page.state.value.kind).toBe('ready') // 真状态机已渲染
  realTokenStorage.clearTokens() // 只拆会话代际，不动路由与权限投影
  expect(page.state.value).toEqual({ kind: 'idle' })
  expect(props.modelValue).toBe(true) // 挂载保持（路由未离开）
  expect(await page.currentFetcher({ page: 1, page_size: 20 })).toEqual({ list: [], total: 0 }) // 已显示表随之清空
})

it('同挂载同读权：真实 clearTokens 单独触发——在途统计被取消且回包不复活', async () => {
  const { props, page, fetch } = fixture({ real: true })
  realTokenStorage.setTokens({ access_token: 'mount-at', refresh_token: 'mount-rt' })
  const pending = deferred<DispatchDeptStats>()
  fetch.mockImplementationOnce((_signal?: AbortSignal) => pending.promise)
  props.modelValue = true
  await settle()
  expect(fetch).toHaveBeenCalledTimes(1)
  const signal = fetch.mock.calls[0]![0] as AbortSignal | undefined
  expect(signal?.aborted).toBe(false)
  expect(page.state.value.kind).toBe('loading')
  realTokenStorage.clearTokens()
  expect(page.state.value).toEqual({ kind: 'idle' }) // 结束 loading
  expect(signal?.aborted).toBe(true) // 在途取消
  pending.resolve(statsA()) // 迟到回包
  await settle()
  expect(page.state.value).toEqual({ kind: 'idle' }) // 不复活
})
