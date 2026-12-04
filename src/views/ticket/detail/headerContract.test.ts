import { expect, it, vi } from 'vitest'
import * as vue from 'vue'
import { deferred, renderPage, setupPage, settle } from '@/test/sfcHarness'
import * as relationSession from './relationSession'
import * as priority from '../priority'
import type { TicketCapabilities } from '@/api/ticket/instanceActions'
import source from './index.vue?raw'
import * as useRenderedRichtext from './useRenderedRichtext'

// 详情页头部契约回归：
// ①优先级与首页/列表共用同一词表（同单三处一致，1紧急 2高 3中 4低）；
// ②含连续长编号标题在窄视口亮暗可读到末端——标题节点挂断行样式挂点，
//   实际换行视觉效果由真实布局（浏览器联验）复核，单测断言结构挂点与原文完整。
// 分派入口的当前对象资格信号缺失属服务端合同缺口，不在前端猜测。

const LONG_TITLE = `发布流水号 ${'a'.repeat(140)}END97`

const el = {
  ElAlert: {}, ElButton: {}, ElCard: {}, ElCheckbox: {}, ElDescriptions: {}, ElDescriptionsItem: {},
  ElDialog: {}, ElEmpty: {}, ElForm: {}, ElFormItem: {}, ElInput: {}, ElLink: {},
  ElMessage: { success: vi.fn(), error: vi.fn() }, ElMessageBox: { confirm: vi.fn() },
  ElOption: {}, ElSelect: {}, ElTag: {},
}

function makeTicket(overrides: Record<string, unknown> = {}) {
  return {
    id: 18, title: LONG_TITLE, description: '正文描述', priority: 2, status: 'open',
    type_code: 'T1', created_by: '11', created_by_name: '发起人', created_by_no: 'A0011',
    assigned_to: null, assignee_name: '', assignee_no: '', custom_data: {},
    created_at: '2026-12-04T00:00:00Z', updated_at: '2026-12-04T00:00:00Z',
    sla_due_at: undefined, task_runs: [],
    ...overrides,
  }
}

function makeUser(permissions: string[]) {
  return {
    profile: { id: '11' },
    permissions,
    hasPermission: (code: string) => permissions.includes(`button:${code}`),
    hasRoute: (path: string) => permissions.includes(`route:${path}`),
    hasAny: (...codes: string[]) => codes.some((c) => c.startsWith('button:') || c.startsWith('route:') ? permissions.includes(c) : permissions.includes(`button:${c}`)),
  }
}

/** 与真实 vue-query 同形的最小替身：enabled 门内微任务解析，键内 computed 解包。 */
const unrefDeep = (value: unknown): any =>
  Array.isArray(value) ? value.map(unrefDeep)
    : value && typeof value === 'object' && (value as any).__v_isRef ? unrefDeep((value as any).value)
    : value

function makeUseQuery() {
  return vi.fn((options: any) => {
    const state = {
      data: vue.ref(undefined as any), error: vue.ref(undefined as any),
      isSuccess: vue.ref(false), isError: vue.ref(false),
      isLoading: vue.ref(true), isFetching: vue.ref(true),
      refetch: vi.fn(async () => {
        if (unrefDeep(options.enabled) === false || !options.queryFn) return state
        try {
          state.data.value = await options.queryFn({ queryKey: unrefDeep(options.queryKey), signal: undefined })
          state.isSuccess.value = true
        } catch (cause) {
          state.error.value = cause
          state.isError.value = true
        }
        state.isLoading.value = false
        state.isFetching.value = false
        return state
      }),
    }
    // 与真实 vue-query 同口径：enabled 翻真（工单就绪）后再解析，初始关闭则挂起等待
    vue.watch(
      () => unrefDeep(options.enabled),
      (on) => { if (on && !state.isSuccess.value && !state.isError.value) void state.refetch() },
      { immediate: true },
    )
    return state
  })
}

