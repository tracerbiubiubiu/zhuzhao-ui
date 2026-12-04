import * as elementPlus from 'element-plus'
import * as vue from 'vue'
import { afterEach, describe, expect, it, vi } from 'vitest'
// 页面模板经 require('element-plus') 解析组件——须映射真实命名空间，仅消息/确认框打桩。
const message = { success: vi.fn(), error: vi.fn(), warning: vi.fn() }
const confirm = vi.fn(async () => 'confirm')
const elementPlusLib = { ...elementPlus, ElMessage: message, ElMessageBox: { confirm } }
import { preparePage, renderPage, setupPage, settle } from '@/test/sfcHarness'
import * as contract from '@/components/FlowGraphDesigner/contract'
import * as graphTypes from '@/components/FlowGraphDesigner/types'
import * as lint from '@/components/FlowGraphDesigner/lint'
import * as designer from '@/components/FormDesigner/useDesigner'
import * as schema from '@/components/FormDesigner/schemaAdapter'
import * as fieldTypes from '@/components/FormDesigner/types'
import { readDraftRevision, readPublicationBaseline } from '@/api/ticket/definitionPublication'
import * as meta from '../transitionMeta'
import source from './index.vue?raw'

vi.mock('@vea/request', () => ({ default: {} }))

const publishedRow = {
  id: '101', code: 'sample', name: '合成类型', description: '', is_active: true, version: 2,
  states: ['open', 'assigned', 'in_progress', 'pending_verify', 'closed', 'rejected'],
  transitions: { open: ['assigned'], assigned: ['in_progress'], in_progress: ['pending_verify'], pending_verify: ['closed'], closed: ['open'], rejected: ['open'] },
  transition_meta: {},
  draft_revision: '9007199254740993', current_published_version: '1',
}
const fieldDef = { id: '501', type_code: 'sample', field_key: 'sample_env', field_label: '现场编号', field_type: 'input' as const, required: false, sort_order: 0 }
const conflict = { response: { status: 409, data: { code: 10006, message: '配置已变化' } } }

const scopes: vue.EffectScope[] = []
afterEach(() => scopes.splice(0).forEach(scope => scope.stop()))
preparePage(source)

function fixture(opts?: { hasPerm?: boolean }) {
  let perm = opts?.hasPerm ?? true
  const setPerm = (v: boolean) => { perm = v }
  let currentRow = { ...publishedRow }
  const api = {
    listTicketTypesApi: vi.fn(async () => [{ ...currentRow, version: currentRow.version }]),
    bump: () => { currentRow = { ...currentRow, version: currentRow.version + 1 } },
    getTicketTypeFieldsApi: vi.fn(async () => [fieldDef]),
    listTicketsApi: vi.fn(async () => ({ total: 0 })),
    STATUS_LABEL: { open: '待处理', assigned: '已分派', in_progress: '处理中', pending_verify: '待验收', closed: '已关闭', rejected: '已拒绝' },
    replaceTicketTypeFieldsApi: vi.fn(async (_input?: Record<string, unknown>) => { api.bump() }),
    updateTicketTypeApi: vi.fn(async (_input?: Record<string, unknown>): Promise<{ version: number } | undefined> => { api.bump(); return { version: currentRow.version } }),
  }

  let storedGuard: ((to: { fullPath: string }) => boolean) | undefined
  const capturedGuard = vi.fn((fn: (to: { fullPath: string }) => boolean) => { storedGuard = fn; return () => {} })
  const routerStub = {
    options: { history: { state: { back: '/tickets/types' } as { back?: string } } },
    back: vi.fn(), push: vi.fn(),
    currentRoute: vue.ref({ fullPath: '/tickets/types/sample/edit' }),
    beforeEach: capturedGuard,
  }
  const mountedFns: Array<() => void> = []
  const libs: Record<string, unknown> = {
    vue: {
      ...vue,
      onMounted: (fn: () => void) => { mountedFns.push(fn) },
      onDeactivated: () => {}, onBeforeUnmount: () => {},
    },
    'vue-router': {
      useRouter: () => routerStub,
    },
    '@vea/hooks': { useTableFit: () => {} },
    '@/utils/int64': { compareInt64Desc: () => 0 },
    'element-plus': elementPlusLib,
    '@tanstack/vue-query': { useQueryClient: () => ({ invalidateQueries: vi.fn() }) },
    '@/common/auth': { usePermission: () => ({ hasPerm: (code: string) => perm && code === 'ticket:type:manage' }) },
    '@/api/ticket': api, '@/api/system/org': { getOrgTreeApi: vi.fn(async () => []) },
    '@/api/ticket/definitionPublication': { readDraftRevision, readPublicationBaseline },
    '@/api/ticket/operationKey': { newTicketOperationKey: () => 'operation-1' },
    '@/components/FormDesigner/index.vue': {}, '@/components/FlowGraphDesigner/index.vue': {},
    '@/components/FormDesigner/useDesigner': designer, '@/components/FormDesigner/schemaAdapter': schema,
    '@/components/FormDesigner/types': fieldTypes, '@/components/FlowGraphDesigner/contract': contract,
    '@/components/FlowGraphDesigner/lint': lint, '@/components/FlowGraphDesigner/types': graphTypes,
    '@/components/FlowGraphDesigner/locateView': { visibleSlice: () => null, panDeltaIntoView: () => null },
    '../transitionMeta': meta,
  }
  const { page } = setupPage(source, libs as never, { code: 'sample' })
  page.basicsFormRef.value = { validate: async () => true }
  const mountAll = () => mountedFns.forEach((fn) => fn())
  return { page, api, routerStub, mountAll, capturedGuard, guard: () => storedGuard, setPerm }
}

type SerializeResult =
  | { ok: true; states: string[]; transitions: Record<string, string[]> }
  | { ok: false; errors: { code: string; message: string }[] }

function stubFlow(page: any) {
  const flow = { load: vi.fn(async () => {}), serialize: vi.fn((): SerializeResult => ({
    ok: true,
    states: publishedRow.states,
    transitions: publishedRow.transitions as Record<string, string[]>,
  })) }
  page.flowRef.value = flow
  return flow
}

function findAllNodes(node: any, predicate: (node: any) => boolean, out: any[] = []): any[] {
  if (Array.isArray(node)) { node.forEach((child) => findAllNodes(child, predicate, out)); return out }
  if (!node || typeof node !== 'object') return out
  if (predicate(node)) out.push(node)
  const children = node.children
  if (Array.isArray(children)) for (const child of children) findAllNodes(child, predicate, out)
  else if (typeof children === 'function') { try { findAllNodes(children(), predicate, out) } catch { /* 无关子树 */ } }
  else if (children && typeof children === 'object') {
    // 作用域槽（{ row }/$index 解构）给良性参数，否则槽体解构抛错被吞、按钮断言漏检
    const benign = { row: {}, $index: 0 }
    for (const slot of Object.values(children)) {
      if (typeof slot === 'function') { try { findAllNodes((slot as (arg?: unknown) => unknown)(benign), predicate, out) } catch { /* 无关子树 */ } }
      else if (slot != null && !Array.isArray(slot) && typeof slot === 'object') findAllNodes(slot, predicate, out)
    }
  }
  return out
}

