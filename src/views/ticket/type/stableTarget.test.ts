import { transformSync } from 'esbuild'
import * as vue from 'vue'
import { compileScript, parse } from 'vue/compiler-sfc'
import { afterEach, describe, expect, it, vi } from 'vitest'
import * as contract from '@/components/FlowGraphDesigner/contract'
import * as graphTypes from '@/components/FlowGraphDesigner/types'
import * as lint from '@/components/FlowGraphDesigner/lint'
import * as designer from '@/components/FormDesigner/useDesigner'
import * as schema from '@/components/FormDesigner/schemaAdapter'
import * as fieldTypes from '@/components/FormDesigner/types'
import * as meta from './transitionMeta'
import * as publication from './definitionPublication'
import * as promotion from './configPromotion'
import * as publishFocus from './publishFocus'
import { configPromotionImportPermission, configPromotionManagePermission } from '@/api/ticket/configPromotion'
import { definitionPublicationPermission, readDraftRevision, readPublicationBaseline } from '@/api/ticket/definitionPublication'
import { settle } from '@/test/sfcHarness'
import source from './index.vue?raw'

vi.mock('@vea/request', () => ({ default: {} }))

const script = compileScript(parse(source).descriptor, { id: 'stable-target', genDefaultAs: 'page' })
const { code } = transformSync(script.content, { loader: 'ts', format: 'cjs' })
const type = { id: '101', code: 'sample', name: '类型', description: '', is_active: true, version: 1, states: ['open', 'assigned', 'closed'], transitions: { open: ['assigned', 'closed'], assigned: ['closed'], closed: ['open'] }, transition_meta: {} }
const template = { id: '201', code: 'sample_template', name: '模板', type_code: 'sample', version: 1, org_id: '301', default_priority: 3, created_at: '' }
const scopes: vue.EffectScope[] = []
afterEach(() => scopes.splice(0).forEach(scope => scope.stop()))
function fixture() {
  const api = {
    listTicketTypesApi: vi.fn(async () => [type]), listTicketTemplatesApi: vi.fn(async () => [template]),
    getTicketTypeFieldsApi: vi.fn(async () => []), listTicketsApi: vi.fn(async () => ({ total: 0 })),
    createTicketTypeApi: vi.fn(), updateTicketTypeApi: vi.fn(), deleteTicketTypeApi: vi.fn(),
    replaceTicketTypeFieldsApi: vi.fn(), createTicketTemplateApi: vi.fn(), updateTicketTemplateApi: vi.fn(), deleteTicketTemplateApi: vi.fn(),
  }
  const confirm = vi.fn(async () => 'confirm')
  const message = { success: vi.fn(), error: vi.fn(), warning: vi.fn() }
  const invalidateQueries = vi.fn()
  const fetchQuery = vi.fn(async ({ queryFn }: { queryFn: () => Promise<unknown> }) => queryFn())
  const queryCalls: Array<{ queryKey: unknown[]; queryFn: () => Promise<unknown> }> = []
  const publicationApi = {
    definitionPublicationPermission, readDraftRevision, readPublicationBaseline,
    listPublicationDraftsApi: vi.fn(), planDefinitionPublicationApi: vi.fn(), publishDefinitionApi: vi.fn(),
  }
  const libs: Record<string, unknown> = {
    vue: { ...vue, onDeactivated: () => {}, onBeforeUnmount: () => {} }, '@vea/hooks': { useTableFit: () => {} },
    'vue-router': {
      useRouter: () => ({ currentRoute: vue.ref({ fullPath: '/tickets/types' }), push: vi.fn(), back: vi.fn(), options: { history: { state: {} } } }),
      onBeforeRouteLeave: () => {},
    },
    '@/utils/int64': { compareInt64Desc: () => 0 },
    'element-plus': { ElMessage: message, ElMessageBox: { confirm } },
    '@tanstack/vue-query': {
      useQueryClient: () => ({ invalidateQueries, fetchQuery }),
      useQuery: (opts: { queryKey: unknown[]; queryFn: () => Promise<unknown> }) => {
        queryCalls.push(opts)
        return { data: vue.ref([]) }
      },
    },
    '@/common/auth': { usePermission: () => ({ hasPerm: () => true }) },
    '@/common/auth/tokenStorage': { getSessionGeneration: () => 1 },
    '@/api/ticket/definitionPublication': publicationApi, './definitionPublication': publication,
    '@/api/ticket/configPromotion': {
      configPromotionImportPermission, configPromotionManagePermission,
      exportTicketPromotionApi: vi.fn(), planTicketPromotionApi: vi.fn(), applyTicketPromotionApi: vi.fn(), reviewTicketPromotionApi: vi.fn(),
    },
    './configPromotion': promotion, './ConfigPromotionDialog.vue': {},
    './publishFocus': publishFocus,
    '@/api/ticket/operationKey': { newTicketOperationKey: () => 'operation-1' },
    '@/api/ticket': api, '@/api/system/org': { getOrgTreeApi: vi.fn(async () => []) },
    '@/components/FormDesigner/index.vue': {}, '@/components/FlowGraphDesigner/index.vue': {},
    '@/components/FormDesigner/useDesigner': designer, '@/components/FormDesigner/schemaAdapter': schema,
    '@/components/FormDesigner/types': fieldTypes, '@/components/FlowGraphDesigner/contract': contract,
    '@/components/FlowGraphDesigner/lint': lint, '@/components/FlowGraphDesigner/types': graphTypes, './transitionMeta': meta,
  }
  const scope = vue.effectScope(); scopes.push(scope)
  // Actual setup refs and handlers are returned by the SFC compiler.
  const page = scope.run(() => new Function('require', `${code}\nreturn page.setup({}, { expose() {} })`)((name: string) => libs[name]))
  page.typeFormRef.value = { validate: async () => true }
  page.tplFormRef.value = { validate: async () => true }
  return { page, api, confirm, message, invalidateQueries, fetchQuery, queryCalls, publicationApi }
}
const conflict = { response: { status: 409, data: { code: 10006, message: '配置已变化' } } }
describe('配置稳定目标的产品请求路径', () => {
  it('状态图、字段和模板保存均携所读对象 ID', async () => {
    const { page, api, message, publicationApi } = fixture()
    page.openTypeEdit(type); page.graphMode.value = 'json'
    await page.submitType()
    expect(api.updateTicketTypeApi).toHaveBeenCalledWith(expect.objectContaining({ id: type.id, code: type.code, version: 1 }))
    expect(message.success).toHaveBeenLastCalledWith('类型草稿已保存')
    await page.openFields(type); await page.saveFields()
    expect(api.replaceTicketTypeFieldsApi).toHaveBeenCalledWith(expect.objectContaining({ id: type.id, code: type.code, version: 1 }))
    expect(message.success).toHaveBeenLastCalledWith('字段草稿已保存')
    expect(publicationApi.planDefinitionPublicationApi).not.toHaveBeenCalled()
    expect(publicationApi.publishDefinitionApi).not.toHaveBeenCalled()
    page.openTplEdit(template); await page.submitTpl()
    expect(api.updateTicketTemplateApi).toHaveBeenCalledWith(expect.objectContaining({ id: template.id, code: template.code, version: 1 }))
  })
  it('删除在确认前捕获 ID 和版本，不从后来变化的行取目标', async () => {
    const { page, api, confirm } = fixture()
    let resolve!: (value: string) => void
    confirm.mockReturnValueOnce(new Promise<string>(done => { resolve = done }))
    const row = { ...type }; const deleting = page.onDeleteType(row)
    Object.assign(row, { id: '102', version: 2 }); resolve('confirm'); await deleting
    expect(api.deleteTicketTypeApi).toHaveBeenCalledWith({ id: type.id, code: type.code, version: 1 })
    await page.onDeleteTpl(template)
    expect(api.deleteTicketTemplateApi).toHaveBeenCalledWith({ id: template.id, code: template.code, version: 1 })
  })
  it('类型保存 409 保留草稿，指引先复制再关闭并重开编辑', async () => {
    const { page, api } = fixture()
    page.openTypeEdit(type); page.graphMode.value = 'json'; page.typeForm.name = '类型草稿'
    const draft = { ...page.typeForm }
    api.updateTicketTypeApi.mockRejectedValueOnce(conflict); await page.submitType()
    expect(page.typeDialog.visible).toBe(true)
    expect(page.typeForm).toEqual(draft)
    expect(page.typeDialog.error).toContain('草稿已保留')
    expect(page.typeDialog.error).toContain('先复制草稿')
    expect(page.typeDialog.error).toContain('关闭弹窗后从列表重新打开「编辑」')
    expect(api.updateTicketTypeApi).toHaveBeenCalledTimes(1)
  })
  it('字段保存 409 保留字段草稿，指引先复制再重开字段配置', async () => {
    const { page, api } = fixture()
    await page.openFields(type)
    page.fieldEditor.add('input')
    page.fieldEditor.update(0, { field_key: 'sample_field', field_label: '合成字段草稿' })
    const draft = page.fieldEditor.serialize()
    api.replaceTicketTypeFieldsApi.mockRejectedValueOnce(conflict); await page.saveFields()
    expect(page.fieldsDialog.visible).toBe(true)
    expect(page.fieldEditor.serialize()).toEqual(draft)
    expect(page.fieldsDialog.error).toContain('草稿已保留')
    expect(page.fieldsDialog.error).toContain('先复制草稿')
    expect(page.fieldsDialog.error).toContain('关闭弹窗后从列表重新打开「字段配置」')
    expect(api.replaceTicketTypeFieldsApi).toHaveBeenCalledTimes(1)
  })
  it('模板保存 409 保留完整草稿，指引先复制再重开编辑', async () => {
    const { page, api } = fixture()
    page.openTplEdit(template)
    page.tplForm.name = '模板草稿'
    page.tplForm.default_fields_text = '{"sample_field":"合成默认值"}'
    const draft = { ...page.tplForm }
    api.updateTicketTemplateApi.mockRejectedValueOnce(conflict); await page.submitTpl()
    expect(page.tplDialog.visible).toBe(true)
    expect(page.tplForm).toEqual(draft)
    expect(page.tplDialog.error).toContain('草稿已保留')
    expect(page.tplDialog.error).toContain('先复制草稿')
    expect(page.tplDialog.error).toContain('关闭弹窗后从列表重新打开「编辑」')
    expect(api.updateTicketTemplateApi).toHaveBeenCalledTimes(1)
  })
  it.each(['type', 'template'])('新建 %s 的 409 保留真实原因和草稿，不指向编辑入口', async (kind) => {
    const { page, api } = fixture()
    const isType = kind === 'type'
    if (isType) page.openTypeCreate()
    else page.openTplCreate()
    const form = isType ? page.typeForm : page.tplForm
    const dialog = isType ? page.typeDialog : page.tplDialog
    const create = isType ? api.createTicketTypeApi : api.createTicketTemplateApi
    Object.assign(form, { code: 'duplicate', name: '合成新建草稿' })
    const draft = { ...form }
    create.mockRejectedValueOnce({ response: { status: 409, data: { code: 10005, message: '编码已存在' } } })
    if (isType) await page.submitType()
    else await page.submitTpl()
    expect(dialog.visible).toBe(true)
    expect(form).toEqual(draft)
    expect(dialog.error).toContain('编码已存在')
    expect(dialog.error).toContain('草稿已保留')
    expect(dialog.error).toContain('核对后重试')
    expect(dialog.error).not.toContain('重新打开')
    expect(create).toHaveBeenCalledTimes(1)
  })
  it.each([
    { code: 10005, backend: '该类型已有工单，不能删除', expected: '该类型已有工单，不能删除' },
    { code: 10005, backend: undefined, expected: '该类型已被引用，不能删除' },
    { code: 10005, backend: '', expected: '该类型已被引用，不能删除' },
    { code: 10006, backend: '配置已变化', expected: '列表将自动刷新' },
    { code: 10999, backend: '合成冲突原因', expected: '合成冲突原因' },
  ])('类型删除区分 409 业务码 $code：$backend', async ({ code, backend, expected }) => {
    const { page, api, message, invalidateQueries } = fixture()
    api.deleteTicketTypeApi.mockRejectedValueOnce({ response: { status: 409, data: { code, message: backend } } })
    await page.onDeleteType(type)
    expect(message.error).toHaveBeenCalledExactlyOnceWith(expect.stringContaining(expected))
    if (code !== 10006) expect(message.error.mock.calls[0][0]).not.toContain('配置已变化')
    expect(api.deleteTicketTypeApi).toHaveBeenCalledExactlyOnceWith({ id: type.id, code: type.code, version: 1 })
    expect(invalidateQueries).toHaveBeenCalledWith({ queryKey: ['ticket', 'types'] })
    expect(message.success).not.toHaveBeenCalled()
  })
  it('模板删除 409 告知列表自动刷新后重新核对', async () => {
    const { page, api, message, invalidateQueries } = fixture()
    api.deleteTicketTemplateApi.mockRejectedValueOnce(conflict)
    await page.onDeleteTpl(template)
    expect(message.error).toHaveBeenCalledExactlyOnceWith(expect.stringContaining('列表将自动刷新'))
    expect(api.deleteTicketTemplateApi).toHaveBeenCalledTimes(1)
    expect(invalidateQueries).toHaveBeenCalledWith({ queryKey: ['ticket', 'templates'] })
  })
})

 it('模板校验期间切换目标，旧保存不得提交另一对象', async () => {
  const { page, api } = fixture(); page.openTplEdit(template)
  let resolve!: (value: boolean) => void
  page.tplFormRef.value = { validate: () => new Promise<boolean>(done => { resolve = done }) }
  const saving = page.submitTpl(); page.openTplEdit({ ...template, id: '202', code: 'other' })
  resolve(true); await saving
  expect(api.updateTicketTemplateApi).not.toHaveBeenCalled()
  expect(page.tplDialog.visible).toBe(true); expect(page.tplForm.id).toBe('202')
 })