function setup(level: number | undefined, permissions = ['route:/tickets', 'route:/home', 'button:ticket:assign', 'button:ticket:update', 'button:ticket:close'], wideLayout = false, ticketOverrides: Record<string, unknown> = {}, capabilities?: Partial<TicketCapabilities>) {
  const user = makeUser(permissions)
  const router = {
    push: vi.fn(), back: vi.fn(),
    resolve: () => ({ matched: [{ path: '/tickets' }], name: 'TicketList' }),
    options: { history: { state: {} as Record<string, unknown> } },
  }
  const row = makeTicket({ priority: level, ...ticketOverrides })
  // 可变能力/修订对象：测试内直接翻转以验证入口收敛、范围漂移与迟到收敛
  const definitionState = vue.reactive({ revision: '7' })
  const session = vue.reactive({ generation: 1 })
  const capabilitiesFixture: TicketCapabilities = {
    transfer: false, withdraw: false, ...(capabilities ?? { assign: true, unassign: true }),
  }
  const actionsData = vue.reactive({
    actions: [] as unknown[], fields: [] as unknown[],
    capabilities: capabilitiesFixture,
  })
  const useQuery = makeUseQuery()
  const apiTicket = {
    addTicketCCApi: vi.fn(), assignTicketApi: vi.fn(), closeTicketApi: vi.fn(),
    createTicketCommentApi: vi.fn(), createTicketNoteApi: vi.fn(), createTicketRelationApi: vi.fn(),
    deleteTicketApi: vi.fn(),
    getTicketApi: vi.fn(async () => row),
    getTicketCommentsApi: vi.fn(async () => []),
    getTicketRelationsApi: vi.fn(async () => []),
    listTicketCCApi: vi.fn(async () => []),
    listTicketTagsApi: vi.fn(async () => []),
    listTicketTypesApi: vi.fn(async () => [{ code: 'T1', name: '类型一' }]),
    listTicketRelationCandidatesApi: vi.fn(async () => []),
    addTicketTagsApi: vi.fn(), removeTicketCCApi: vi.fn(), removeTicketTagApi: vi.fn(),
    handleTicketApi: vi.fn(), updateTicketApi: vi.fn(),
    renderRichtextApi: vi.fn(),
    getTicketTypeFieldsApi: vi.fn(async () => []),
    STATUS_LABEL: { open: '待处理', assigned: '已分派', closed: '已关闭', cancelled: '已取消' },
  }
  const { page } = setupPage(source, {
    'element-plus': el,
    'vue-router': { useRouter: () => router },
    '@tanstack/vue-query': { useQuery, useQueryClient: () => ({ invalidateQueries: vi.fn(async () => {}) }) },
    '@/api/ticket': apiTicket,
    '@/api/ticket/instanceActions': {
      getInstanceActionsApi: vi.fn(async () => actionsData),
      normalizeTicketDefinition: () => ({ resolution: 'exact', revision: definitionState.revision, reference: { definition_version: 'v1' }, fields: [] }),
      transitionInstanceApi: vi.fn(),
    },
    '@/api/ticket/operationKey': { newTicketOperationKey: () => 'op-1' },
    '@/api/risk/remediation': { getRemediationContextApi: vi.fn(), getRemediationOperationApi: vi.fn() },
    '@/store/modules/user': { useUserStoreWithOut: () => user },
    '@/common/auth/tokenStorage': { getSessionGeneration: () => session.generation },
    '@/api/system/dict': { getDictItemsByCodeApi: vi.fn(async () => []) },
    '@/components/UserNameText/index.vue': {},
    '@/components/UserPicker/index.vue': {},
    '@/components/TicketAttachments.vue': {},
    './TransitionActionDialog.vue': {},
    '@/views/risk/items/RemediationDialog.vue': {},
    '@/views/risk/items/RemediationCommandDialog.vue': {},
    './relationSession': relationSession,
    './transitionSubmission': {
      createTransitionSubmission: () => ({
        state: vue.reactive({ busy: false, phase: 'idle', message: '' }),
        reset: () => {},
        submit: vi.fn(async () => {}),
      }),
    },
    './useRenderedRichtext': useRenderedRichtext,
    '../priority': priority,
    '@vueuse/core': { useMediaQuery: () => vue.ref(wideLayout) },
  }, { ticketId: '18' })
  return { page, router, user, actionsData, definitionState, apiTicket, session }
}