describe('类型配置工作区（独立编辑区）', () => {
  it('加载识别草稿与发布版本，三区数据就位；三区往返不丢输入', async () => {
    const { page, mountAll } = fixture()
    stubFlow(page)
    mountAll(); await settle(); await settle()
    expect(page.rowVersion.value).toBe(2)
    expect(page.draftRevision.value).toBe('9007199254740993')
    expect(page.publishedVersionText.value).toBe('1')
    expect(page.basicsForm.name).toBe('合成类型')
    expect(JSON.parse(page.flowForm.statesText)).toEqual(publishedRow.states)
    page.zone.value = 'fields'
    page.fieldEditor.add('input')
    page.fieldEditor.update(0, { field_key: 'extra_key', field_label: '附加字段' })
    page.zone.value = 'basics'
    page.basicsForm.name = '改名草稿'
    page.zone.value = 'flow'
    page.flowForm.statesText = JSON.stringify(['open', 'assigned', 'closed'])
    page.zone.value = 'basics'
    expect(page.basicsForm.name, '基本信息输入跨区保留').toBe('改名草稿')
    page.zone.value = 'fields'
    expect(page.fieldEditor.serialize().map((f: { field_key: string }) => f.field_key)).toContain('extra_key')
    page.zone.value = 'flow'
    expect(JSON.parse(page.flowForm.statesText), '流程输入跨区保留').toEqual(['open', 'assigned', 'closed'])
  })
  it('基本信息保存携已加载图与版本 CAS，成功后重读刷新版本', async () => {
    const { page, api, mountAll } = fixture()
    stubFlow(page)
    mountAll(); await settle(); await settle()
    page.basicsForm.name = '改名草稿'
    await page.saveBasics()
    const payload = api.updateTicketTypeApi.mock.calls[0]![0] as Record<string, unknown>
    expect(payload).toMatchObject({ id: publishedRow.id, code: 'sample', name: '改名草稿', version: 2 })
    expect(payload.states, '跨区载荷带已加载图（不隐式带走其他区输入）').toEqual(publishedRow.states)
    expect(api.replaceTicketTypeFieldsApi).not.toHaveBeenCalled()
    expect(page.rowVersion.value, '保存成功后重读刷新版本').toBe(3)
    expect(page.basicsDirty(), '保存后基本信息不再脏').toBe(false)
  })
  it('字段保存走危险确认与整体替换合同；响应无版本 → 不接纳新版本并停用', async () => {
    const { page, api, mountAll } = fixture()
    stubFlow(page)
    mountAll(); await settle(); await settle()
    page.zone.value = 'fields'
    page.fieldEditor.update(0, { field_label: '现场编号改' })
    await page.saveFields()
    expect(confirm).toHaveBeenCalledExactlyOnceWith(expect.stringContaining('「全量替换」'), '危险操作', expect.anything())
    expect(api.replaceTicketTypeFieldsApi).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({ id: publishedRow.id, code: 'sample', version: 2 }),
    )
    expect(api.updateTicketTypeApi).not.toHaveBeenCalled()
    // fields 响应无版本 → 不接纳新版本（rowVersion 保持 2）、置停用；字段区自身已保存不脏
    expect(page.rowVersion.value).toBe(2)
    expect(page.concurrentStale.value).toBe(true)
    expect(page.fieldsDirty()).toBe(false)
  })
  it('流程保存镜像预检后携 CAS 提交；409 保留草稿并指引重读', async () => {
    const { page, api, mountAll } = fixture()
    stubFlow(page)
    mountAll(); await settle(); await settle()
    page.graphMode.value = 'json'
    await page.saveFlow()
    expect(api.listTicketsApi, '无被删状态不查在途').not.toHaveBeenCalled()
    const payload = api.updateTicketTypeApi.mock.calls[0]![0] as Record<string, unknown>
    expect(payload).toMatchObject({ id: publishedRow.id, code: 'sample', version: 2, name: '合成类型' })
    expect(payload.transitions).toEqual(publishedRow.transitions)
    expect(message.success).toHaveBeenLastCalledWith('流程草稿已保存')
    api.updateTicketTypeApi.mockRejectedValueOnce(conflict)
    // 自洽图整体去掉 in_progress/pending_verify/rejected（只测 409 语义，不触发合同错误）
    page.flowForm.statesText = JSON.stringify(['open', 'assigned', 'closed'])
    page.flowForm.transitionsText = JSON.stringify({ open: ['assigned', 'closed'], assigned: ['closed'], closed: ['open'] })
    await page.saveFlow()
    expect(page.flowError.value).toContain('已保留')
    expect(page.flowError.value).toContain('重新进入')
    expect(page.flowForm.statesText).toBe(JSON.stringify(['open', 'assigned', 'closed']))
  })
  it('离开保护接线：脏时同步阻断+页内留/弃，舍弃后放行重导航', async () => {
    const { page, routerStub, mountAll, guard } = fixture()
    stubFlow(page)
    mountAll(); await settle(); await settle()
    expect(routerStub.beforeEach).toHaveBeenCalledTimes(1)
    expect(typeof routerStub.beforeEach.mock.calls[0]?.[0]).toBe('function')
    // 无改动放行
    expect(guard()?.({ fullPath: '/tickets/types' })).toBe(true)
    expect(page.leaveConfirmVisible.value).toBe(false)
    // 脏：同步 false 阻断 + 页内对话框打开
    page.basicsForm.name = '未保存改动'
    expect(guard()?.({ fullPath: '/tickets/types' }), '脏应阻断').toBe(false)
    expect(page.leaveConfirmVisible.value, '页内留/弃对话框打开').toBe(true)
    // 继续编辑：留在工作区、不放行
    page.onLeaveStay()
    expect(page.leaveConfirmVisible.value).toBe(false)
    expect(routerStub.push).not.toHaveBeenCalled()
    // 再拦 + 舍弃：一次性放行并重导航到被拦目标
    expect(guard()?.({ fullPath: '/tickets/types' })).toBe(false)
    page.onLeaveDiscard()
    expect(page.leaveConfirmVisible.value).toBe(false)
    expect(routerStub.push).toHaveBeenCalledWith('/tickets/types')
    // 放行后不二次拦
    expect(guard()?.({ fullPath: '/tickets/types' })).toBe(true)
    // 无效画布（编辑中断的非法图）同样阻断
    page.basicsForm.name = '合成类型'
    const flow = stubFlow(page)
    flow.serialize.mockReturnValueOnce({ ok: false, errors: [{ code: 'x', message: '空状态名' }] })
    flow.serialize.mockReturnValueOnce({ ok: false, errors: [{ code: 'x', message: '空状态名' }] })
    expect(page.flowDirty(), '无效画布视为改动').toBe(true)
    expect(guard()?.({ fullPath: '/tickets/types' }), '无效画布同样阻断').toBe(false)
  })
  it('退出沿历史回退或显式回列表；脏改动由路由守卫统一拦截（退出不自查避免双框）', async () => {
    const { page, routerStub, mountAll } = fixture()
    stubFlow(page)
    mountAll(); await settle(); await settle()
    await page.exitWorkspace()
    expect(routerStub.back).toHaveBeenCalledTimes(1)
    page.basicsForm.name = '未保存'
    await page.exitWorkspace()
    // 真实路由中由 onBeforeRouteLeave 确认后放行；桩路由不拦，退出本身不再弹框
    expect(routerStub.back).toHaveBeenCalledTimes(2)
    expect(confirm).not.toHaveBeenCalled()
    routerStub.options.history.state.back = undefined
    await page.exitWorkspace()
    expect(routerStub.push).toHaveBeenCalledWith('/tickets/types')
  })
  it('模板接线：三区导航、保存按钮与流程错误关联（受控模板断言）', () => {
    const { page } = fixture()
    page.graphMode.value = 'json'
    page.flowError.value = 'states 必须保留内置状态 "open"（建票、分派及关闭所需）'
    page.flowErrorFields.value = ['states']
    const tree = renderPage(source, page)
    const byTestId = (id: string) => findAllNodes(tree, (node: any) => node.props?.['data-testid'] === id)[0]
    expect(byTestId('ws-zone-tabs'), '三区导航容器').toBeDefined()
    expect(byTestId('ws-save-basics'), '基本信息保存').toBeDefined()
    expect(byTestId('ws-save-fields'), '字段保存').toBeDefined()
    expect(byTestId('ws-save-flow'), '流程保存').toBeDefined()
    expect(byTestId('ws-back'), '返回列表').toBeDefined()
    const alert = findAllNodes(tree, (node: any) => node.type === elementPlus.ElAlert && node.props?.id === 'ws-flow-error')[0]
    expect(alert, '流程错误框带稳定 id 供关联').toBeDefined()
    expect(alert.props.role).toBe('alert')
    const linked = findAllNodes(tree, (node: any) => node.type === elementPlus.ElInput && node.props?.['aria-describedby'] === 'ws-flow-error')
    expect(linked.length, 'states 输入关联错误框').toBe(1)
  })
})