// - ①名称/字段标签等草稿改动后，Esc/关闭按钮/遮罩等隐式关闭须先给「继续编辑/舍弃修改」
//   的选择；显式取消、无改动退出、保存后退出的原语义不变。
// - ③JSON 源码模式校验失败（含缺内置保留态）时，键盘用户能被定位到出错输入并经
//   aria 关联获知错误；校验与发布合同本身不变。
const fieldsDef = { id: '501', type_code: 'sample', field_key: 'sample_env', field_label: '合成环境', field_type: 'input' as const, required: false, sort_order: 0 }

function stubJsonInputs(page: any) {
  page.statesInputRef.value = { focus: vi.fn() }
  page.transitionsInputRef.value = { focus: vi.fn() }
  return { states: page.statesInputRef.value as { focus: ReturnType<typeof vi.fn> }, transitions: page.transitionsInputRef.value as { focus: ReturnType<typeof vi.fn> } }
}

describe('类型/字段草稿隐式关闭守卫与 JSON 校验错误定位', () => {
  it('类型名称改动后隐式关闭先给留/弃：舍弃→放行关闭，继续→留在弹框', async () => {
    const { page, confirm } = fixture()
    page.openTypeEdit(type)
    page.typeForm.name = '改名草稿'
    const done = vi.fn()
    await page.guardTypeClose(done)
    expect(confirm).toHaveBeenCalledExactlyOnceWith(
      expect.stringContaining('尚未保存'), '未保存的类型草稿',
      expect.objectContaining({ confirmButtonText: '舍弃修改', cancelButtonText: '继续编辑', autofocus: false }),
    )
    expect(done).toHaveBeenCalledTimes(1)
    expect(page.typeDialog.visible).toBe(true)
    const doneStay = vi.fn()
    confirm.mockRejectedValueOnce('cancel')
    await page.guardTypeClose(doneStay)
    expect(doneStay).not.toHaveBeenCalled()
    expect(confirm).toHaveBeenCalledTimes(2)
  })
  it('类型无改动隐式关闭直接放行，不弹确认（新建与编辑同语义）', async () => {
    const { page, confirm } = fixture()
    page.openTypeEdit(type)
    const doneEdit = vi.fn()
    await page.guardTypeClose(doneEdit)
    expect(doneEdit).toHaveBeenCalledTimes(1)
    page.openTypeCreate()
    const doneCreate = vi.fn()
    await page.guardTypeClose(doneCreate)
    expect(doneCreate).toHaveBeenCalledTimes(1)
    expect(confirm).not.toHaveBeenCalled()
  })
  it('states/transitions 文本与超时行改动同属草稿改动，隐式关闭先留/弃', async () => {
    const { page, confirm } = fixture()
    page.openTypeEdit(type)
    page.typeForm.statesText = '["open","assigned","closed","键盘加的状态"]'
    const doneText = vi.fn()
    await page.guardTypeClose(doneText)
    expect(confirm).toHaveBeenCalledTimes(1)
    expect(doneText).toHaveBeenCalledTimes(1)
    page.openTypeEdit(type)
    confirm.mockClear()
    page.addMetaRow()
    const doneMeta = vi.fn()
    await page.guardTypeClose(doneMeta)
    expect(confirm).toHaveBeenCalledTimes(1)
    expect(doneMeta).toHaveBeenCalledTimes(1)
  })
  it('字段标签改动后隐式关闭先给留/弃；无改动直放行', async () => {
    const { page, api, confirm } = fixture()
    api.getTicketTypeFieldsApi.mockResolvedValueOnce([fieldsDef as never])
    await page.openFields(type)
    const doneClean = vi.fn()
    await page.guardFieldsClose(doneClean)
    expect(doneClean).toHaveBeenCalledTimes(1)
    expect(confirm).not.toHaveBeenCalled()
    page.fieldEditor.update(0, { field_label: '标签改动草稿' })
    const doneDirty = vi.fn()
    await page.guardFieldsClose(doneDirty)
    expect(confirm).toHaveBeenCalledExactlyOnceWith(
      expect.stringContaining('尚未保存'), '未保存的字段草稿',
      expect.objectContaining({ confirmButtonText: '舍弃修改', cancelButtonText: '继续编辑' }),
    )
    expect(doneDirty).toHaveBeenCalledTimes(1)
    const doneStay = vi.fn()
    confirm.mockRejectedValueOnce('cancel')
    await page.guardFieldsClose(doneStay)
    expect(doneStay).not.toHaveBeenCalled()
  })
  it('类型保存成功后直接关闭，不触发隐式关闭确认（原语义）', async () => {
    const { page, confirm } = fixture()
    page.openTypeEdit(type)
    page.graphMode.value = 'json'
    await page.submitType()
    expect(page.typeDialog.visible).toBe(false)
    expect(confirm).not.toHaveBeenCalled()
  })
  it('JSON 缺保留态：错误上屏并定位 states 输入，焦点离开保存按钮且草稿保留', async () => {
    const { page } = fixture()
    page.openTypeEdit(type)
    page.graphMode.value = 'json'
    const inputs = stubJsonInputs(page)
    // 自洽图整体去掉 open（states/transitions 同步删，只欠内置保留态约束）
    page.typeForm.statesText = JSON.stringify(['assigned', 'closed'])
    page.typeForm.transitionsText = JSON.stringify({ assigned: ['closed'], closed: ['assigned'] })
    await page.submitType()
    await settle()
    expect(page.typeDialog.error).toContain('必须保留内置状态 "open"')
    expect(page.typeDialog.errorFields).toEqual(['states'])
    expect(inputs.states.focus).toHaveBeenCalledTimes(1)
    expect(inputs.transitions.focus).not.toHaveBeenCalled()
    expect(page.typeDialog.visible).toBe(true)
  })
  it('只删 states 里的 open：transitions 端点悬空同报，焦点落第一个出错输入 transitions', async () => {
    const { page } = fixture()
    page.openTypeEdit(type)
    page.graphMode.value = 'json'
    const inputs = stubJsonInputs(page)
    // 现实单边编辑：只改 statesText，transitions 仍引用 open → mapper 镜像报 transitions.from 悬空
    page.typeForm.statesText = JSON.stringify(['assigned', 'closed'])
    await page.submitType()
    await settle()
    expect(page.typeDialog.error).toContain('transitions.from "open" 不在 states 中')
    expect(page.typeDialog.error).toContain('必须保留内置状态 "open"')
    expect(page.typeDialog.errorFields).toEqual(['transitions', 'states'])
    expect(inputs.transitions.focus).toHaveBeenCalledTimes(1)
    expect(inputs.states.focus).not.toHaveBeenCalled()
  })
  it('transitions JSON 非法：定位 transitions 输入而非 states', async () => {
    const { page } = fixture()
    page.openTypeEdit(type)
    page.graphMode.value = 'json'
    const inputs = stubJsonInputs(page)
    page.typeForm.transitionsText = 'not-json'
    await page.submitType()
    await settle()
    expect(page.typeDialog.error).toContain('须为合法 JSON')
    expect(page.typeDialog.errorFields).toEqual(['transitions'])
    expect(inputs.transitions.focus).toHaveBeenCalledTimes(1)
    expect(inputs.states.focus).not.toHaveBeenCalled()
  })
})