/** 深度遍历渲染树：进入子数组并手动调用槽函数（renderPage 无宿主实例，槽函数不会自动展开）。 */
function eachNode(node: any, visit: (n: any) => void) {
  if (node == null || typeof node === 'boolean' || typeof node === 'string' || typeof node === 'number') return
  if (typeof node === 'function') { eachNode(node(), visit); return }
  if (Array.isArray(node)) { node.forEach(n => eachNode(n, visit)); return }
  if (typeof node !== 'object') return
  visit(node)
  const children = node.children
  if (Array.isArray(children)) children.forEach((n: any) => eachNode(n, visit))
  else if (children && typeof children === 'object') {
    for (const key of Object.keys(children)) if (key !== '_') eachNode((children as any)[key], visit)
  }
}

function findVNode(tree: any, predicate: (node: any) => boolean) {
  let hit: any
  eachNode(tree, node => { if (!hit && predicate(node)) hit = node })
  return hit
}

/** 汇集节点子树的可见文本（文本节点、插值串与槽函数返回）。 */
function flattenText(node: any): string {
  if (node == null || typeof node === 'boolean') return ''
  if (typeof node === 'string' || typeof node === 'number') return String(node)
  if (typeof node === 'function') return flattenText(node())
  if (Array.isArray(node)) return node.map(flattenText).join('')
  if (typeof node === 'object') {
    if (typeof node.default === 'function') return flattenText(node.default())
    if (typeof node.children === 'string') return node.children
    if (Array.isArray(node.children)) return node.children.map(flattenText).join('')
    if (node.children && typeof node.children === 'object') {
      return Object.keys(node.children).filter(k => k !== '_')
        .map(k => flattenText((node.children as any)[k])).join('')
    }
  }
  return ''
}

/** 微任务与宏任务双冲刷——查询替身跨多轮微任务解析后才可断言。 */
async function flushQueries() {
  await settle()
  await new Promise(resolve => setTimeout(resolve, 0))
  await settle()
}

function priorityItem(page: unknown) {
  return findVNode(renderPage(source, page), node => node.type === el.ElDescriptionsItem && node.props?.label === '优先级')
}

it('详情优先级与首页/列表共用同一词表：同单三处一致（1紧急 2高 3中 4低）', async () => {
  const levels: Array<[number, string]> = [[1, '紧急'], [2, '高'], [3, '中'], [4, '低']]
  for (const [level, label] of levels) {
    const { page } = setup(level)
    await flushQueries()
    const item = priorityItem(page)
    expect(item, `优先级 ${level} 字段须存在`).toBeDefined()
    expect(flattenText(item), `优先级 ${level} 须显示「${label}」而非数字`).toBe(label)
  }
})

it('优先级越界与缺失沿用首页/列表原映射边界（0→词表空位，其余兜底「中」）', async () => {
  const expected: Array<[number | undefined, string]> = [[0, ''], [5, '中'], [undefined, '中']]
  for (const [level, want] of expected) {
    const { page } = setup(level)
    await flushQueries()
    expect(flattenText(priorityItem(page)), `优先级 ${String(level)} 边界须与列表映射一致`).toBe(want)
  }
})

it('连续长编号标题原文完整并挂断行样式挂点（.detail-title 声明 anywhere+min-width:0）', async () => {
  const { page } = setup(2)
  await flushQueries()
  const span = findVNode(renderPage(source, page), node => node.type === 'span'
    && typeof node.props?.class === 'string' && node.props.class.includes('detail-title'))
  expect(span, '标题须挂断行类 detail-title').toBeDefined()
  expect(flattenText(span), '标题原文须完整含长编号与末段').toContain(LONG_TITLE)
  expect(source).toMatch(/\.detail-title\s*\{[^}]*overflow-wrap:\s*anywhere/)
  expect(source).toMatch(/\.detail-title\s*\{[^}]*min-width:\s*0/)
})