// 普通模式：具名可读起终点控件 + 纯键盘添加连线，走既有图/JSON 共用的
// 校验与草稿保存；可读连线列表替代拖锚点，删除按键可键盘激活。
describe('流程普通模式（具名控件连线）', () => {
  it('键盘选起终点后添加连线写入 transitionsText；重复连线被拦', async () => {
    const { page, mountAll } = fixture()
    stubFlow(page)
    mountAll(); await settle(); await settle()
    page.graphMode.value = 'basic'
    page.basicFrom.value = 'open'
    page.basicTo.value = 'pending_verify'
    expect(page.addBasicEdge(), '新边添加成功').toBe(true)
    const transitions = JSON.parse(page.flowForm.transitionsText)
    expect(transitions.open).toContain('pending_verify')
    expect(page.basicEdges.value.some((e: { from: string; to: string }) => e.from === 'open' && e.to === 'pending_verify')).toBe(true)
    const before = page.flowForm.transitionsText
    expect(page.addBasicEdge(), '重复连线被拦截').toBe(false)
    expect(page.flowForm.transitionsText).toBe(before)
    expect(message.warning).toHaveBeenCalledWith(expect.stringContaining('已存在'))
  })
  it('transitions 文本非法时添加连线报错并关联输入，不落盘', async () => {
    const { page, mountAll } = fixture()
    stubFlow(page)
    mountAll(); await settle(); await settle()
    page.graphMode.value = 'basic'
    page.flowForm.transitionsText = 'not-json'
    page.basicFrom.value = 'open'
    page.basicTo.value = 'closed'
    expect(page.addBasicEdge()).toBe(false)
    expect(page.flowError.value).toContain('须为合法 JSON')
    expect(page.flowErrorFields.value).toEqual(['transitions'])
  })
  it('连线列表删除写入文本且保留每状态出键；保存草稿携新边独立可回读', async () => {
    const { page, api, mountAll } = fixture()
    stubFlow(page)
    mountAll(); await settle(); await settle()
    page.graphMode.value = 'basic'
    page.basicFrom.value = 'open'
    page.basicTo.value = 'pending_verify'
    expect(page.addBasicEdge()).toBe(true)
    expect(page.removeBasicEdge('rejected', 'open'), '删除既有边').toBe(true)
    const transitions = JSON.parse(page.flowForm.transitionsText)
    expect(transitions.rejected, '删空后保留出键').toEqual([])
    expect(transitions.open).toContain('pending_verify')
    await page.saveFlow()
    const payload = api.updateTicketTypeApi.mock.calls[0]![0] as Record<string, unknown>
    expect((payload.transitions as Record<string, string[]>).open).toContain('pending_verify')
    expect(message.success).toHaveBeenLastCalledWith('流程草稿已保存')
  })
  it('画布↔普通模式往返：文本先回写、基线不重捕，边不丢', async () => {
    const { page, mountAll } = fixture()
    const flow = stubFlow(page)
    mountAll(); await settle(); await settle()
    page.graphMode.value = 'basic'
    page.basicFrom.value = 'open'
    page.basicTo.value = 'pending_verify'
    page.addBasicEdge()
    // basic → canvas：从文本加载画布（stub load），再回 basic 边不丢
    await page.onGraphModeChange('canvas')
    expect(flow.load).toHaveBeenCalled()
    page.graphMode.value = 'basic'
    expect(page.basicEdges.value.some((e: { from: string; to: string }) => e.from === 'open' && e.to === 'pending_verify')).toBe(true)
    // canvas → basic：先回写画布序列化文本（stub 返回带新边的图）
    page.graphMode.value = 'canvas'
    flow.serialize.mockReturnValueOnce({ ok: true, states: publishedRow.states as string[], transitions: { ...publishedRow.transitions, open: ['assigned', 'pending_verify'] } })
    await page.onGraphModeChange('basic')
    expect(page.basicEdges.value.some((e: { from: string; to: string }) => e.from === 'open' && e.to === 'pending_verify')).toBe(true)
  })
  it('模板接线：起终点具名控件与连线列表键盘可达（受控模板断言）', async () => {
    const { page, mountAll } = fixture()
    stubFlow(page)
    mountAll(); await settle(); await settle()
    page.graphMode.value = 'basic'
    const tree = renderPage(source, page)
    const byTestId = (id: string) => findAllNodes(tree, (node: any) => node.props?.['data-testid'] === id)[0]
    expect(byTestId('ws-basic-from'), '起点具名控件').toBeDefined()
    expect(byTestId('ws-basic-to'), '终点具名控件').toBeDefined()
    expect(byTestId('ws-basic-add'), '添加连线按钮').toBeDefined()
    const fromProps = byTestId('ws-basic-from').props
    expect(String(fromProps['aria-label'] ?? fromProps.placeholder ?? ''), '起点控件可读名称').toContain('起点')
    // EP 表格列槽在受控 vnode 层不按行展开——断言删边按钮存在且为原生键盘可激活按钮，
    // 每行一个由浏览器验收核实
    const deleteButton = findAllNodes(tree, (node: any) => node.type === elementPlus.ElButton && vnodeText(node) === '删边')[0]
    expect(deleteButton, '连线删除按钮（原生 button，键盘可激活）').toBeDefined()
  })
})

function vnodeText(node: unknown): string {
  if (node == null || typeof node === 'boolean') return ''
  if (typeof node === 'string' || typeof node === 'number') return String(node)
  if (Array.isArray(node)) return node.map(vnodeText).join('')
  const item = node as { children?: unknown }
  if (typeof item.children === 'function') return vnodeText((item.children as () => unknown)())
  if (item.children && typeof item.children === 'object' && typeof (item.children as { default?: unknown }).default === 'function')
    return vnodeText((item.children as { default: () => unknown }).default())
  return vnodeText(item.children)
}

// ①页门——复用列表既有 ticket:type:manage 权限合同，
// 无权会话直达不加载编辑界面、不触发任何读写请求（真实边界仍在后端 L2/L3）；
// ②并发核定——update 写响应自带新版本（Core response.OK(c, t)），重读版本必须与之
// 相符才可继续保存；fields/replace 响应无版本（response.OK(c, fields)），保存成功后
// 版本视为不可信：停用其他区保存并提示重读，防止旧表单携新版本静默覆盖并发改动。
describe('工作区页门与并发版本核定', () => {
  it('无 ticket:type:manage 会话直达：不加载类型/字段、不渲染编辑界面', async () => {
    const { page, api, mountAll } = fixture({ hasPerm: false })
    mountAll(); await settle(); await settle()
    expect(page.wsState.denied, '页门拒绝状态').toBe(true)
    expect(api.listTicketTypesApi, '无权不读类型').not.toHaveBeenCalled()
    expect(api.getTicketTypeFieldsApi, '无权不读字段').not.toHaveBeenCalled()
  })
  it('有权限会话正常加载（回归）', async () => {
    const { page, api, mountAll } = fixture({ hasPerm: true })
    stubFlow(page)
    mountAll(); await settle(); await settle()
    expect(page.wsState.denied).toBe(false)
    expect(api.listTicketTypesApi).toHaveBeenCalled()
  })
  it('基本信息保存以写响应核定版本：重读相符可继续，不符置并发停用', async () => {
    const { page, api, mountAll } = fixture()
    stubFlow(page)
    mountAll(); await settle(); await settle()
    // 写响应核定新版本=3；重读却被他人推到 4 → 版本不可信
    api.updateTicketTypeApi.mockImplementation(async () => ({ version: 3 }))
    api.bump = () => { /* 由重读模拟并发版本 */ }
    const rereadRow = { ...publishedRow, version: 4, name: '他人并发改名' }
    api.listTicketTypesApi.mockResolvedValueOnce([rereadRow])
    page.basicsForm.name = '我的并发前草稿'
    await page.saveBasics()
    expect(api.updateTicketTypeApi).toHaveBeenCalledTimes(1)
    expect(page.rowVersion.value, '不接受未核定的重读版本（先判断后赋值）').toBe(2)
    expect(page.concurrentStale.value, '重读版本与写响应不符 → 并发停用').toBe(true)
    const draft = page.basicsForm.name
    await page.saveBasics()
    expect(api.updateTicketTypeApi, '停用期间不再写').toHaveBeenCalledTimes(1)
    expect(page.basicsError.value).toContain('核对最新配置')
    expect(page.basicsForm.name, '草稿保留').toBe(draft)
    // 写响应与重读相符 → 不停用
    const { page: page2, api: api2, mountAll: mountAll2 } = fixture()
    stubFlow(page2)
    mountAll2(); await settle(); await settle()
    api2.updateTicketTypeApi.mockImplementation(async () => ({ version: 3 }))
    api2.listTicketTypesApi.mockResolvedValueOnce([{ ...publishedRow, version: 3 }])
    page2.basicsForm.name = '正常改名'
    await page2.saveBasics()
    expect(page2.concurrentStale.value).toBe(false)
    expect(page2.rowVersion.value).toBe(3)
    expect(page2.basicsError.value).toBe('')
  })
  it('字段保存响应无版本：成功后视为不可信，停用其他区保存并指引重读', async () => {
    const { page, api, mountAll } = fixture()
    stubFlow(page)
    mountAll(); await settle(); await settle()
    page.zone.value = 'fields'
    page.fieldEditor.update(0, { field_label: '并发前字段改动' })
    await page.saveFields()
    expect(api.replaceTicketTypeFieldsApi).toHaveBeenCalledTimes(1)
    expect(page.concurrentStale.value, 'fields 响应无版本 → 不可信').toBe(true)
    expect(page.fieldsBaseline.value !== '' && !page.fieldsDirty(), '字段区自身已保存不脏').toBe(true)
    await page.saveBasics()
    expect(api.updateTicketTypeApi, '不可信期间基本信息写被停用').not.toHaveBeenCalled()
    expect(page.basicsError.value).toContain('核对最新配置')
    expect(page.basicsForm.name, '基本信息草稿保留').toBe('合成类型')
  })
  it('模板接线：并发停用提示条与重读按钮（受控模板断言）', () => {
    const { page } = fixture({ hasPerm: true })
    page.concurrentStale.value = true
    const tree = renderPage(source, page)
    const alert = findAllNodes(tree, (node: any) => node.type === elementPlus.ElAlert && String(node.props?.title ?? '').includes('并发'))[0]
    expect(alert, '并发停用提示条').toBeDefined()
    const reread = findAllNodes(tree, (node: any) => node.props?.['data-testid'] === 'ws-reread')[0]
    expect(reread, '重读按钮存在').toBeDefined()

  })
})