// ①画布新增业务状态未回写 JSON 时隐式关闭丢状态——脏检查须
// 覆盖画布结构（基线=打开时加载结果），无效画布同样是改动且不被校验抹掉，视图平移/初始化
// 不算改动；②模板改名隐式关闭先留/弃，显式取消与保存成功仍直关。
type FlowSerializeResult =
  | { ok: true; states: string[]; transitions: Record<string, string[]> }
  | { ok: false; errors: { code: string; message: string }[] }
const baseGraph: FlowSerializeResult = {
  ok: true,
  states: ['open', 'assigned', 'closed'],
  transitions: { open: ['assigned', 'closed'], assigned: ['closed'], closed: ['open'] },
}
const grownGraph: FlowSerializeResult = {
  ok: true,
  states: ['open', 'assigned', 'closed', 'state_1'],
  transitions: { open: ['assigned', 'closed'], assigned: ['closed'], closed: ['open'], state_1: [] },
}
const invalidGraph: FlowSerializeResult = { ok: false, errors: [{ code: 'x', message: '空状态名' }] }

function stubFlow(page: any) {
  const flow = { load: vi.fn(async () => {}), serialize: vi.fn((): FlowSerializeResult => baseGraph) }
  page.flowRef.value = flow
  return flow
}

describe('画布草稿脏检查与模板隐式关闭守卫', () => {
  it('画布新增业务状态未回写文本时隐式关闭先留/弃；无效画布同属改动', async () => {
    const { page, confirm } = fixture()
    const flow = stubFlow(page)
    page.openTypeEdit(type)
    await settle()
    expect(flow.load, '打开时应已把基线载入画布').toHaveBeenCalledTimes(1)
    flow.serialize.mockReturnValueOnce(grownGraph)
    const done = vi.fn()
    await page.guardTypeClose(done)
    expect(confirm).toHaveBeenCalledTimes(1)
    expect(done).toHaveBeenCalledTimes(1)
    flow.serialize.mockReturnValueOnce(grownGraph)
    const doneStay = vi.fn()
    confirm.mockRejectedValueOnce('cancel')
    await page.guardTypeClose(doneStay)
    expect(doneStay).not.toHaveBeenCalled()
    flow.serialize.mockReturnValueOnce(invalidGraph)
    const doneInvalid = vi.fn()
    await page.guardTypeClose(doneInvalid)
    expect(confirm, '无效画布（编辑中断的非法图）同样先留/弃').toHaveBeenCalledTimes(3)
    expect(doneInvalid).toHaveBeenCalledTimes(1)
  })
  it('画布无结构变化（初始化/平移）与 JSON 模式挂起画布都不误报', async () => {
    const { page, confirm } = fixture()
    stubFlow(page)
    page.openTypeEdit(type)
    await settle()
    const done = vi.fn()
    await page.guardTypeClose(done)
    expect(done).toHaveBeenCalledTimes(1)
    expect(confirm).not.toHaveBeenCalled()
    page.graphMode.value = 'json'
    const doneJson = vi.fn()
    await page.guardTypeClose(doneJson)
    expect(doneJson).toHaveBeenCalledTimes(1)
    expect(confirm).not.toHaveBeenCalled()
  })
  it('画布改动后切回 JSON 再切回画布，脏检查不被重置', async () => {
    const { page, confirm } = fixture()
    const flow = stubFlow(page)
    page.openTypeEdit(type)
    await settle()
    page.graphMode.value = 'json'
    await page.onGraphModeChange('json')
    await settle()
    flow.serialize.mockReturnValueOnce(grownGraph)
    // 真实单选行为：v-model 先切值，@change 后到——模拟两步
    page.graphMode.value = 'canvas'
    await page.onGraphModeChange('canvas')
    await settle()
    const done = vi.fn()
    await page.guardTypeClose(done)
    expect(confirm, '模式往返后仍能发现画布改动').toHaveBeenCalledTimes(1)
    expect(done).toHaveBeenCalledTimes(1)
  })
  it('模板改名后隐式关闭先留/弃；无改动与保存成功直关（原语义）', async () => {
    const { page, confirm } = fixture()
    page.openTplEdit(template)
    const doneClean = vi.fn()
    await page.guardTplClose(doneClean)
    expect(doneClean).toHaveBeenCalledTimes(1)
    expect(confirm).not.toHaveBeenCalled()
    page.tplForm.name = '模板改名草稿'
    const done = vi.fn()
    await page.guardTplClose(done)
    expect(confirm).toHaveBeenCalledExactlyOnceWith(
      expect.stringContaining('尚未保存'), '未保存的模板草稿',
      expect.objectContaining({ confirmButtonText: '舍弃修改', cancelButtonText: '继续编辑', autofocus: false }),
    )
    expect(done).toHaveBeenCalledTimes(1)
    const doneStay = vi.fn()
    confirm.mockRejectedValueOnce('cancel')
    await page.guardTplClose(doneStay)
    expect(doneStay).not.toHaveBeenCalled()
    page.openTplEdit(template)
    page.tplForm.name = '模板改名草稿'
    await page.submitTpl()
    expect(page.tplDialog.visible).toBe(false)
  })
})