it('摘要卡原字段齐全，返回沿确认过的列表历史', async () => {
  const { page, router } = setup(2)
  await flushQueries()
  const labels = ['类型', '规则版本', '优先级', 'SLA 截止', '创建时间', '更新时间', '创建人', '处理人']
  for (const label of labels) {
    expect(findVNode(renderPage(source, page), node => node.type === el.ElDescriptionsItem && node.props?.label === label),
      `字段「${label}」须保留`).toBeDefined()
  }
  const back = findVNode(renderPage(source, page), node => node.type === el.ElButton
    && flattenText(node).includes('返回'))
  expect(back, '头部返回钮须存在').toBeDefined()
  back.props.onClick()
  expect(router.push).toHaveBeenCalledWith('/tickets')
})

it('桌面 ≥1024px：卡1入右侧粘性上下文侧栏，主列照原序；窄屏两包裹层普通块序不变', async () => {
  const narrow = setup(2)
  await flushQueries()
  const colsNarrow = findVNode(renderPage(source, narrow.page), node => node.type === 'div'
    && typeof node.props?.class === 'string' && node.props.class.includes('detail-cols'))
  expect(colsNarrow, 'detail-cols 包裹层须存在').toBeDefined()
  const layers = colsNarrow.children.filter((c: any) => typeof c === 'object' && c.props)
  const sideN = layers.find((c: any) => c.type === 'aside')
  const mainN = layers.find((c: any) => c.type === 'div' && String(c.props?.class).includes('detail-main'))
  expect(sideN, '侧栏 aside 须为首个子层（窄屏摘要仍在正文前）').toBeDefined()
  expect(String(sideN.props.class).includes('detail-side'), '侧栏类名须为 detail-side').toBe(true)
  expect(findVNode(sideN, node => node.props?.shadow === 'never'), '卡1（标题/状态/摘要/动作）须整体在侧栏内').toBeDefined()
  expect(mainN, '主列包裹层须存在').toBeDefined()
  expect(findVNode(mainN, node => node.props?.['data-testid'] === 'ticket-description'), '正文须在主列').toBeDefined()
  const descriptionsNarrow = findVNode(renderPage(source, narrow.page), node => node.type === el.ElDescriptions && node.props)
  expect(descriptionsNarrow.props.column, '窄屏摘要维持 3 列').toBe(3)
  expect(source.indexOf('detail-side')).toBeLessThan(source.indexOf('detail-main'))

  const wide = setup(2, undefined, true)
  await flushQueries()
  const descriptionsWide = findVNode(renderPage(source, wide.page), node => node.type === el.ElDescriptions && node.props)
  expect(descriptionsWide.props.column, '桌面侧栏摘要降为纵向单列').toBe(1)
  expect(source).toMatch(/@media \(min-width: 1024px\) \{\s*\.detail-cols \{ display: grid; grid-template-columns: minmax\(0, 1fr\) minmax\(300px, 380px\); gap: 16px; align-items: start; \}/)
  expect(source).toMatch(/\.detail-side \{ grid-column: 2; grid-row: 1; position: sticky; top: 0; \}/)
})

it('分派入口按当前上下文资格三态收敛：true 可进入、false 隐藏且不触发选人、未知禁用并提示', async () => {
  // 显式 true 且单已有处理人：两入口可用，点击开框
  const yes = setup(2, undefined, false, { assigned_to: '11' }, { assign: true, unassign: true })
  await flushQueries()
  const findBtn = (page: any, tree: any, text: string, handler: string) => findVNode(tree, node => node.type === el.ElButton
    && flattenText(node) === text && node.props?.onClick === (page as any)[handler])
  const yesTree = renderPage(source, yes.page)
  const assignBtn = findBtn(yes.page, yesTree, '分派', 'openAssign')
  expect(assignBtn, '资格 true 须渲染分派入口').toBeDefined()
  expect(assignBtn.props.disabled, '资格 true 时分派不得被资格禁用').toBeFalsy()
  const unassignBtn = findBtn(yes.page, yesTree, '取消分派', 'unassign')
  expect(unassignBtn, '资格 true 且已有处理人须渲染取消分派').toBeDefined()
  assignBtn.props.onClick()
  expect((yes.page as any).assignVisible.value, '资格 true 点击须开分派框').toBe(true)

  // 显式 false：入口隐藏（UserPicker 不挂载→不发选人请求），直接调用开框也不得放行
  const no = setup(2, undefined, false, { assigned_to: '11' }, { assign: false, unassign: false })
  await flushQueries()
  const noTree = renderPage(source, no.page)
  expect(findBtn(no.page, noTree, '分派', 'openAssign'), '资格 false 须隐藏分派入口').toBeUndefined()
  expect(findBtn(no.page, noTree, '取消分派', 'unassign'), '资格 false 须隐藏取消分派入口').toBeUndefined()
  ;(no.page as any).openAssign()
  expect((no.page as any).assignVisible.value, '资格 false 开框调用不得打开分派框').toBe(false)

  // 未知（旧响应缺字段）：入口保留但禁用，并出现可刷新的资格提示
  const unknown = setup(2, undefined, false, { assigned_to: '11' }, { transfer: false, withdraw: false })
  await flushQueries()
  const unknownTree = renderPage(source, unknown.page)
  expect(findBtn(unknown.page, unknownTree, '分派', 'openAssign'), '未知须保留分派入口').toBeDefined()
  expect(findBtn(unknown.page, unknownTree, '分派', 'openAssign').props.disabled, '未知时分派须禁用').toBe(true)
  expect(findBtn(unknown.page, unknownTree, '取消分派', 'unassign').props.disabled, '未知时取消分派须禁用').toBe(true)
  expect(flattenText(unknownTree).includes('暂无法确认分派资格'), '未知须可见资格提示').toBe(true)
})

it('资格离开 yes 即收起已开分派框；提交前复核不放行；真实拒绝后刷新资格', async () => {
  // 迟到/撤权收敛：开框后资格翻转为 false，watch 收起且不重开
  const flipping = setup(2, undefined, false, { assigned_to: '11' }, { assign: true, unassign: true })
  await flushQueries()
  ;(flipping.page as any).openAssign()
  expect((flipping.page as any).assignVisible.value).toBe(true)
  flipping.actionsData.capabilities.assign = false
  await flushQueries()
  expect((flipping.page as any).assignVisible.value, '资格离开 yes 须自动收起分派框').toBe(false)

  // 提交前复核：资格非 yes 时不发分派写请求
  const guard = setup(2, undefined, false, { assigned_to: '11' }, { assign: false, unassign: false })
  await flushQueries()
  ;(guard.page as any).submitAssign()
  expect(guard.apiTicket.assignTicketApi, '资格非 yes 提交前复核不得发写请求').not.toHaveBeenCalled()

  // 真实拒绝：错误入框并刷新资格（refetch 走查询替身，交回后由服务端重算收窄入口）
  const refusal = setup(2, undefined, false, { assigned_to: '11' }, { assign: true, unassign: true })
  await flushQueries()
  refusal.apiTicket.assignTicketApi.mockRejectedValueOnce({ response: { status: 403, data: { message: '无权分派' } } })
  ;(refusal.page as any).openAssign()
  ;(refusal.page as any).assignForm.userId = '22'
  await (refusal.page as any).submitAssign()
  await flushQueries()
  expect(refusal.apiTicket.assignTicketApi).toHaveBeenCalledTimes(1)
  expect((refusal.page as any).assignError.value, '拒绝须把原因留在分派框').toContain('无权分派')
})

it('确认放行后降权/修订推进零写；刷新窗口旧允许零开框零写；失败挂起后新确认恢复', async () => {
  // ① 延迟确认期间降权：resolve 后零写（父实现会直接发写）
  const demote = setup(2, undefined, false, { assigned_to: '11' }, { assign: true, unassign: true })
  await flushQueries()
  const d1 = deferred()
  el.ElMessageBox.confirm = vi.fn(() => d1.promise) as never
  void demote.page.unassign()
  demote.actionsData.capabilities.unassign = false
  await flushQueries()
  d1.resolve(undefined)
  await flushQueries()
  expect(demote.apiTicket.assignTicketApi, '确认后降权须零写').not.toHaveBeenCalled()

  // ② 延迟确认期间修订推进：确认 resolve 后零写（旧框发起范围失效）
  const rev = setup(2, undefined, false, { assigned_to: '11' }, { assign: true, unassign: true })
  await flushQueries()
  const d2 = deferred()
  el.ElMessageBox.confirm = vi.fn(() => d2.promise) as never
  void rev.page.unassign()
  rev.definitionState.revision = '8'
  await (rev.page as any).ticketQuery.refetch()
  await flushQueries()
  d2.resolve(undefined)
  await flushQueries()
  expect(rev.apiTicket.assignTicketApi, '确认后修订推进须零写').not.toHaveBeenCalled()

  // ③ 刷新窗口（success+fetching）旧成功缓存：不开框、填单提交也不写
  const stale = setup(2, undefined, false, { assigned_to: '11' }, { assign: true, unassign: true })
  await flushQueries()
  stale.page.actionsQuery.isFetching.value = true
  await flushQueries()
  ;(stale.page as any).openAssign()
  expect((stale.page as any).assignVisible.value, '刷新窗口旧允许不得开框').toBe(false)
  ;(stale.page as any).assignForm.userId = '22'
  ;(stale.page as any).submitAssign()
  expect(stale.apiTicket.assignTicketApi, '刷新窗口旧允许不得发写').not.toHaveBeenCalled()

  // ④ 失败后新确认恢复：挂起窗口零写，新 GET 落定后新确认正常写（新实例不受旧失败影响）
  const rec = setup(2, undefined, false, { assigned_to: '11' }, { assign: true, unassign: true })
  await flushQueries()
  rec.apiTicket.assignTicketApi.mockRejectedValueOnce({ response: { status: 403, data: { message: '无权取消' } } })
  el.ElMessageBox.confirm = vi.fn(async () => undefined) as never
  await (rec.page as any).unassign()
  expect(rec.apiTicket.assignTicketApi).toHaveBeenCalledTimes(1)
  rec.page.actionsQuery.isFetching.value = true
  await flushQueries()
  await (rec.page as any).unassign()
  expect(rec.apiTicket.assignTicketApi, '挂起窗口新确认仍零写').toHaveBeenCalledTimes(1)
  rec.page.actionsQuery.isFetching.value = false
  await flushQueries()
  await (rec.page as any).unassign()
  expect(rec.apiTicket.assignTicketApi, '新 GET 落定后新确认恢复写').toHaveBeenCalledTimes(2)
})

it('取消分派回包核上下文：同上下文定向原单，跨会话静默不触发新身份查询', async () => {
  // 同上下文成功：提示一次，刷新定向原单
  const ok = setup(2, undefined, false, { assigned_to: '11' }, { assign: true, unassign: true })
  await flushQueries()
  el.ElMessage.success.mockClear(); el.ElMessage.error.mockClear()
  ;(ok.page as any).queryClient.invalidateQueries.mockClear()
  await (ok.page as any).unassign()
  expect(ok.apiTicket.assignTicketApi).toHaveBeenCalledTimes(1)
  expect(el.ElMessage.success).toHaveBeenCalledTimes(1)
  const keys = (ok.page as any).queryClient.invalidateQueries.mock.calls.map((c: any) => JSON.stringify(c[0]?.queryKey))
  expect(keys.some((k: string) => k?.includes('18')), '刷新须定向原单').toBe(true)

  // 在途跨会话成功：静默——无提示、无任何失效查询（不触发新身份查询）
  const drift = setup(2, undefined, false, { assigned_to: '11' }, { assign: true, unassign: true })
  await flushQueries()
  el.ElMessage.success.mockClear(); el.ElMessage.error.mockClear()
  ;(drift.page as any).queryClient.invalidateQueries.mockClear()
  el.ElMessageBox.confirm = vi.fn(async () => undefined) as never
  const pending = deferred()
  drift.apiTicket.assignTicketApi.mockReturnValueOnce(pending.promise as never)
  const first = (drift.page as any).unassign()
  await flushQueries()
  expect(drift.apiTicket.assignTicketApi, '翻转前写须已发出').toHaveBeenCalledTimes(1)
  drift.session.generation = 2
  await flushQueries()
  pending.resolve(undefined)
  await first; await flushQueries()
  expect(drift.apiTicket.assignTicketApi).toHaveBeenCalledTimes(1)
  expect(el.ElMessage.success, '跨会话成功不得提示').not.toHaveBeenCalled()
  expect((drift.page as any).queryClient.invalidateQueries, '跨会话成功不得触发新身份查询').not.toHaveBeenCalled()

  // 在途跨会话拒绝：静默
  const rej = setup(2, undefined, false, { assigned_to: '11' }, { assign: true, unassign: true })
  await flushQueries()
  el.ElMessage.success.mockClear(); el.ElMessage.error.mockClear()
  ;(rej.page as any).queryClient.invalidateQueries.mockClear()
  el.ElMessageBox.confirm = vi.fn(async () => undefined) as never
  const pending2 = deferred()
  rej.apiTicket.assignTicketApi.mockReturnValueOnce(pending2.promise as never)
  const second = (rej.page as any).unassign()
  await flushQueries()
  expect(rej.apiTicket.assignTicketApi, '翻转前写须已发出').toHaveBeenCalledTimes(1)
  rej.session.generation = 2
  await flushQueries()
  pending2.reject({ response: { status: 403, data: { message: '无权取消' } } })
  await second.catch(() => {}); await flushQueries()
  expect(el.ElMessage.error, '跨会话拒绝不得提示').not.toHaveBeenCalled()
  expect(el.ElMessage.success).not.toHaveBeenCalled()
})

it('submitAssign 迟到成功跨会话不刷新；手动关闭后迟到拒绝不派生旧框错误；在途保留输入禁重入', async () => {
  // 迟到成功跨会话：无提示、无失效查询
  const late = setup(2, undefined, false, { assigned_to: '11' }, { assign: true, unassign: true })
  await flushQueries()
  el.ElMessage.success.mockClear()
  ;(late.page as any).queryClient.invalidateQueries.mockClear()
  const pending = deferred()
  late.apiTicket.assignTicketApi.mockReturnValueOnce(pending.promise as never)
  ;(late.page as any).openAssign()
  ;(late.page as any).assignForm.userId = '22'
  const first = (late.page as any).submitAssign()
  await flushQueries()
  expect(late.apiTicket.assignTicketApi, '翻转前写须已发出').toHaveBeenCalledTimes(1)
  late.session.generation = 2
  await flushQueries()
  pending.resolve(undefined)
  await first; await flushQueries()
  expect(el.ElMessage.success, '跨会话迟到成功不得提示').not.toHaveBeenCalled()
  expect((late.page as any).queryClient.invalidateQueries, '跨会话迟到成功不得触发新身份查询').not.toHaveBeenCalled()

  // 手动关闭后迟到拒绝：不派生旧框错误
  const manual = setup(2, undefined, false, { assigned_to: '11' }, { assign: true, unassign: true })
  await flushQueries()
  el.ElMessage.error.mockClear()
  const pending2 = deferred()
  manual.apiTicket.assignTicketApi.mockReturnValueOnce(pending2.promise as never)
  ;(manual.page as any).openAssign()
  ;(manual.page as any).assignForm.userId = '22'
  const second = (manual.page as any).submitAssign()
  await flushQueries()
  expect(manual.apiTicket.assignTicketApi, '关闭前写须已发出').toHaveBeenCalledTimes(1)
  ;(manual.page as any).assignVisible.value = false
  pending2.reject({ response: { status: 403, data: { message: '无权分派' } } })
  await second.catch(() => {}); await flushQueries()
  expect((manual.page as any).assignError.value, '手动关闭后迟到拒绝不得派生旧框错误').toBe('')

  // 在途保留输入并禁重入
  const inflight = setup(2, undefined, false, { assigned_to: '11' }, { assign: true, unassign: true })
  await flushQueries()
  const pending3 = deferred()
  inflight.apiTicket.assignTicketApi.mockReturnValueOnce(pending3.promise as never)
  ;(inflight.page as any).openAssign()
  ;(inflight.page as any).assignForm.userId = '22'
  const third = (inflight.page as any).submitAssign()
  await flushQueries()
  expect(inflight.apiTicket.assignTicketApi, '在途写须已发出').toHaveBeenCalledTimes(1)
  ;(inflight.page as any).submitAssign()
  pending3.resolve(undefined)
  await third; await flushQueries()
  expect(inflight.apiTicket.assignTicketApi, '在途重入不得二次发写').toHaveBeenCalledTimes(1)
  expect((inflight.page as any).assignForm.userId, '在途保留输入').toBe('22')
})