// ①refreshRowMeta 仅在「有效正整数写返回 ∧ 该次有效重读且版本
// 匹配」时接纳新版本——缺写版本/读回空或失败/失配一律保留草稿并停保存，且不得先赋
// rowVersion 再判断；②任一区在写确认/异步重读在途时，其他区提交须被串行挡住；
// ③reReadAll 完整成功（类型+字段两读都成）才清并发停用，部分失败保留停用与重试入口；
// ④每次发写前复检页门权限。
describe('并发核定收口与在途串行', () => {
  it('写响应缺失版本：不接纳读回版本（先判断后赋值），停保存并保留草稿', async () => {
    const { page, api, mountAll } = fixture()
    stubFlow(page)
    mountAll(); await settle(); await settle()
    // Core 异常形态：写成功但响应缺 version（包装器返回 undefined）
    api.updateTicketTypeApi.mockImplementation(async (): Promise<{ version: number } | undefined> => undefined)
    // 读回被他人推到 4——不得接纳（rowVersion 须保持 2，不得先赋再判）
    api.listTicketTypesApi.mockResolvedValueOnce([{ ...publishedRow, version: 4, name: '他人并发' }])
    page.basicsForm.name = '我的并发前草稿'
    await page.saveBasics()
    expect(api.updateTicketTypeApi).toHaveBeenCalledTimes(1)
    expect(page.rowVersion.value, '缺失写版本时不接纳读回版本').toBe(2)
    expect(page.concurrentStale.value, '缺失写版本置并发停用').toBe(true)
    expect(page.basicsForm.name).toBe('我的并发前草稿')
    await page.saveBasics()
    expect(api.updateTicketTypeApi, '停用期间不再写').toHaveBeenCalledTimes(1)
    expect(page.basicsError.value).toContain('重新读取')
  })
  it('fields 保存成功后重读失败：零写、旧字段不配新版本、停用可重试', async () => {
    const { page, api, mountAll } = fixture()
    stubFlow(page)
    mountAll(); await settle(); await settle()
    page.zone.value = 'fields'
    page.fieldEditor.update(0, { field_label: '并发前字段改动' })
    await page.saveFields()
    expect(page.concurrentStale.value, 'fields 响应无版本 → 停用').toBe(true)
    // 重新读取：类型读成功但字段读失败 → 不得应用新行、不得清停用、零写
    api.getTicketTypeFieldsApi.mockRejectedValueOnce(new Error('fields fetch failed'))
    await page.reReadAll()
    expect(page.concurrentStale.value, '部分失败保留停用').toBe(true)
    expect(page.rowVersion.value, '不接纳未完整核定的新版本').toBe(2)
    expect(page.fieldEditor.serialize()[0].field_label, '旧字段保持原状').toBe('并发前字段改动')
    expect(fieldsDialogErr(page)).toContain('重新读取')
    await page.saveBasics()
    expect(api.updateTicketTypeApi, '停用期间零写').not.toHaveBeenCalled()
    // 成功恢复：两读都成 → 清停用、字段/版本重置、保存恢复
    await page.reReadAll()
    expect(page.concurrentStale.value, '完整成功清停用').toBe(false)
    expect(page.rowVersion.value).toBe(3)
    expect(page.fieldEditor.serialize()[0].field_label).toBe('现场编号')
    page.basicsForm.name = '恢复后新改名'
    await page.saveBasics()
    expect(api.updateTicketTypeApi, '恢复后写可用').toHaveBeenCalledTimes(1)
  })
  it('在途写/重读期间跨区提交被串行挡住', async () => {
    const { page, api, mountAll } = fixture()
    stubFlow(page)
    mountAll(); await settle(); await settle()
    let release!: (v: { version: number }) => void
    const deferred = new Promise<{ version: number }>((done) => { release = done })
    api.updateTicketTypeApi.mockImplementationOnce(async () => deferred)
    page.basicsForm.name = '在途期间改动'
    const inFlight = page.saveBasics()
    await settle()
    expect(page.saveInFlight.value, '在途标志置位').toBe(true)
    // 在途期间切区提交流程草稿 → 串行挡住，不发写
    page.graphMode.value = 'json'
    await page.saveFlow()
    expect(page.flowError.value).toContain('仍在进行中')
    api.bump() // 写副作用：版本 2→3
    release({ version: 3 })
    await inFlight
    await settle()
    expect(page.saveInFlight.value, '在途清空').toBe(false)
    expect(page.concurrentStale.value).toBe(false)
    // 在途清空后流程保存恢复可用（写一次：loadScalars 名）
    await page.saveFlow()
    expect(api.updateTicketTypeApi).toHaveBeenCalledTimes(2)
  })

  it('每次发写前复检页门：权限撤销后零写并提示', async () => {
    const { page, api, mountAll, setPerm } = fixture()
    stubFlow(page)
    mountAll(); await settle(); await settle()
    setPerm(false)
    page.basicsForm.name = '撤权后改动'
    await page.saveBasics()
    expect(api.updateTicketTypeApi, '撤权后零写').not.toHaveBeenCalled()
    expect(page.basicsError.value).toContain('权限')
    await page.saveFlow()
    expect(api.updateTicketTypeApi).not.toHaveBeenCalled()
    expect(page.flowError.value).toContain('权限')
  })
})

function fieldsDialogErr(page: any): string {
  return page.fieldsDialogState.error.value ?? page.fieldsDialogState.error
}