describe('选项 A：管理页独立查询键与 Step 4 定位停用类型', () => {
  it('管理页使用 [ticket, types, admin] 传 includeInactive: true；Step 4 定位刚导入停用态类型打开编辑框且不自动上线', async () => {
    const { page, api, fetchQuery, queryCalls } = fixture()
    const typesOpt = queryCalls.find(c => Array.isArray(c.queryKey) && c.queryKey[0] === 'ticket' && c.queryKey[1] === 'types')
    expect(typesOpt?.queryKey).toEqual(['ticket', 'types', 'admin'])
    await typesOpt?.queryFn()
    expect(api.listTicketTypesApi).toHaveBeenCalledWith({ includeInactive: true })

    const importedInactive = {
      ...type,
      id: '999',
      code: 'imported_off',
      name: '新导入停用类型',
      is_active: false,
      version: 1,
    }
    api.listTicketTypesApi.mockResolvedValueOnce([importedInactive])
    page.promotion.open('review')
    expect(page.promotion.state.visible).toBe(true)

    await page.locateTypeFromPromotion('imported_off')
    expect(fetchQuery).toHaveBeenCalledWith(expect.objectContaining({ queryKey: ['ticket', 'types', 'admin'] }))
    expect(api.listTicketTypesApi).toHaveBeenLastCalledWith({ includeInactive: true })
    expect(page.promotion.state.visible).toBe(false)
    expect(page.typeDialog.visible).toBe(true)
    expect(page.typeDialog.isCreate).toBe(false)
    expect(page.typeForm.code).toBe('imported_off')
    expect(page.typeForm.is_active, '绝不自动替用户勾选启用上线').toBe(false)
  })
})