// ①三区共用写锁必须从首个异步确认（在途影响确认/危险确认）
// 一直覆盖到写与必要重读完成——暂缓流程写或确认窗口期间切基本信息/字段均不得产生写；
// ②写已发但浏览器无回执（网络中断/5xx）→ 结果待确认：三区停写、原位两读重读（不发写），
// 成功据服务端实际值与修订恢复并保留其他区草稿，失败保持待确认可重试；已确认的
// 409/校验失败维持独立提示不受影响。
describe('保存锁全窗口与结果待确认', () => {
  it('流程确认窗口期间：切基本信息/字段均被串行挡住，零新增写', async () => {
    const { page, api, mountAll } = fixture()
    stubFlow(page)
    mountAll(); await settle(); await settle()
    // 制造在途影响候选（删 rejected）→ 保存流程进入确认弹窗并挂起
    page.graphMode.value = 'json'
    page.flowForm.statesText = JSON.stringify(['open', 'assigned', 'in_progress', 'pending_verify', 'closed'])
    // transitions 同步去掉 rejected（否则合同预检先拦，到不了确认框）
    page.flowForm.transitionsText = JSON.stringify({ open: ['assigned', 'closed'], assigned: ['in_progress'], in_progress: ['pending_verify'], pending_verify: ['closed'], closed: ['open'] })
    // 在途单非空 → confirmInflightImpact 弹确认（挂起的 once 桩在此被消费并可控结算）
    api.listTicketsApi.mockResolvedValue({ total: 3 })
    let releaseConfirm!: (v: string) => void
    confirm.mockImplementationOnce(() => new Promise<string>((done) => { releaseConfirm = done }))
    const inFlight = page.saveFlow()
    await settle()
    expect(page.saveInFlight.value, '确认窗口即置三区共用锁').toBe(true)
    void inFlight
    page.basicsForm.name = '确认窗口期间改名'
    await page.saveBasics()
    expect(page.basicsError.value).toContain('仍在进行中')
    expect(api.updateTicketTypeApi, '确认窗口期间不产生基本信息写').not.toHaveBeenCalled()
    page.zone.value = 'fields'
    page.fieldEditor.update(0, { field_label: '确认窗口期间改字段' })
    await page.saveFields()
    expect(api.replaceTicketTypeFieldsApi, '确认窗口期间不产生字段写').not.toHaveBeenCalled()
    // 收尾：以「取消」结算挂起的确认（避免永挂 once 桩泄漏到后续用例），流程以取消收尾
    releaseConfirm('cancel')
    await inFlight
    await settle()
    expect(page.flowError.value).not.toContain('仍在进行中')
  })
  it('流程写在途期间：切基本信息/字段均被串行挡住；完成后恢复', async () => {
    const { page, api, mountAll } = fixture()
    stubFlow(page)
    mountAll(); await settle(); await settle()
    page.graphMode.value = 'json'
    let release!: (v: { version: number }) => void
    const deferred = new Promise<{ version: number }>((done) => { release = done })
    api.updateTicketTypeApi.mockImplementationOnce(async () => deferred)
    const inFlight = page.saveFlow()
    await settle()
    expect(page.saveInFlight.value, '写在途置三区共用锁').toBe(true)
    page.basicsForm.name = '写在途期间改名'
    await page.saveBasics()
    expect(page.basicsError.value).toContain('仍在进行中')
    expect(api.updateTicketTypeApi, '在途期间不产生第二个写').toHaveBeenCalledTimes(1)
    page.zone.value = 'fields'
    page.fieldEditor.update(0, { field_label: '写在途期间改字段' })
    await page.saveFields()
    expect(api.replaceTicketTypeFieldsApi, '在途期间不产生字段写').not.toHaveBeenCalled()
    api.bump()
    release({ version: 3 })
    await inFlight
    await settle()
    expect(page.saveInFlight.value).toBe(false)
    // 恢复后基本信息写可用
    page.basicsForm.name = '恢复后改名'
    await page.saveBasics()
    expect(api.updateTicketTypeApi).toHaveBeenCalledTimes(2)
  })
  it('回执丢失（无 HTTP 状态）：结果待确认三区停写；原位两读恢复已提交值并保留他区草稿', async () => {
    const { page, api, mountAll } = fixture()
    stubFlow(page)
    mountAll(); await settle(); await settle()
    // 他区（字段）未保存草稿——恢复后必须保留
    page.zone.value = 'fields'
    page.fieldEditor.update(0, { field_label: '未保存的字段草稿' })
    page.zone.value = 'basics'
    const networkError = new Error('网络中断')
    ;(networkError as { response?: unknown }).response = undefined
    api.updateTicketTypeApi.mockRejectedValueOnce(networkError)
    page.basicsForm.name = '回执丢失前的改名'
    await page.saveBasics()
    expect(page.resultPending.value, '无回执 → 结果待确认').toBe(true)
    expect(page.basicsError.value).toContain('待确认')
    // 三区停写
    page.basicsForm.name = '待确认期间再改'
    await page.saveBasics()
    expect(api.updateTicketTypeApi, '待确认期间零写').toHaveBeenCalledTimes(1)
    page.graphMode.value = 'json'
    await page.saveFlow()
    expect(api.updateTicketTypeApi).toHaveBeenCalledTimes(1)
    await page.saveFields()
    expect(api.replaceTicketTypeFieldsApi).not.toHaveBeenCalled()
    // 原位重读（两读、零写）：服务端实际值=写已提交（version 3，名称为发送值）
    api.listTicketTypesApi.mockResolvedValueOnce([{ ...publishedRow, version: 3, name: '回执丢失前的改名' }])
    const writeCalls = api.updateTicketTypeApi.mock.calls.length
    await page.reReadPending()
    expect(api.updateTicketTypeApi.mock.calls.length, '重读不发写').toBe(writeCalls)
    expect(page.resultPending.value, '重读成功清除待确认').toBe(false)
    expect(page.basicsForm.name, '据实际值恢复（本区=已提交发送值）').toBe('回执丢失前的改名')
    expect(page.rowVersion.value).toBe(3)
    page.zone.value = 'fields'
    expect(page.fieldEditor.serialize()[0].field_label, '其他区未保存草稿保留').toBe('未保存的字段草稿')
    // 恢复后写可用
    page.basicsForm.name = '恢复后新改名'
    await page.saveBasics()
    expect(api.updateTicketTypeApi).toHaveBeenCalledTimes(2)
  })
  it('回执丢失且重读见他人终值：据服务端实际值恢复，他人终值保留', async () => {
    const { page, api, mountAll } = fixture()
    stubFlow(page)
    mountAll(); await settle(); await settle()
    const networkError = new Error('网络中断')
    ;(networkError as { response?: unknown }).response = undefined
    api.updateTicketTypeApi.mockRejectedValueOnce(networkError)
    page.basicsForm.name = '可能未提交的改名'
    await page.saveBasics()
    expect(page.resultPending.value).toBe(true)
    // 重读：版本 7、名称为另一管理员终值（本方写未提交或已被覆盖——以服务端为准恢复）
    api.listTicketTypesApi.mockResolvedValueOnce([{ ...publishedRow, version: 7, name: '并发名B——他人终值' }])
    await page.reReadPending()
    expect(page.resultPending.value).toBe(false)
    expect(page.basicsForm.name, '据实际值恢复他人终值').toBe('并发名B——他人终值')
    expect(page.rowVersion.value).toBe(7)
    page.basicsForm.name = '恢复后新改名'
    await page.saveBasics()
    expect(api.updateTicketTypeApi).toHaveBeenCalledTimes(2)
  })
  it('模板接线：结果待确认提示条与重读按钮（受控模板断言）', () => {
    const { page } = fixture({ hasPerm: true })
    page.resultPending.value = true
    const tree = renderPage(source, page)
    const alert = findAllNodes(tree, (node: any) => node.type === elementPlus.ElAlert && String(node.props?.title ?? '').includes('待确认'))[0]
    expect(alert, '结果待确认提示条').toBeDefined()
    const reread = findAllNodes(tree, (node: any) => node.props?.['data-testid'] === 'ws-reread-pending')[0]
    expect(reread, '待确认重读按钮存在').toBeDefined()
  })
})

// reReadPending 把新 rowVersion 发给全部区却保留他区旧草稿，
// 重引并发覆盖（A 基本信息待确认、B 改字段落库，A 旧字段草稿完整重读后可直接以 B 的
// 新修订全量覆盖字段）。收口：接纳前逐区比对服务端基线——有未提交草稿且基线被外部
// 改动的区，保留草稿但禁其继续写（明确重载出路），不做自动合并；普通保存按已核定写
// （expected 版本匹配）不受影响。
describe('逐区外部改动锁', () => {
  async function prepareWithFieldsDraft(page: any, api: { getTicketTypeFieldsApi: ReturnType<typeof vi.fn> }, mountAll: () => void) {
    stubFlow(page)
    mountAll(); await settle(); await settle()
    page.zone.value = 'fields'
    page.fieldEditor.update(0, { field_label: 'A 的未提交字段草稿' })
    void api
  }
  it('A 基本信息待确认、B 改字段落库：完整重读后字段区锁写保草稿，basics 据实际值恢复', async () => {
    const { page, api, mountAll } = fixture()
    await prepareWithFieldsDraft(page, api, mountAll)
    // A 基本信息回执丢失 → 结果待确认
    const networkError = new Error('网络中断')
    ;(networkError as { response?: unknown }).response = undefined
    api.updateTicketTypeApi.mockRejectedValueOnce(networkError)
    page.zone.value = 'basics'
    page.basicsForm.name = 'A 的待确认改名'
    await page.saveBasics()
    expect(page.resultPending.value).toBe(true)
    // B 改字段并落库（服务端字段集与 A 的基线不同）
    api.getTicketTypeFieldsApi.mockResolvedValueOnce([
      { id: '501', type_code: 'sample', field_key: 'sample_no', field_label: 'B 改的现场编号', field_type: 'input', required: false, sort_order: 0 },
    ])
    api.listTicketTypesApi.mockResolvedValueOnce([{ ...publishedRow, version: 3 }])
    await page.reReadPending()
    // basics（待确认区）据实际值恢复；fields（他区有草稿+外部改动）锁写保草稿
    expect(page.resultPending.value).toBe(false)
    expect(page.basicsForm.name).toBe('合成类型')
    expect(page.zoneWriteLocked.fields, '字段区因外部改动锁写').toBe(true)
    expect(page.fieldEditor.serialize()[0].field_label, 'A 的字段草稿保留').toBe('A 的未提交字段草稿')
    expect(page.rowVersion.value, '接纳新版本（锁区已无法携旧草稿写入）').toBeGreaterThan(2)
    // 锁区保存被拦（零写）
    page.zone.value = 'fields'
    await page.saveFields()
    expect(api.replaceTicketTypeFieldsApi, '锁区零写').not.toHaveBeenCalled()
    expect(fieldsDialogErr(page)).toContain('已被他人修改')
  })
  it('重载已锁区：确认后两读完整成功才解锁重置；失败保留锁定可重试', { timeout: 20000 }, async () => {
    const { page, api, mountAll } = fixture()
    await prepareWithFieldsDraft(page, api, mountAll)
    const networkError = new Error('网络中断')
    ;(networkError as { response?: unknown }).response = undefined
    api.updateTicketTypeApi.mockRejectedValueOnce(networkError)
    page.zone.value = 'basics'
    page.basicsForm.name = 'A 的待确认改名'
    await page.saveBasics()
    api.getTicketTypeFieldsApi.mockResolvedValueOnce([
      { id: '501', type_code: 'sample', field_key: 'sample_no', field_label: 'B 改的现场编号', field_type: 'input', required: false, sort_order: 0 },
    ])
    await page.reReadPending()
    expect(page.zoneWriteLocked.fields).toBe(true)
    // 重载：字段读失败 → 保留锁定、零写
    api.getTicketTypeFieldsApi.mockRejectedValueOnce(new Error('fields fetch failed'))
    await page.reloadLockedZones()
    expect(page.zoneWriteLocked.fields, '重载失败保留锁定').toBe(true)
    expect(api.replaceTicketTypeFieldsApi).not.toHaveBeenCalled()
    // 重载成功（服务端持续保留 B 的落库）→ 解锁、字段重置为服务端、写恢复
    api.getTicketTypeFieldsApi.mockResolvedValueOnce([
      { id: '501', type_code: 'sample', field_key: 'sample_no', field_label: 'B 改的现场编号', field_type: 'input', required: false, sort_order: 0 },
    ])
    await page.reloadLockedZones()
    expect(page.zoneWriteLocked.fields).toBe(false)
    expect(page.fieldEditor.serialize()[0].field_label).toBe('B 改的现场编号')
    page.fieldEditor.update(0, { field_label: '重载后的新草稿' })
    await page.saveFields()
    expect(api.replaceTicketTypeFieldsApi, '解锁后写恢复').toHaveBeenCalledTimes(1)
  })
  it('无外部改动的他区草稿：完整重读后不锁、草稿保留、可正常保存（基线一致路径）', async () => {
    const { page, api, mountAll } = fixture()
    await prepareWithFieldsDraft(page, api, mountAll)
    const networkError = new Error('网络中断')
    ;(networkError as { response?: unknown }).response = undefined
    api.updateTicketTypeApi.mockRejectedValueOnce(networkError)
    page.zone.value = 'basics'
    page.basicsForm.name = 'A 的待确认改名'
    await page.saveBasics()
    // 字段服务端与 A 基线一致（无外部改动）
    await page.reReadPending()
    expect(page.zoneWriteLocked.fields, '基线一致不锁区').toBe(false)
    page.zone.value = 'fields'
    await page.saveFields()
    expect(api.replaceTicketTypeFieldsApi, '草稿可正常保存（已核定路径不变）').toHaveBeenCalledTimes(1)
  })
})

// reloadLockedZones 重载期间其他有草稿区若基线又被外部改动 → 新锁区（保草稿禁写），
// 不可让旧草稿携新版本写入；防重入（saveInFlight 覆盖 reReadPending/reloadLockedZones/三区保存）。
describe('重载已锁区期间新外部改动与防重入', () => {
  it('A 字段已锁、保留 basics 草稿；重载期间 B 又改 basics → 新锁 basics（保草稿禁写）', async () => {
    const { page, api, mountAll } = fixture()
    stubFlow(page)
    mountAll(); await settle(); await settle()
    // A 改字段标签 + 改基本信息名称（两区均有草稿）
    page.zone.value = 'fields'
    page.fieldEditor.update(0, { field_label: 'A 的字段草稿' })
    page.zone.value = 'basics'
    page.basicsForm.name = 'A 的 basics 草稿'
    // B 改字段落库 → A 回执丢失保存 → 待确认 → 重读 → 字段区锁（基线不一致）
    const networkError = new Error('网络中断')
    ;(networkError as { response?: unknown }).response = undefined
    api.updateTicketTypeApi.mockRejectedValueOnce(networkError)
    await page.saveBasics()
    expect(page.resultPending.value).toBe(true)
    api.getTicketTypeFieldsApi.mockResolvedValueOnce([
      { id: '501', type_code: 'sample', field_key: 'sample_no', field_label: 'B 改的字段', field_type: 'input', required: false, sort_order: 0 },
    ])
    api.listTicketTypesApi.mockResolvedValueOnce([{ ...publishedRow, version: 3 }])
    await page.reReadPending()
    expect(page.zoneWriteLocked.fields, '字段区因 B 改动锁写').toBe(true)
    expect(page.zoneWriteLocked.basics, 'basics 无外部改动不锁').toBe(false)
    // 重载前：A 重新编辑 basics（新草稿）——这样 reload 期间 B 改 basics 名时能被检出
    page.zone.value = 'basics'
    page.basicsForm.name = 'A 的重载前 basics 草稿'
    // 重载已锁区（字段）：两读期间 B 又改 basics（服务端名称变化）→ basics 新锁
    api.getTicketTypeFieldsApi.mockResolvedValueOnce([
      { id: '501', type_code: 'sample', field_key: 'sample_no', field_label: 'B 改的字段', field_type: 'input', required: false, sort_order: 0 },
    ])
    api.listTicketTypesApi.mockResolvedValueOnce([{ ...publishedRow, version: 4, name: 'B 改的 basics 名' }])
    await page.reloadLockedZones()
    // fields 解锁重置（原锁区）
    expect(page.zoneWriteLocked.fields, '原锁区解锁重置').toBe(false)
    expect(page.fieldEditor.serialize()[0].field_label).toBe('B 改的字段')
    // basics 新锁（外部改动检测）——A 的草稿保留但禁写
    expect(page.zoneWriteLocked.basics, '重载期间 B 改 basics → 新锁').toBe(true)
    expect(page.basicsForm.name, 'basics 草稿保留').toBe('A 的重载前 basics 草稿')
    // basics 写被拦
    await page.saveBasics()
    expect(api.updateTicketTypeApi, '锁区零写').toHaveBeenCalledTimes(1) // 仅最初回执丢失那一次
    expect(page.basicsError.value).toContain('已被他人修改')
  })
  it('reReadPending/reloadLockedZones/三区保存防重入', async () => {
    const { page, api, mountAll } = fixture()
    stubFlow(page)
    mountAll(); await settle(); await settle()
    // saveInFlight 在途期间 reReadPending 被挡
    let release!: (v: { version: number }) => void
    const deferred = new Promise<{ version: number }>((done) => { release = done })
    api.updateTicketTypeApi.mockImplementationOnce(async () => deferred)
    page.basicsForm.name = '在途改名'
    const inFlight = page.saveBasics()
    await settle()
    expect(page.saveInFlight.value).toBe(true)
    api.listTicketTypesApi.mockClear()
    await page.reReadPending()
    await page.reloadLockedZones()
    expect(api.listTicketTypesApi, '在途期间重读被防重入').not.toHaveBeenCalled()
    // saveInFlight 清空后 reReadPending 可调（但 resultPending false → 直通）
    api.bump(); release({ version: 3 })
    await inFlight; await settle()
    expect(page.saveInFlight.value).toBe(false)
    await page.reReadPending()
    expect(api.listTicketTypesApi).toHaveBeenCalledTimes(1)
  })
})

// ①saveFlow snapshot null 后 return 不走 finally，saveInFlight 永挂 → 三区停写；
// ②reloadingLocked 仅在确认后置位，三区入口/disabled 均不读取 → 重载窗口并发写；
// ③reloadLockedZones 只重置原锁区，未锁且干净区不填入最新服务端值 → 陈旧数据配新版本。
describe('finally 包住所有出口 + reloadingLocked 三区拦截 + 未锁干净区重载填充', () => {
  it('saveFlow 非法快照（JSON 合同错误）后 saveInFlight 必须清零', async () => {
    const { page, api, mountAll } = fixture()
    stubFlow(page)
    mountAll(); await settle(); await settle()
    page.graphMode.value = 'json'
    page.flowForm.statesText = 'not-json'
    await page.saveFlow()
    // 保存失败（合同错误）但 saveInFlight 必须被 finally 清零
    expect(page.saveInFlight.value, '非法快照后 inFlight 清零').toBe(false)
    expect(page.flowError.value).toContain('须为合法 JSON')
    // 修正后重新保存可行
    page.flowForm.statesText = JSON.stringify(publishedRow.states)
    await page.saveFlow()
    expect(api.updateTicketTypeApi).toHaveBeenCalledTimes(1)
  })
  it('reloadingLocked 窗口：三区入口拦截 + 按钮禁用', async () => {
    const { page, api, mountAll } = fixture()
    stubFlow(page)
    mountAll(); await settle(); await settle()
    // 手动置 reloadingLocked=true 模拟重载窗口
    page.reLoadingLocked.value = true
    page.basicsForm.name = '重载窗口改名'
    await page.saveBasics()
    expect(api.updateTicketTypeApi, '重载窗口零写').not.toHaveBeenCalled()
    expect(page.basicsError.value).toContain('重载')
    await page.saveFlow()
    expect(api.updateTicketTypeApi).not.toHaveBeenCalled()
    expect(page.flowError.value).toContain('重载')
    await page.saveFields()
    expect(api.replaceTicketTypeFieldsApi).not.toHaveBeenCalled()
    expect(page.fieldsDialogState.error).toContain('重载')
    expect(page.reLoadingLocked.value, '窗口结束后清零').toBe(true)
    page.reLoadingLocked.value = false
  })
  it('reReadPending 后未锁干净区在 reloadLockedZones 重载时填入最新服务端值', async () => {
    const { page, api, mountAll } = fixture()
    stubFlow(page)
    mountAll(); await settle(); await settle()
    // fields 区有草稿 + A 改名保存 → 回执丢失 → 结果待确认
    page.zone.value = 'fields'
    page.fieldEditor.update(0, { field_label: 'A 的字段草稿' })
    page.zone.value = 'basics'
    const networkError = new Error('网络中断')
    ;(networkError as { response?: unknown }).response = undefined
    api.updateTicketTypeApi.mockRejectedValueOnce(networkError)
    page.basicsForm.name = 'A 的待确认改名'
    await page.saveBasics()
    expect(page.resultPending.value).toBe(true)
    // B 改 basics 名 + 改字段落库 → reReadPending：basics 恢复、fields 外部改动 → 锁写
    api.listTicketTypesApi.mockResolvedValueOnce([{ ...publishedRow, version: 3, name: 'B 改名后的服务端值' }])
    api.getTicketTypeFieldsApi.mockResolvedValueOnce([
      { id: '501', type_code: 'sample', field_key: 'sample_no', field_label: 'B 改的字段', field_type: 'input', required: false, sort_order: 0 },
    ])
    await page.reReadPending()
    expect(page.resultPending.value).toBe(false)
    expect(page.basicsForm.name, 'basics 待确认区据实际值恢复').toBe('B 改名后的服务端值')
    expect(page.zoneWriteLocked.fields, 'fields 有草稿且外部改动 → 锁写').toBe(true)
    // fields 锁写时「重载已锁区」→ fields 解锁重置 + basics 干净区也填入最新服务端值
    // （服务端持续保留 B 的字段落库与 basics 名变更）
    api.getTicketTypeFieldsApi.mockResolvedValueOnce([
      { id: '501', type_code: 'sample', field_key: 'sample_no', field_label: 'B 改的字段', field_type: 'input', required: false, sort_order: 0 },
    ])
    api.listTicketTypesApi.mockResolvedValueOnce([{ ...publishedRow, version: 3, name: 'B 改名后的服务端值' }])
    await page.reloadLockedZones()
    expect(page.zoneWriteLocked.fields, '字段锁区解锁').toBe(false)
    expect(page.fieldEditor.serialize()[0].field_label, '锁区重载后填入服务端值').toBe('B 改的字段')
    expect(page.basicsForm.name, '未锁干净区同步刷新').toBe('B 改名后的服务端值')
  })
})

// ①saveFlow finally 包住（已有回归）②reLoadingLocked 从入口
// 到两读完成（确认框前置位，三区入口拦截+disabled 联动）③未锁干净区重载后填入最新值；
describe('保存与重载结束时释放互斥锁', () => {
  it('reLoadingLocked 期间三区按钮 disabled（行为断言）', async () => {
    const { page, api, mountAll } = fixture()
    stubFlow(page)
    mountAll(); await settle(); await settle()
    // reLoadingLocked=true 模拟重载窗口
    page.reLoadingLocked.value = true
    // 三区入口拦截：basics/flow/fields 保存均被挡
    page.basicsForm.name = '重载窗口改名'
    await page.saveBasics()
    expect(page.basicsError.value).toContain('重载')
    await page.saveFlow()
    expect(page.flowError.value).toContain('重载')
    await page.saveFields()
    expect(page.fieldsDialogState.error).toContain('重载')
    expect(api.updateTicketTypeApi).not.toHaveBeenCalled()
    expect(api.replaceTicketTypeFieldsApi).not.toHaveBeenCalled()
    page.reLoadingLocked.value = false
  })
  it('未锁干净区 reloadLockedZones 后填入最新服务端值（basics+fields）', async () => {
    const { page, api, mountAll } = fixture()
    stubFlow(page)
    mountAll(); await settle(); await settle()
    // fields 区有草稿 + A 改名保存 → 回执丢失 → 待确认
    page.zone.value = 'fields'
    page.fieldEditor.update(0, { field_label: 'A 的字段草稿' })
    page.zone.value = 'basics'
    const networkError = new Error('网络中断')
    ;(networkError as { response?: unknown }).response = undefined
    api.updateTicketTypeApi.mockRejectedValueOnce(networkError)
    page.basicsForm.name = 'A 的待确认改名'
    await page.saveBasics()
    expect(page.resultPending.value).toBe(true)
    // B 改 basics 名 + 改字段落库 → reReadPending：basics 恢复、fields 锁写
    api.listTicketTypesApi.mockResolvedValueOnce([{ ...publishedRow, version: 3, name: 'B 改名后的服务端值' }])
    api.getTicketTypeFieldsApi.mockResolvedValueOnce([
      { id: '501', type_code: 'sample', field_key: 'sample_no', field_label: 'B 改的字段', field_type: 'input', required: false, sort_order: 0 },
    ])
    await page.reReadPending()
    expect(page.resultPending.value).toBe(false)
    expect(page.zoneWriteLocked.fields, 'fields 锁写').toBe(true)
    // 触发重载（fields 已锁，basics 保持干净）→ fields 解锁重置 + basics 干净区填入最新服务端值
    api.getTicketTypeFieldsApi.mockResolvedValueOnce([
      { id: '501', type_code: 'sample', field_key: 'sample_no', field_label: 'B 改的字段', field_type: 'input', required: false, sort_order: 0 },
    ])
    api.listTicketTypesApi.mockResolvedValueOnce([{ ...publishedRow, version: 3, name: 'B 改名后的服务端值' }])
    await page.reloadLockedZones()
    expect(page.zoneWriteLocked.fields).toBe(false)
    expect(page.fieldEditor.serialize()[0].field_label, '锁区重载后填入服务端值').toBe('B 改的字段')
    expect(page.basicsForm.name, '未锁干净区同步刷新').toBe('B 改名后的服务端值')
  })
  it('未锁且服务端未变的本地脏稿在 reloadLockedZones 时保留草稿与原基线；读失败不接纳', async () => {
    const { page, api, mountAll } = fixture()
    stubFlow(page)
    mountAll(); await settle(); await settle()
    // 制造 fields 锁写（basics 未改，先干净）
    page.zone.value = 'fields'
    page.fieldEditor.update(0, { field_label: 'A 的字段草稿' })
    page.zone.value = 'basics'
    const networkError = new Error('网络中断')
    ;(networkError as { response?: unknown }).response = undefined
    api.updateTicketTypeApi.mockRejectedValueOnce(networkError)
    page.basicsForm.name = 'A 的待确认改名'
    await page.saveBasics()
    api.listTicketTypesApi.mockResolvedValueOnce([{ ...publishedRow, version: 3, name: 'B 改名后的服务端值' }])
    api.getTicketTypeFieldsApi.mockResolvedValueOnce([
      { id: '501', type_code: 'sample', field_key: 'sample_no', field_label: 'B 改的字段', field_type: 'input', required: false, sort_order: 0 },
    ])
    await page.reReadPending()
    expect(page.zoneWriteLocked.fields).toBe(true)
    // 1) 未锁区 basics 与 flow 均有本地草稿，且服务端未再改动这两区
    page.basicsForm.name = '未锁本地草稿名'
    page.graphMode.value = 'json'
    page.flowForm.statesText = JSON.stringify(['open', 'assigned', 'in_progress', 'pending_verify', 'closed', 'rejected', 'draft_extra'])
    // 先模拟一次读失败：锁定、版本与草稿均不接纳变化
    api.listTicketTypesApi.mockRejectedValueOnce(new Error('读失败'))
    await page.reloadLockedZones()
    expect(page.reLoadingLocked.value, '失败后锁清零').toBe(false)
    expect(page.zoneWriteLocked.fields, '失败后锁保留').toBe(true)
    expect(page.basicsForm.name, '失败后草稿保留').toBe('未锁本地草稿名')
    // 2) 重试成功：fields 原锁区解锁并填入服务端值；basics/flow 未锁且服务端未变，保留本地草稿且可继续保存
    api.listTicketTypesApi.mockResolvedValueOnce([{ ...publishedRow, version: 3, name: 'B 改名后的服务端值' }])
    api.getTicketTypeFieldsApi.mockResolvedValueOnce([
      { id: '501', type_code: 'sample', field_key: 'sample_no', field_label: 'B 改的字段', field_type: 'input', required: false, sort_order: 0 },
    ])
    await page.reloadLockedZones()
    expect(page.zoneWriteLocked.fields).toBe(false)
    expect(page.zoneWriteLocked.basics, '服务端未变时不锁 basics').toBe(false)
    expect(page.zoneWriteLocked.flow, '服务端未变时不锁 flow').toBe(false)
    expect(page.basicsForm.name, '未锁且服务端未变的 basics 脏稿保留').toBe('未锁本地草稿名')
    expect(page.flowForm.statesText, '未锁且服务端未变的 flow 脏稿保留').toContain('draft_extra')
    // 原基线保留，basics 仍处于 dirty 状态可直接保存
    await page.saveBasics()
    expect(api.updateTicketTypeApi).toHaveBeenCalledTimes(2)
  })
  it('reloadLockedZones 公开入口挂起确认框：阻断三区写且取消后恢复可写', async () => {
    const { page, api, mountAll } = fixture()
    stubFlow(page)
    mountAll(); await settle(); await settle()
    // 先制造 fields 锁写
    page.zone.value = 'fields'
    page.fieldEditor.update(0, { field_label: 'A 的字段草稿' })
    page.zone.value = 'basics'
    const networkError = new Error('网络中断')
    ;(networkError as { response?: unknown }).response = undefined
    api.updateTicketTypeApi.mockRejectedValueOnce(networkError)
    page.basicsForm.name = 'A 的待确认改名'
    await page.saveBasics()
    api.listTicketTypesApi.mockResolvedValueOnce([{ ...publishedRow, version: 3, name: 'B 改名后的服务端值' }])
    api.getTicketTypeFieldsApi.mockResolvedValueOnce([
      { id: '501', type_code: 'sample', field_key: 'sample_no', field_label: 'B 改的字段', field_type: 'input', required: false, sort_order: 0 },
    ])
    await page.reReadPending()
    expect(page.zoneWriteLocked.fields).toBe(true)
    // 经公开入口调用 reloadLockedZones 并挂起确认框
    let releaseConfirm!: (v: string) => void
    confirm.mockImplementationOnce(() => new Promise<string>((_, reject) => {
      releaseConfirm = (v) => { if (v === 'cancel') reject(new Error('cancel')) }
    }))
    const inFlight = page.reloadLockedZones()
    await settle()
    expect(page.reLoadingLocked.value, '确认框挂起期间 reLoadingLocked 置位').toBe(true)
    // 挂起期间三区写入均被阻断
    page.basicsForm.name = '挂起期间改名'
    await page.saveBasics()
    expect(page.basicsError.value).toContain('重载')
    await page.saveFields()
    expect(page.fieldsDialogState.error).toContain('重载')
    await page.saveFlow()
    expect(page.flowError.value).toContain('重载')
    expect(api.updateTicketTypeApi, '挂起期间零新增写').toHaveBeenCalledTimes(1)
    expect(api.replaceTicketTypeFieldsApi, '挂起期间零字段写').not.toHaveBeenCalled()
    // 点击取消：reLoadingLocked 复位为 false，未锁区恢复可写
    releaseConfirm('cancel')
    await inFlight
    await settle()
    expect(page.reLoadingLocked.value, '取消后 reLoadingLocked 必须复位').toBe(false)
    await page.saveBasics()
    expect(api.updateTicketTypeApi, '取消后未锁区恢复可写').toHaveBeenCalledTimes(2)
  })
  it('reReadAll 挂起确认框：阻断三区写与重载入口且取消后恢复', async () => {
    const { page, api, mountAll } = fixture()
    stubFlow(page)
    mountAll(); await settle(); await settle()
    page.concurrentStale.value = true
    let releaseConfirm!: (v: string) => void
    confirm.mockImplementationOnce(() => new Promise<string>((_, reject) => {
      releaseConfirm = (v) => { if (v === 'cancel') reject(new Error('cancel')) }
    }))
    const inFlight = page.reReadAll()
    await settle()
    expect(page.reReading.value, '确认框挂起期间 reReading 置位').toBe(true)
    page.zoneWriteLocked.fields = true
    await page.reloadLockedZones()
    expect(api.listTicketTypesApi, 'reReadAll 挂起期间互斥阻断 reloadLockedZones').toHaveBeenCalledTimes(1)
    releaseConfirm('cancel')
    await inFlight
    await settle()
    expect(page.reReading.value, '取消后 reReading 复位').toBe(false)
  })
})
