<script lang="ts">
/**
 * 工作区来源记忆（模块级，跨实例存活）：列表可能因 keep-alive 缓存语义被重挂载，
 * 实例级变量会在返回时丢失——进入工作区时记下 code/路径/滚动，激活恢复滚动并回焦
 * 原行「配置工作区」按钮（退出回原行，口径对齐工单列表/详情返回切片）
 */
let workspaceOrigin: { code: string; path: string; scrollTop: number } | undefined
</script>

<script setup lang="ts">
/**
 * 类型配置三件套（P4-W4 S12——类型/字段/模板管理，FE2「管理全流程无 SQL」收口件）
 *
 * - 菜单内页（ticket_type_manage，route:/tickets/types）——admin 专属（B 案：页面=4 共享
 *   GET、7 写端点挂 ticket_type_write_btn 同码 ticket:type:manage，000031 词表重排）
 * - 字段编辑=**全量替换语义**（POST /ticket-types/fields/replace）——保存前危险确认弹窗
 *   （S12/S23 硬要求）；两种编辑模式共享草稿并保留选项值与未编辑配置
 * - states/transitions=**画布模式（S2 B2-2，默认）+ JSON 源码模式（专家兜底）共存**——同一
 *   typeForm.statesText/transitionsText 为单一数据源，切模式时双向同步；保存前镜像后端
 *   validateTypeGraph 预检（A.3 双保险）+ **改图在途单告警（B2-3）**：被删/失去全部出边的
 *   状态上若有工单则提示现有实例与草稿的规则差异；
 *   编辑框说明与S3a保持一致：实际流转受权限/条件/校验器约束；审批节点仍属S3b
 * - 乐观锁：类型/模板 version 回传 CAS（可省略——管理页应带上），409 → 保留草稿并提示重新读取
 * - 定向修订：①类型/字段草稿改动后 Esc/关闭按钮等隐式关闭先给「继续编辑/
 *   舍弃修改」选择（显式取消、无改动退出、保存后退出语义不变）；③JSON 源码校验失败
 *   （含缺内置保留态）时焦点定位到出错输入并经 aria 关联错误框，校验与发布合同不变
 * - 画布结构改动（未回写 JSON 的加状态/连线/改名）同入脏检查，
 *   无效画布也视为改动且不被校验抹掉，视图平移/坐标不算；模板弹框同口径守卫；
 *   图检查定位节点平移进「画布∩视口」可见切片（原生 200% 可识别，locateView.ts）
 */
import { computed, nextTick, onActivated, onBeforeUnmount, onDeactivated, reactive, ref, shallowRef, watch } from 'vue'
import { useRouter } from 'vue-router'
import { useTableFit } from '@vea/hooks'
import { compareInt64Desc } from '@/utils/int64'
import { usePermission } from '@/common/auth'
import { getSessionGeneration } from '@/common/auth/tokenStorage'
import {
  ElAlert, ElButton, ElCard, ElCheckbox, ElDialog, ElForm, ElFormItem, ElInput, ElInputNumber,
  ElMessage, ElPagination, ElMessageBox, ElOption, ElRadioButton, ElRadioGroup, ElSelect, ElSwitch, ElTable, ElTableColumn, ElTabPane, ElTabs, ElTag,
  ElEmpty,
} from 'element-plus'
import type { FormInstance } from 'element-plus'
import { useQuery, useQueryClient } from '@tanstack/vue-query'
import {
  createTicketTemplateApi, createTicketTypeApi, deleteTicketTemplateApi, deleteTicketTypeApi,
  getTicketTypeFieldsApi, listTicketsApi, listTicketTemplatesApi, listTicketTypesApi,
  replaceTicketTypeFieldsApi, STATUS_LABEL, updateTicketTemplateApi, updateTicketTypeApi,
  type TicketTypeFullRow,
  type TicketTemplateRow,
} from '@/api/ticket'
import {
  definitionPublicationPermission, listPublicationDraftsApi, planDefinitionPublicationApi,
  publishDefinitionApi, readDraftRevision, readPublicationBaseline,
  type PublicationDraftMetadata,
} from '@/api/ticket/definitionPublication'
import { newTicketOperationKey } from '@/api/ticket/operationKey'
import { getOrgTreeApi, type OrgTreeNode } from '@/api/system/org'
import FormDesigner from '@/components/FormDesigner/index.vue'
import { isOptionType } from '@/components/FormDesigner/schemaAdapter'
import { FIELD_CATALOG, type DesignerField } from '@/components/FormDesigner/types'
import { createDesignerState } from '@/components/FormDesigner/useDesigner'
import FlowGraphDesigner from '@/components/FlowGraphDesigner/index.vue'
import { validateTicketTypeContract } from '@/components/FlowGraphDesigner/contract'
import { stuckStates } from '@/components/FlowGraphDesigner/lint'
import { DEFAULT_STATES, DEFAULT_TRANSITIONS, type Adjacency } from '@/components/FlowGraphDesigner/types'
import { buildTransitionMeta, splitTransitionMeta, type MetaDraft } from './transitionMeta'
import {
  applyTicketPromotionApi, configPromotionImportPermission, configPromotionManagePermission,
  exportTicketPromotionApi, planTicketPromotionApi, reviewTicketPromotionApi,
} from '@/api/ticket/configPromotion'
import { createDefinitionPublication } from './definitionPublication'
import { createConfigPromotion } from './configPromotion'
import ConfigPromotionDialog from './ConfigPromotionDialog.vue'
import { attachTabBoundary, claimDialogFocus, currentFocusOwner, holdFocusBelongs, holdFocusWhileBusy, trapContainerOf } from './publishFocus'

// keep-alive 契约：name=动态路由名（菜单 code ticket_type_manage）
defineOptions({ name: 'ticket_type_manage' })

const queryClient = useQueryClient()
const typeRouter = useRouter()

function typeTableScrollContainer() {
  return (ttTable.value?.$el as HTMLElement | undefined)
    ?.querySelector<HTMLElement>('.el-table__body-wrapper .el-scrollbar__wrap')
}

function rememberWorkspaceOrigin(event: MouseEvent, code: string) {
  if (event.ctrlKey || event.metaKey || event.altKey || event.shiftKey || event.button !== 0) return
  workspaceOrigin = { code, path: typeRouter.currentRoute.value.fullPath, scrollTop: typeTableScrollContainer()?.scrollTop ?? 0 }
}

function openWorkspace(event: MouseEvent, row: TicketTypeFullRow) {
  rememberWorkspaceOrigin(event, row.code)
  void typeRouter.push(`/tickets/types/${encodeURIComponent(row.code)}/edit`)
}

async function restoreWorkspaceOrigin() {
  if (!workspaceOrigin || typeRouter.currentRoute.value.fullPath !== workspaceOrigin.path) return
  const origin = workspaceOrigin
  workspaceOrigin = undefined
  // 重挂载场景下表格数据未到、行按钮未渲染——轮询等待入口出现（缓存激活时首轮即中）
  for (let i = 0; i < 20; i++) {
    await nextTick()
    await new Promise((r) => setTimeout(r, 150))
    const scrollContainer = typeTableScrollContainer()
    if (scrollContainer && origin.scrollTop) scrollContainer.scrollTop = origin.scrollTop
    const entry = (ttTable.value?.$el as HTMLElement | undefined)
      ?.querySelector<HTMLButtonElement>(`[data-workspace-entry="${CSS.escape(origin.code)}"]`)
    if (entry) {
      entry.focus({ preventScroll: true })
      return
    }
  }
}

onActivated(() => { void restoreWorkspaceOrigin() })
const { hasPerm } = usePermission()
type TicketTypeManagementRow = TicketTypeFullRow & PublicationDraftMetadata

// ─── 类型 Tab ───
const typesQuery = useQuery({
  queryKey: ['ticket', 'types', 'admin'],
  queryFn: () => listTicketTypesApi({ includeInactive: true }),
})
// 类型 Tab 客户端筛选（筛选规范：数据一次拉全量→前端过滤；关键字匹配名称/编码）
const typeFilter = ref('')
const typeStatusFilter = ref<'' | 'on' | 'off'>('')
const filteredTicketTypes = computed(() =>
  (((typesQuery.data.value ?? []) as TicketTypeManagementRow[]).filter((t) => {
    const kw = typeFilter.value.trim().toLowerCase()
    if (kw && !t.name.toLowerCase().includes(kw) && !t.code.toLowerCase().includes(kw)) return false
    if (typeStatusFilter.value === 'on' && !t.is_active) return false
    if (typeStatusFilter.value === 'off' && t.is_active) return false
    return true
  // id 降序（新建在前——分页后新建项必在首页可见，E2E/用户同理）
  })).sort((a, b) => compareInt64Desc(a.id, b.id)),
)

// 客户端分页（2026-10-29 击穿阈值整改：51 行破「全量内滚 ≤50」线——同 al/types 批）
const typePageSize = ref(20)
const typePage = ref(1)
// 模板 Tab 客户端分页（2026-10-29 同类第三实例：e2e 模板累积 84 行击穿阈值）
const tplPageSize = ref(20)
const tplPage = ref(1)
const pagedTplRows = computed(() =>
  ((templatesQuery.data.value ?? []) as TicketTemplateRow[])
    .slice()
    .sort((a, b) => new Date(b.created_at).getTime() - new Date(a.created_at).getTime())
    .slice((tplPage.value - 1) * tplPageSize.value, tplPage.value * tplPageSize.value),
)
const pagedTypeRows = computed(() =>
  filteredTicketTypes.value.slice((typePage.value - 1) * typePageSize.value, typePage.value * typePageSize.value),
)
watch([typeFilter, typeStatusFilter], () => { typePage.value = 1 })
const typeColumns = [
  { prop: 'code', label: '编码', width: 160 },
  { prop: 'name', label: '名称', minWidth: 140 },
  { prop: 'description', label: '描述', minWidth: 160 },
  { prop: 'default_sla_hours', label: 'SLA(h)', width: 80, align: 'center' as const },
  { prop: 'has_custom_fields', label: '自定义字段', width: 100, align: 'center' as const },
  { prop: 'is_active', label: '启用', width: 80, align: 'center' as const },
  { prop: 'definition', label: '规则版本', width: 142 },
]

const publication = createDefinitionPublication({
  allowed: () => hasPerm(definitionPublicationPermission),
  generation: getSessionGeneration,
  newKey: newTicketOperationKey,
  plan: planDefinitionPublicationApi,
  publish: publishDefinitionApi,
  refresh: listPublicationDraftsApi,
  onPublished: ({ definition_ref }) => {
    void queryClient.invalidateQueries({ queryKey: ['ticket', 'types'] })
    void queryClient.invalidateQueries({ queryKey: ['ticket', 'published-definition', definition_ref.type_code] })
  },
})
const publicationState = publication.state
onDeactivated(publication.close)
onBeforeUnmount(publication.close)

const promotion = createConfigPromotion({
  canImport: () => hasPerm(configPromotionImportPermission),
  canManage: () => hasPerm(configPromotionManagePermission),
  generation: getSessionGeneration,
  newKey: newTicketOperationKey,
  exportBundle: exportTicketPromotionApi,
  planPromotion: planTicketPromotionApi,
  applyPromotion: applyTicketPromotionApi,
  reviewPromotion: reviewTicketPromotionApi,
  onApplied: () => {
    void queryClient.invalidateQueries({ queryKey: ['ticket', 'types'] })
    void queryClient.invalidateQueries({ queryKey: ['ticket', 'templates'] })
  },
})
onDeactivated(() => promotion.close(true))
onBeforeUnmount(() => promotion.close(true))

async function locateTypeFromPromotion(code: string) {
  if (!hasPerm(configPromotionManagePermission)) return
  try {
    const freshTypes = await queryClient.fetchQuery({
      queryKey: ['ticket', 'types', 'admin'],
      queryFn: () => listTicketTypesApi({ includeInactive: true }),
      staleTime: 0,
    })
    const freshRow = (freshTypes as TicketTypeFullRow[]).find(item => item.code === code)
    if (!freshRow) {
      ElMessage.warning('未找到该工单类型，请刷新列表后重试')
      return
    }
    promotion.close(true)
    openTypeEdit(freshRow)
  } catch {
    ElMessage.error('刷新工单类型列表失败，请稍后重试')
  }
}

// ─── 发布弹框异步焦点衔接（回包后按钮被禁用/随视图替换，焦点落 BODY → Tab 漏进背景导航）───
// Tab 循环与 Esc 还焦原行「发布规则」仍由 el-dialog 内置 focus-trap 负责；这里分两段：
// - 起手（saving/planning 0→1）：DOM 更新前先确认原焦点归属本弹框容器（此刻旧按钮
//   仍在树上；重新预览是 v-if 移除，patch 后 detached 必然不再 belongs），nextTick
//   后复核仍是同一可见、在途弹框且容器未换（关闭/切换目标即放弃），再按禁用/移除
//   形态且无人接焦时把焦点临时放到 dialogContentRef 根元素（.el-dialog，tabindex=-1
//   的真实 trap 容器）——等待期 Tab/Shift+Tab 事件经容器委托监听由组件 trap 处理；
//   初开时原入口在框外，不接管，仍让原 focus-trap 记住入口。
// - 安定（1→0）：焦点已丢失（BODY/空）或停在该容器上时交给该态主控件（拒绝/预览
//   失败→重新预览、就绪/待核实→确认、告警→复核框、成功→关闭）；框内用户已定位的
//   其他有效焦点保留，他框持有不动；ref 缺失或主控件禁用不算已转焦。
const publishDialogRef = shallowRef<{ dialogContentRef?: { $el?: unknown } } | null>(null)
const publishCloseRef = shallowRef<unknown>(null)
const publishRePreviewRef = shallowRef<unknown>(null)
const publishConfirmRef = shallowRef<unknown>(null)
const publishWarningsRef = shallowRef<unknown>(null)

function publishTrapContainer(): ReturnType<typeof trapContainerOf> {
  return trapContainerOf(publishDialogRef.value)
}

// 页面局部 Tab 边界：EP trap 在 pointer 焦点原因（鼠标开框+程序化认焦）下不回绕边缘
// Tab，首次按键即漏框落 BODY；此监听只挂在本弹框容器上做补位回绕，随容器卸载。
// el-dialog 组件随页面只挂载一次，模板 ref 不会在开框时变化——挂载时机跟 visible 走。
const publishTabBoundary = shallowRef<{ detach: () => void } | null>(null)
watch(() => publicationState.visible, (visible) => {
  publishTabBoundary.value?.detach()
  publishTabBoundary.value = null
  if (!visible) return
  void nextTick().then(() => {
    // 关框若先于此回调到点（v-show 容器并不卸载），复核可见后再挂。
    if (!publicationState.visible) return
    publishTabBoundary.value = attachTabBoundary(publishTrapContainer(), { getOwner: currentFocusOwner })
  })
})
onBeforeUnmount(() => publishTabBoundary.value?.detach())

watch(() => publicationState.saving, (now, was) => {
  if (was === now) return
  void (now ? holdPublishFocus('saving') : claimPublishFocus())
})
watch(() => publicationState.planning, (now, was) => {
  if (was === now) return
  void (now ? holdPublishFocus('planning') : claimPublishFocus())
})

async function holdPublishFocus(busy: 'saving' | 'planning') {
  const owner = currentFocusOwner()
  const container = publishTrapContainer()
  if (!holdFocusBelongs(container, owner)) return
  await nextTick()
  if (publishTrapContainer() !== container) return
  holdFocusWhileBusy(publicationState, busy, container, owner, currentFocusOwner())
}

async function claimPublishFocus() {
  await nextTick()
  claimDialogFocus(publicationState, {
    close: publishCloseRef.value, rePreview: publishRePreviewRef.value,
    confirm: publishConfirmRef.value, warnings: publishWarningsRef.value,
  }, currentFocusOwner(), publishTrapContainer())
}

function publishedVersionText(row: TicketTypeManagementRow): string {
  const baseline = readPublicationBaseline(row)
  return baseline ? baseline.expected_published_version || '未发布' : '待核实'
}

const typeDialog = reactive({ visible: false, isCreate: true, loading: false, error: '', errorFields: [] as ('states' | 'transitions')[] })
const typeFormRef = ref<FormInstance>()
const typeSession = ref(0)

function closeTypeDialog() {
  typeSession.value++
  typeDialog.visible = false
  typeDialog.loading = false
  typeBaseline.value = ''
}

onDeactivated(closeTypeDialog)
onBeforeUnmount(closeTypeDialog)

function isCurrentTypeSession(session: number): boolean {
  return session === typeSession.value && typeDialog.visible
}

const typeForm = reactive({
  id: '', code: '', name: '', description: '', is_active: true,
  statesText: '', transitionsText: '', version: 0,
})

// ─── 隐式关闭守卫（改名称后 Esc 无确认即关闭、重开丢输入；
// 画布新增业务状态未回写 JSON 时直关丢状态）───
// before-close 只接 Esc/关闭按钮两路隐式关闭（遮罩关闭已禁）；取消按钮、无改动退出、
// 保存成功后关闭仍直关（原语义）。脏检查两路并集：表单快照基线（标量+超时行）与画布
// 结构基线（打开时加载结果；只比 states/transitions 结构，视图平移/坐标/初始化不算）。
// 画布无效（编辑中断的非法图）同样视为改动——绝不借校验回写抹掉无效草稿。
const typeBaseline = ref('')
const typeCanvasBaseline = ref('')
const canvasBaselinePending = ref(false)

function typeDraftSnapshot(): string {
  return JSON.stringify({
    form: {
      id: typeForm.id, code: typeForm.code, name: typeForm.name, description: typeForm.description,
      is_active: typeForm.is_active, statesText: typeForm.statesText, transitionsText: typeForm.transitionsText, version: typeForm.version,
    },
    meta: metaRows.value,
  })
}

/** 画布结构规范化（键序与出边序无关），与坐标无关 */
function canonicalGraph(states: string[], transitions: Adjacency): string {
  const edges = Object.keys(transitions).sort()
    .map((k) => `${k}:${[...(transitions[k] ?? [])].sort().join(',')}`)
    .join('|')
  return `${states.join(',')}#${edges}`
}

function canvasDirty(): boolean {
  if (graphMode.value !== 'canvas' || !typeCanvasBaseline.value) return false
  const r = flowRef.value?.serialize()
  if (!r) return false
  if (!r.ok) return true
  return canonicalGraph(r.states, r.transitions) !== typeCanvasBaseline.value
}

async function guardTypeClose(done: () => void) {
  if (typeDialog.loading || typeBaseline.value === '') return done()
  const textClean = typeBaseline.value === typeDraftSnapshot()
  if (textClean && !canvasDirty()) return done()
  try {
    await ElMessageBox.confirm('类型草稿有尚未保存的修改，关闭后本次输入将丢失。', '未保存的类型草稿', {
      type: 'warning', confirmButtonText: '舍弃修改', confirmButtonClass: 'el-button--danger', cancelButtonText: '继续编辑', autofocus: false,
    })
  } catch {
    return // 继续编辑——留在弹框
  }
  done()
}

function openTypeCreate() {
  typeSession.value++
  Object.assign(typeDialog, { visible: true, isCreate: true, loading: false, error: '', errorFields: [] })
  Object.assign(typeForm, { id: '', code: '', name: '', description: '', is_active: true, statesText: '', transitionsText: '', version: 0 })
  metaRows.value = []
  preservedMeta.value = {}
  typeBaseline.value = typeDraftSnapshot()
  typeCanvasBaseline.value = ''
  canvasBaselinePending.value = false
}

function openTypeEdit(row: TicketTypeFullRow) {
  const session = ++typeSession.value
  Object.assign(typeDialog, { visible: true, isCreate: false, loading: false, error: '', errorFields: [] })
  Object.assign(typeForm, {
    id: row.id, code: row.code, name: row.name, description: row.description, is_active: row.is_active,
    statesText: row.states ? JSON.stringify(row.states, null, 0) : '',
    transitionsText: row.transitions ? JSON.stringify(row.transitions, null, 0) : '',
    version: row.version,
  })
  // B2-3 在途告警基线：服务端当前 states（不是文本框里可能被改过的）
  originalStates.value = Array.isArray(row.states) ? (row.states as unknown[]).filter((s): s is string => typeof s === 'string') : []
  loadMetaFromRow(row.transition_meta)
  graphMode.value = 'canvas'
  typeBaseline.value = typeDraftSnapshot()
  typeCanvasBaseline.value = ''
  canvasBaselinePending.value = true
  void nextTick().then(() => {
    if (isCurrentTypeSession(session)) return loadCanvasFromText()
  })
}

/** JSON 源码模式校验（空=不传，后端缺省 6 态默认图） */
function parseJsonText(text: string): { ok: true; value?: unknown } | { ok: false } {
  if (!text.trim()) return { ok: true }
  try {
    return { ok: true, value: JSON.parse(text) }
  } catch {
    return { ok: false }
  }
}

// ─── 状态图：画布 / JSON 源码双模式（S2 B2-2——同一 typeForm 文本为单一数据源）───
const graphMode = ref<'canvas' | 'json'>('canvas')
const flowRef = ref<InstanceType<typeof FlowGraphDesigner>>()
const originalStates = ref<string[]>([])

// JSON 校验错误与出错输入的关联（缺保留态等校验失败时键盘用户要能定位到输入）
const statesInputRef = shallowRef<{ focus: () => void }>()
const transitionsInputRef = shallowRef<{ focus: () => void }>()

/** 错误与出错输入成对更新：errorFields 驱动 aria 关联与保存失败后的焦点定位 */
function setTypeError(message: string, fields: ('states' | 'transitions')[] = []) {
  typeDialog.error = message
  typeDialog.errorFields = fields
}

/** 合同错误按文案归类出错输入（mapper 镜像文案以 states/transitions 开头；未知归两侧） */
function contractErrorFields(errs: string[]): ('states' | 'transitions')[] {
  const fields = new Set<'states' | 'transitions'>()
  for (const e of errs) {
    if (e.startsWith('transitions')) fields.add('transitions')
    else if (e.startsWith('states')) fields.add('states')
    else { fields.add('states'); fields.add('transitions') }
  }
  return [...fields]
}

/** 保存失败于 JSON 校验时把焦点移到第一个出错输入（仅源码模式；会话已切换则放弃） */
async function focusJsonError(session: number) {
  const field = typeDialog.errorFields[0]
  if (!field || graphMode.value !== 'json') return
  await nextTick()
  if (!isCurrentTypeSession(session)) return
  const input = field === 'states' ? statesInputRef.value : transitionsInputRef.value
  input?.focus()
}

/** 文本框 → 结构化图（空文本=后端默认六态图镜像）；返回 null 时已把错误写入 typeDialog.error */
function graphFromText(): { states: string[]; transitions: Adjacency } | null {
  const states = parseJsonText(typeForm.statesText)
  const transitions = parseJsonText(typeForm.transitionsText)
  if (!states.ok || !transitions.ok) {
    setTypeError('states/transitions 须为合法 JSON', [
      ...(!states.ok ? ['states' as const] : []),
      ...(!transitions.ok ? ['transitions' as const] : []),
    ])
    return null
  }
  const s = states.value === undefined ? [...DEFAULT_STATES] : states.value
  const t = transitions.value === undefined ? structuredClone(DEFAULT_TRANSITIONS) : transitions.value
  const errs = validateTicketTypeContract(s, t)
  if (errs.length) {
    setTypeError(errs.join('；'), contractErrorFields(errs))
    return null
  }
  typeDialog.errorFields = []
  return { states: s as string[], transitions: t as Adjacency }
}

async function loadCanvasFromText() {
  const g = graphFromText()
  if (!g) {
    // 文本非法无法成图——退回源码模式让用户修（错误已写入 typeDialog.error）
    graphMode.value = 'json'
    return
  }
  typeDialog.error = ''
  typeDialog.errorFields = []
  await flowRef.value?.load(g.states, g.transitions)
  if (canvasBaselinePending.value) {
    // 打开时的画布结构基线；此后模式往返不再重捕（否则会抹掉画布改动的脏标记）
    canvasBaselinePending.value = false
    const r = flowRef.value?.serialize()
    typeCanvasBaseline.value = r?.ok ? canonicalGraph(r.states, r.transitions) : ''
  }
}

/** 画布 → 文本框；失败返回 false（错误已写入 typeDialog.error） */
function syncCanvasToText(): boolean {
  const r = flowRef.value?.serialize()
  if (!r) return true
  if (!r.ok) {
    setTypeError(r.errors.map((e) => e.message).join('；'), contractErrorFields(r.errors.map((e) => e.message)))
    return false
  }
  typeForm.statesText = JSON.stringify(r.states)
  typeForm.transitionsText = JSON.stringify(r.transitions)
  typeDialog.error = ''
  typeDialog.errorFields = []
  return true
}

async function onGraphModeChange(mode: string | number | boolean | undefined) {
  if (mode === 'json') {
    if (!syncCanvasToText()) graphMode.value = 'canvas'
    return
  }
  await loadCanvasFromText()
}

// ─── S10 B10-4 节点超时与催办（transition_meta 表单化编辑面——拍板升必做件）───
// 转换级键（"from>to"——condition/validator/post_actions）无编辑面，load/serialize
// 经 preservedMeta 原样透传（A-6：此前双侧不识别，一次 UI 保存即清掉 API 侧配置）
const metaRows = ref<MetaDraft[]>([])
const preservedMeta = ref<Record<string, unknown>>({})

/** 当前 states 选项（画布/JSON 两模式共用文本框为单一数据源） */
const metaStateOptions = computed<string[]>(() => {
  try {
    const v = JSON.parse(typeForm.statesText || '[]')
    return Array.isArray(v) ? v.filter((x): x is string => typeof x === 'string') : []
  } catch {
    return []
  }
})

function loadMetaFromRow(raw: unknown) {
  const { stateRows, preserved } = splitTransitionMeta(raw)
  metaRows.value = stateRows
  preservedMeta.value = preserved
}

function addMetaRow() {
  metaRows.value.push({ state: '', timeout: undefined, notifyAssignee: true, notifySupervisor: false, interval: undefined, max: undefined })
}
function removeMetaRow(idx: number) {
  metaRows.value.splice(idx, 1)
}

/** 序列化 transition_meta（超时行 + 转换级键透传；escalation 段有任一配置才出）。
 * 返回 null=有错（已写入 typeDialog.error）。 */
function serializeMeta(states: string[]): Record<string, unknown> | null {
  const r = buildTransitionMeta(metaRows.value, states, preservedMeta.value)
  if (!r.ok) {
    setTypeError(r.error)
    return null
  }
  const notices: string[] = []
  if (r.droppedRows > 0) notices.push(`${r.droppedRows} 行超时配置引用了图中不存在的状态`)
  if (r.droppedTransitions.length > 0) notices.push(`${r.droppedTransitions.length} 条转换级配置端点状态已不存在（${r.droppedTransitions.join('、')}）`)
  if (notices.length) ElMessage.warning(`${notices.join('；')}，保存时已忽略`)
  return r.meta
}

/**
 * 被删 / 失去全部出边的非终态上若有工单，提示草稿与历史规则差异。
 * 逐状态 `GET /tickets?type_code&status` 取 total（零后端改动）；查询失败按"数量未知"仍提示。
 * 返回 false = 用户取消。
 */
async function confirmInflightImpact(session: number, code: string, candidates: string[]): Promise<boolean> {
  if (!candidates.length) return true
  const counts = await Promise.all(candidates.map(async (s) => {
    try {
      const { total } = await listTicketsApi(
        { page: 1, page_size: 1, type_code: code, status: s },
        { _silentError: true },
      )
      return [s, total] as const
    } catch {
      return [s, -1] as const
    }
  }))
  if (!isCurrentTypeSession(session)) return false
  const hit = counts.filter(([, n]) => n !== 0)
  if (!hit.length) return true
  const label = (s: string) => (STATUS_LABEL[s] ? `${s}·${STATUS_LABEL[s]}` : s)
  const lines = hit.map(([s, n]) => `${label(s)}（${n < 0 ? '数量未知' : `${n} 单`}）`).join('、')
  try {
    await ElMessageBox.confirm(
      `草稿删除了以下状态或它们的全部出边：${lines}。现有工单继续使用各自关联的规则。确认保存草稿？`,
      '改图影响在途工单',
      { type: 'warning', confirmButtonText: '仍要保存', confirmButtonClass: 'el-button--danger', cancelButtonText: '取消' },
    )
    return true
  } catch {
    return false
  }
}

function snapshotTypeGraph() {
  // 画布模式先回写文本（画布有错则拦）；两模式最终都经 graphFromText 镜像预检。
  if (graphMode.value === 'canvas' && !syncCanvasToText()) return null
  const graph = graphFromText()
  if (!graph) return null
  const transitionMeta = serializeMeta(graph.states)
  if (transitionMeta === null) return null
  return {
    payload: {
      ...graph,
      // 透传元数据可能仍引用响应里的嵌套对象，保存草稿须独立。
      transition_meta: JSON.parse(JSON.stringify(transitionMeta)) as Record<string, unknown>,
      id: typeForm.id, version: typeForm.version,
    },
    candidates: stuckStates(originalStates.value, graph.states, graph.transitions),
  }
}

async function submitType() {
  if (!typeDialog.visible || typeDialog.loading) return
  const session = typeSession.value
  const isCreate = typeDialog.isCreate
  const { code, name, description, is_active } = typeForm
  const fields = { code, name, description: description || undefined, is_active }
  typeDialog.loading = true
  typeDialog.error = ''
  typeDialog.errorFields = []
  try {
    const edit = isCreate ? null : snapshotTypeGraph()
    if (!isCreate && !edit) {
      // JSON 校验失败：焦点定位到第一个出错输入，草稿与校验合同不变
      void focusJsonError(session)
      return
    }
    const valid = await typeFormRef.value?.validate().catch(() => false)
    if (!valid || !isCurrentTypeSession(session)) return

    if (edit) {
      if (!(await confirmInflightImpact(session, code, edit.candidates)) || !isCurrentTypeSession(session)) return
      await updateTicketTypeApi({ ...fields, ...edit.payload })
    } else {
      await createTicketTypeApi(fields)
    }

    if (isCurrentTypeSession(session)) {
      ElMessage.success(isCreate ? '类型草稿已创建' : '类型草稿已保存')
      typeDialog.visible = false
    }
    await queryClient.invalidateQueries({ queryKey: ['ticket', 'types'] })
  } catch (err: unknown) {
    if (!isCurrentTypeSession(session)) return
    const resp = (err as { response?: { data?: { code?: number; message?: string } } })?.response?.data
    if (resp?.code === 10006 || (err as { response?: { status?: number } })?.response?.status === 409) {
      typeDialog.error = isCreate
        ? `${resp?.message || '创建冲突'}；草稿已保留，请核对后重试`
        : '类型已变化，草稿已保留；请先复制草稿，关闭弹窗后从列表重新打开「编辑」，核对最新配置后再提交'
      typeDialog.errorFields = []
      await queryClient.invalidateQueries({ queryKey: ['ticket', 'types'] })
    } else {
      typeDialog.error = resp?.message ?? '保存失败，请稍后重试'
      typeDialog.errorFields = []
    }
  } finally {
    if (session === typeSession.value) typeDialog.loading = false
  }
}

async function onDeleteType(row: TicketTypeFullRow) {
  const target = { id: row.id, code: row.code, version: row.version }
  try {
    await ElMessageBox.confirm(`确认删除类型「${row.name}」？已有工单的类型将被拒绝删除。`, '危险操作', {
      type: 'warning', confirmButtonText: '删除', confirmButtonClass: 'el-button--danger',
    })
  } catch {
    return
  }
  try {
    await deleteTicketTypeApi(target)
    ElMessage.success('已删除')
    await queryClient.invalidateQueries({ queryKey: ['ticket', 'types'] })
  } catch (err: unknown) {
    const data = (err as { response?: { data?: { code?: number; message?: string } } })?.response?.data
    const message = data?.code === 10005
      ? data.message || '该类型已被引用，不能删除'
      : data?.code === 10006
        ? '配置已变化，列表将自动刷新；请核对后再次确认删除'
        : data?.message || '删除失败'
    ElMessage.error(message)
    await queryClient.invalidateQueries({ queryKey: ['ticket', 'types'] })
  }
}

// ─── 字段编辑器（全量替换——危险确认）───
const fieldsDialog = reactive({
  visible: false, loading: false, ready: false, saving: false,
  error: '', id: '', code: '', name: '', version: 0, mode: 'designer' as 'designer' | 'expert',
})
const fieldEditor = createDesignerState()
const fieldRows = fieldEditor.fields
let fieldsSession = 0

// 字段草稿隐式关闭守卫（改字段标签后 Esc 无确认即关闭）——基线=加载完成时的
// serialize 快照；保存成功/取消按钮仍直关。加载中/未就绪一律直放行（无草稿可丢）。
const fieldsBaseline = ref('')

async function guardFieldsClose(done: () => void) {
  const clean = fieldsBaseline.value === '' || fieldsBaseline.value === JSON.stringify(fieldEditor.serialize())
  if (fieldsDialog.loading || !fieldsDialog.ready || clean) return done()
  try {
    await ElMessageBox.confirm('字段草稿有尚未保存的修改，关闭后本次输入将丢失。', '未保存的字段草稿', {
      type: 'warning', confirmButtonText: '舍弃修改', confirmButtonClass: 'el-button--danger', cancelButtonText: '继续编辑', autofocus: false,
    })
  } catch {
    return // 继续编辑——留在弹框
  }
  done()
}

async function openFields(row: TicketTypeFullRow) {
  const session = ++fieldsSession
  Object.assign(fieldsDialog, {
    visible: true, loading: true, ready: false, saving: false, error: '',
    id: row.id, code: row.code, name: row.name, version: 0,
  })
  fieldEditor.loadFromDefs([])
  fieldsBaseline.value = ''
  try {
    // 先读当前父版本，再取字段。两次读取间发生的写入仍由服务端 CAS 拒绝。
    const types = (await listTicketTypesApi({ includeInactive: true })) as TicketTypeFullRow[]
    if (session !== fieldsSession || !fieldsDialog.visible) return
    const current = types.find((type) => type.id === row.id && type.code === row.code)
    if (!current || !Number.isSafeInteger(current.version) || current.version < 1) throw new Error('类型版本不可用')

    const fields = await getTicketTypeFieldsApi(row.code)
    if (session !== fieldsSession || !fieldsDialog.visible) return
    if (fields.some((field) => field.type_code !== row.code)) throw new Error('字段与类型不匹配')
    fieldEditor.loadFromDefs(fields)
    fieldsBaseline.value = JSON.stringify(fieldEditor.serialize())
    Object.assign(fieldsDialog, { name: current.name, version: current.version, ready: true })
  } catch {
    if (session === fieldsSession && fieldsDialog.visible) fieldsDialog.error = '字段加载失败，请关闭后重试'
  } finally {
    if (session === fieldsSession) fieldsDialog.loading = false
  }
}

/** 简单字符串选项仍用逗号编辑。复杂选项使用设计模式的独立标签和值控件。 */
function canEditExpertOptions(row: DesignerField): boolean {
  return isOptionType(row.field_type) && !row.dictRef && (row.field_options ?? []).every(({ source, label, value }) => {
    const simpleValue = value || label
    return !source && label === simpleValue && !simpleValue.includes(',') && simpleValue.trim() === simpleValue
  })
}

function updateExpertOptions(row: DesignerField, value: string) {
  if (!canEditExpertOptions(row)) return
  row.field_options = value.split(',').map((option) => option.trim()).filter(Boolean)
    .map((option) => ({ label: option, value: option }))
}

async function saveFields() {
  if (!fieldsDialog.visible || !fieldsDialog.ready || fieldsDialog.saving) return
  // 专家模式沿用服务端 Go 正则校验，保留 JavaScript 不支持的写法。
  const errors = fieldEditor.validate(fieldsDialog.mode === 'designer')
  if (errors.length > 0) {
    fieldsDialog.error = errors.map((e) => `第 ${e.field_index + 1} 项：${e.message}`).join('；')
    return
  }

  const session = fieldsSession
  const { id, code, name, version } = fieldsDialog
  const fields = fieldEditor.serialize()
  fieldsDialog.saving = true
  fieldsDialog.error = ''
  try {
    const confirmed = await ElMessageBox.confirm(
      `字段草稿采用「全量替换」：类型「${name}」的草稿字段组将被以下 ${fields.length} 行整体覆盖（含删除未列出的字段）。确认？`,
      '危险操作', { type: 'warning', confirmButtonText: '整体替换', confirmButtonClass: 'el-button--danger' },
    ).catch(() => false)
    if (!confirmed || session !== fieldsSession || !fieldsDialog.visible) return

    await replaceTicketTypeFieldsApi({ id, code, fields, version })
    if (session !== fieldsSession || !fieldsDialog.visible) return
    ElMessage.success('字段草稿已保存')
    fieldsDialog.visible = false
    await queryClient.invalidateQueries({ queryKey: ['ticket', 'types'] })
  } catch (err: unknown) {
    if (session !== fieldsSession || !fieldsDialog.visible) return
    const resp = (err as { response?: { data?: { code?: number; message?: string } } })?.response?.data
    fieldsDialog.error = (resp?.code === 10006 || (err as { response?: { status?: number } })?.response?.status === 409)
      ? '类型已变化，草稿已保留；请先复制草稿，关闭弹窗后从列表重新打开「字段配置」，核对最新配置后再提交'
      : resp?.message ?? '保存失败'
  } finally {
    if (session === fieldsSession) fieldsDialog.saving = false
  }
}

// ─── 模板 Tab ───
const templatesQuery = useQuery({ queryKey: ['ticket', 'templates'], queryFn: listTicketTemplatesApi })

const orgOptions = computed(() => {
  const flat: Array<{ value: string; label: string }> = []
  const walk = (nodes: OrgTreeNode[] | undefined) => {
    for (const n of nodes ?? []) {
      flat.push({ value: n.id, label: n.is_virtual ? `${n.name}（虚拟组）` : n.name })
      walk(n.children)
    }
  }
  walk(orgTreeQuery.data.value as OrgTreeNode[] | undefined)
  return flat
})
const orgTreeQuery = useQuery({ queryKey: ['system', 'orgs'], queryFn: () => getOrgTreeApi() })

const tplDialog = reactive({ visible: false, isCreate: true, loading: false, error: '' })
const tplFormRef = ref<FormInstance>()
let tplSession = 0
const currentTpl = (session: number) => session === tplSession && tplDialog.visible
function closeTplDialog() { ++tplSession; tplDialog.visible = false; tplDialog.loading = false; tplBaseline.value = '' }
onDeactivated(closeTplDialog)
onBeforeUnmount(closeTplDialog)
const tplForm = reactive({
  id: '', code: '', name: '', type_code: '', default_priority: 3,
  default_sla_minutes: undefined as number | undefined,
  default_fields_text: '', org_id: '', version: 0,
})

// 模板草稿隐式关闭守卫（改模板名按 Esc 无提示丢输入）——口径与类型守卫一致：
// 显式取消与保存成功直关；加载中/无基线直放行。
const tplBaseline = ref('')

async function guardTplClose(done: () => void) {
  if (tplDialog.loading || tplBaseline.value === '' || tplBaseline.value === JSON.stringify({ ...tplForm })) return done()
  try {
    await ElMessageBox.confirm('模板草稿有尚未保存的修改，关闭后本次输入将丢失。', '未保存的模板草稿', {
      type: 'warning', confirmButtonText: '舍弃修改', confirmButtonClass: 'el-button--danger', cancelButtonText: '继续编辑', autofocus: false,
    })
  } catch {
    return // 继续编辑——留在弹框
  }
  done()
}

const tplRules = computed(() => ({
  code: [{ required: true, message: '请输入模板编码' }, { max: 50, message: '不超过 50 字' }],
  name: [{ required: true, message: '请输入模板名称' }, { max: 200, message: '不超过 200 字' }],
  type_code: [{ required: true, message: '请选择工单类型' }],
  ...(tplDialog.isCreate ? { org_id: [{ required: true, message: '请选择归属组织' }] } : {}),
}))

function openTplCreate() {
  ++tplSession
  Object.assign(tplDialog, { visible: true, isCreate: true, loading: false, error: '' })
  Object.assign(tplForm, { id: '', code: '', name: '', type_code: '', default_priority: 3, default_sla_minutes: undefined, default_fields_text: '', org_id: '', version: 0 })
  tplBaseline.value = JSON.stringify({ ...tplForm })
}

function openTplEdit(row: TicketTemplateRow) {
  ++tplSession
  Object.assign(tplDialog, { visible: true, isCreate: false, loading: false, error: '' })
  Object.assign(tplForm, {
    id: row.id, code: row.code, name: row.name, type_code: row.type_code,
    default_priority: row.default_priority || 3,
    default_sla_minutes: row.default_sla_minutes ?? undefined,
    default_fields_text: row.default_fields ? JSON.stringify(row.default_fields) : '',
    org_id: row.org_id, version: row.version,
  })
  tplBaseline.value = JSON.stringify({ ...tplForm })
}

async function submitTpl() {
  if (!tplDialog.visible || tplDialog.loading) return
  const session = tplSession
  const isCreate = tplDialog.isCreate
  const draft = { ...tplForm }
  tplDialog.loading = true
  tplDialog.error = ''
  try {
    const valid = await tplFormRef.value?.validate().catch(() => false)
    if (!valid || !currentTpl(session)) return
    let defaultFields: unknown
    if (draft.default_fields_text.trim()) {
      try {
        defaultFields = JSON.parse(draft.default_fields_text)
      } catch {
        tplDialog.error = 'default_fields 须为合法 JSON'
        return
      }
    }
    if (isCreate) {
      await createTicketTemplateApi({
        code: draft.code, name: draft.name, type_code: draft.type_code,
        default_priority: draft.default_priority,
        ...(defaultFields !== undefined ? { default_fields: defaultFields } : {}),
        ...(draft.default_sla_minutes ? { default_sla_minutes: draft.default_sla_minutes } : {}),
        org_id: draft.org_id,
      })
      if (currentTpl(session)) ElMessage.success('模板已创建')
    } else {
      await updateTicketTemplateApi({
        id: draft.id, code: draft.code, name: draft.name,
        default_priority: draft.default_priority,
        ...(defaultFields !== undefined ? { default_fields: defaultFields } : {}),
        ...(draft.default_sla_minutes ? { default_sla_minutes: draft.default_sla_minutes } : {}),
        version: draft.version,
      })
      if (currentTpl(session)) ElMessage.success('模板已更新')
    }
    if (currentTpl(session)) tplDialog.visible = false
    await queryClient.invalidateQueries({ queryKey: ['ticket', 'templates'] })
  } catch (err: unknown) {
    if (!currentTpl(session)) return
    const resp = (err as { response?: { data?: { code?: number; message?: string } } })?.response?.data
    if (resp?.code === 10006 || (err as { response?: { status?: number } })?.response?.status === 409) {
      tplDialog.error = isCreate
        ? `${resp?.message || '创建冲突'}；草稿已保留，请核对后重试`
        : '模板已变化，草稿已保留；请先复制草稿，关闭弹窗后从列表重新打开「编辑」，核对最新配置后再提交'
      await queryClient.invalidateQueries({ queryKey: ['ticket', 'templates'] })
    } else {
      tplDialog.error = resp?.message ?? '保存失败，请稍后重试'
    }
  } finally {
    if (session === tplSession) tplDialog.loading = false
  }
}

async function onDeleteTpl(row: TicketTemplateRow) {
  const target = { id: row.id, code: row.code, version: row.version }
  try {
    await ElMessageBox.confirm(`确认删除模板「${row.name}」？`, '危险操作', {
      type: 'warning', confirmButtonText: '删除', confirmButtonClass: 'el-button--danger',
    })
  } catch {
    return
  }
  try {
    await deleteTicketTemplateApi(target)
    ElMessage.success('已删除')
    await queryClient.invalidateQueries({ queryKey: ['ticket', 'templates'] })
  } catch (err: unknown) {
    const response = (err as { response?: { status?: number; data?: { message?: string } } })?.response
    ElMessage.error(response?.status === 409 ? '配置已变化，列表将自动刷新；请核对后再次确认删除' : response?.data?.message ?? '删除失败')
    await queryClient.invalidateQueries({ queryKey: ['ticket', 'templates'] })
  }
}

const ttTable = ref()
useTableFit(ttTable, () => pagedTypeRows.value)

const tplTable = ref()
useTableFit(tplTable, () => pagedTplRows.value)
</script>

<template>
  <div class="fill-page p-4">
    <el-card shadow="never">
      <el-tabs class="fill-tabs">
        <el-tab-pane label="工单类型">
          <div class="mb-2 flex-none flex items-center gap-2">
            <el-input v-model="typeFilter" placeholder="按名称/编码过滤" clearable size="small" class="!w-[200px]" />
            <el-select v-model="typeStatusFilter" placeholder="全部状态" clearable size="small" class="!w-[110px]">
              <el-option label="启用" value="on" />
              <el-option label="停用" value="off" />
            </el-select>
            <span class="text-xs text-gray-400">筛选即时生效</span>
            <el-button v-permission="'ticket:type:manage'" type="primary" @click="openTypeCreate">新建类型</el-button>
            <el-button data-testid="tt-open-promotion" @click="promotion.open()">配置导入/导出</el-button>
          </div>
          <div class="min-h-0 flex-initial">
          <el-table ref="ttTable" v-loading="typesQuery.isLoading.value" :data="pagedTypeRows" row-key="id" stripe height="100%">
            <template #empty>
              <el-empty description="暂无类型——新建后在此管理" :image-size="60">
                <el-button v-permission="'ticket:type:manage'" type="primary" @click="openTypeCreate">新建首个类型</el-button>
              </el-empty>
            </template>
            <el-table-column v-for="col in typeColumns" :key="col.prop" :prop="col.prop" :label="col.label" :width="col.width" :min-width="col.minWidth" :align="col.align">
              <template #default="{ row }">
                <template v-if="col.prop === 'has_custom_fields'">
                  <el-tag v-if="row.has_custom_fields" size="small" type="info">有</el-tag>
                  <span v-else class="text-gray-400">无</span>
                </template>
                <template v-else-if="col.prop === 'is_active'">
                  <el-tag :type="row.is_active ? 'success' : 'danger'" size="small">{{ row.is_active ? '启用' : '停用' }}</el-tag>
                </template>
                <template v-else-if="col.prop === 'definition'">
                  <div class="break-all">草稿 {{ readDraftRevision(row as TicketTypeManagementRow) ?? '待核实' }}</div>
                  <div class="break-all">发布 {{ publishedVersionText(row as TicketTypeManagementRow) }}</div>
                </template>
                <template v-else>{{ row[col.prop] }}</template>
              </template>
            </el-table-column>
            <el-table-column label="操作" width="316" fixed="right">
              <template #default="{ row }">
                <el-button v-permission="'ticket:type:manage'" link type="primary" size="small" data-testid="type-workspace-entry" :data-workspace-entry="(row as TicketTypeFullRow).code" @click="openWorkspace($event, row as TicketTypeFullRow)">配置工作区</el-button>
                <el-button v-permission="'ticket:type:manage'" link type="primary" size="small" @click="openTypeEdit(row as TicketTypeFullRow)">编辑</el-button>
                <el-button v-permission="'ticket:type:manage'" link type="primary" size="small" @click="openFields(row as TicketTypeFullRow)">字段配置</el-button>
                <el-button v-permission="definitionPublicationPermission" link type="primary" size="small" @click="publication.open(row as TicketTypeManagementRow)">发布规则</el-button>
                <el-button v-permission="'ticket:type:manage'" link type="danger" size="small" @click="onDeleteType(row as TicketTypeFullRow)">删除</el-button>
              </template>
            </el-table-column>
          </el-table>
          </div>

          <!-- 面板型分页（钉右+total——分页统一约定；2026-10-29 击穿阈值整改） -->
          <div class="mt-3 flex justify-end">
            <el-pagination
              v-model:current-page="typePage" v-model:page-size="typePageSize"
              :page-sizes="[20, 50, 100]" :total="filteredTicketTypes.length"
              layout="total, sizes, prev, pager, next"
            />
          </div>
        </el-tab-pane>

        <el-tab-pane label="工单模板" lazy>
          <div class="mb-2 flex-none">
            <el-button v-permission="'ticket:type:manage'" type="primary" @click="openTplCreate">新建模板</el-button>
          </div>
          <div class="min-h-0 flex-initial">
          <el-table ref="tplTable" v-loading="templatesQuery.isLoading.value" :data="pagedTplRows" row-key="id" stripe height="100%">
            <el-table-column prop="code" label="编码" width="160" />
            <el-table-column prop="name" label="名称" min-width="160" />
            <el-table-column prop="type_code" label="类型" width="140" />
            <el-table-column prop="default_priority" label="默认优先级" width="100" align="center" />
            <el-table-column prop="default_sla_minutes" label="SLA(分)" width="90" align="center" />
            <el-table-column prop="version" label="版本" width="70" align="center" />
            <el-table-column label="操作" width="160" fixed="right">
              <template #default="{ row }">
                <el-button v-permission="'ticket:type:manage'" link type="primary" size="small" @click="openTplEdit(row as TicketTemplateRow)">编辑</el-button>
                <el-button v-permission="'ticket:type:manage'" link type="danger" size="small" @click="onDeleteTpl(row as TicketTemplateRow)">删除</el-button>
              </template>
            </el-table-column>
          </el-table>
          </div>

          <!-- 面板型分页（钉右+total——同类第三实例整改 2026-10-29） -->
          <div class="mt-3 flex justify-end">
            <el-pagination
              v-model:current-page="tplPage" v-model:page-size="tplPageSize"
              :page-sizes="[20, 50, 100]" :total="(templatesQuery.data.value ?? []).length"
              layout="total, sizes, prev, pager, next"
            />
          </div>
        </el-tab-pane>
      </el-tabs>
    </el-card>

    <el-dialog
      :model-value="publicationState.visible" title="发布流程规则" width="min(620px, calc(100% - 24px))"
      :close-on-click-modal="false" :close-on-press-escape="!publicationState.saving" :show-close="!publicationState.saving"
      ref="publishDialogRef"
      @update:model-value="visible => { if (!visible) publication.close() }"
    >
      <div class="max-h-[420px] overflow-auto space-y-3" :aria-busy="publicationState.planning || publicationState.saving">
        <p v-if="publicationState.target">{{ publicationState.target.name }}（{{ publicationState.target.code }}）</p>
        <p v-if="publicationState.planning" role="status">正在检查草稿与当前发布版本…</p>
        <template v-if="publicationState.baseline">
          <p>草稿修订 {{ publicationState.baseline.expected_draft_revision }} · 预览时的发布版本 {{ publicationState.baseline.expected_published_version || '未发布' }}</p>
          <p>发布后的规则用于新工单，现有工单继续使用各自关联的版本。</p>
        </template>
        <template v-if="publicationState.plan && !publicationState.receipt">
          <p v-if="publicationState.plan.plan_hash" class="break-all">计划摘要 {{ publicationState.plan.plan_hash }}</p>
          <template v-if="publicationState.plan.diff != null">
            <div>配置差异</div>
            <pre class="max-h-[150px] overflow-auto whitespace-pre-wrap break-all">{{ JSON.stringify(publicationState.plan.diff, null, 2) }}</pre>
          </template>
          <el-alert v-for="(issue, index) in publicationState.plan.errors" :key="index" :title="issue.message" type="error" :closable="false" show-icon />
          <el-alert v-for="(warning, index) in publicationState.plan.warnings" :key="index" :title="warning.message" type="warning" :closable="false" show-icon />
          <el-checkbox v-if="publicationState.plan.warnings.length && !publicationState.uncertain" v-model="publicationState.warningsAccepted" ref="publishWarningsRef" :disabled="publicationState.saving">我已核对并接受这些发布告警</el-checkbox>
        </template>
        <el-alert v-if="publicationState.error" :title="publicationState.error" type="error" :closable="false" show-icon />
        <p v-if="publicationState.uncertain" class="break-all">原操作号 {{ publicationState.operationId }}</p>
        <template v-if="publicationState.receipt">
          <el-alert
            :title="publicationState.receipt.changed ? '规则已发布' : '规则内容未变，沿用当前发布版本'" type="success" :closable="false" show-icon
          />
          <p>当前已发布版本 {{ publicationState.receipt.definition_ref.definition_version }}</p>
          <p class="break-all">定义摘要 {{ publicationState.receipt.definition_ref.definition_hash }}</p>
        </template>
      </div>
      <template #footer>
        <el-button ref="publishCloseRef" :disabled="publicationState.saving" @click="publication.close()">关闭</el-button>
        <el-button
          v-if="(publicationState.error || publicationState.plan?.errors.length) && !publicationState.uncertain" v-permission="definitionPublicationPermission"
          ref="publishRePreviewRef" :disabled="publicationState.planning" @click="publication.refresh()"
        >刷新后重新预览</el-button>
        <el-button
          v-if="!publicationState.receipt" v-permission="definitionPublicationPermission" type="primary"
          ref="publishConfirmRef" :disabled="!publication.canSubmit()" :loading="publicationState.saving" @click="publication.submit()"
        >{{ publicationState.uncertain ? '用原操作号重试' : '确认发布' }}</el-button>
      </template>
    </el-dialog>

    <!-- 类型新建/编辑（states/transitions=画布模式默认 + JSON 源码模式专家兜底——S2 B2-2；
         隐式关闭（Esc/关闭按钮）经 before-close 守卫留/弃，取消与保存成功仍直关） -->
    <el-dialog :close-on-click-modal="false" :before-close="guardTypeClose" v-model="typeDialog.visible" :title="typeDialog.isCreate ? '新建类型' : '编辑类型'" :width="typeDialog.isCreate ? '600px' : '980px'">
      <p class="mb-3">流程与字段先保存为草稿，从工单类型列表的「发布规则」预览并发布。</p>
      <el-form ref="typeFormRef" :model="typeForm" :inert="typeDialog.loading" label-width="110px">
        <el-form-item label="编码" required>
          <el-input v-model="typeForm.code" :disabled="!typeDialog.isCreate" placeholder="如 incident" maxlength="50" />
        </el-form-item>
        <el-form-item label="名称" required>
          <el-input v-model="typeForm.name" maxlength="100" />
        </el-form-item>
        <el-form-item label="描述">
          <el-input v-model="typeForm.description" type="textarea" :rows="2" />
        </el-form-item>
        <el-form-item label="启用">
          <el-switch v-model="typeForm.is_active" />
          <span class="text-xs text-gray-400 ml-2">停用后新工单不可选该类型（存量不受影响）</span>
        </el-form-item>
        <template v-if="!typeDialog.isCreate">
          <el-form-item label="状态图">
            <el-radio-group v-model="graphMode" size="small" data-testid="graph-mode" @change="onGraphModeChange">
              <el-radio-button value="canvas">画布</el-radio-button>
              <el-radio-button value="json">JSON 源码</el-radio-button>
            </el-radio-group>
            <span class="text-xs text-gray-400 ml-2">画布与源码为同一份数据，切换即同步；节点坐标只存本机不入库</span>
          </el-form-item>
          <div v-show="graphMode === 'canvas'" class="mb-3">
            <!-- LogicFlow 重载图时保留历史；每次打开使用独立画布，切换模式则保留本次草稿与历史。 -->
            <FlowGraphDesigner :key="typeSession" ref="flowRef" :type-code="typeForm.code" />
          </div>
          <template v-if="graphMode === 'json'">
            <el-form-item label="states(JSON)">
              <el-input
                ref="statesInputRef" v-model="typeForm.statesText" type="textarea" :rows="3" placeholder='["open","assigned",...]'
                :aria-invalid="typeDialog.errorFields.includes('states') ? 'true' : undefined"
                :aria-describedby="typeDialog.errorFields.includes('states') ? 'type-dialog-error' : undefined"
              />
            </el-form-item>
            <el-form-item label="transitions(JSON)">
              <el-input
                ref="transitionsInputRef" v-model="typeForm.transitionsText" type="textarea" :rows="4" placeholder='{"open":["assigned","closed"],...}'
                :aria-invalid="typeDialog.errorFields.includes('transitions') ? 'true' : undefined"
                :aria-describedby="typeDialog.errorFields.includes('transitions') ? 'type-dialog-error' : undefined"
              />
            </el-form-item>
          </template>
          <!-- S10 B10-4 节点超时与催办（transition_meta 表单化编辑面——超时扫描器消费） -->
          <el-form-item label="超时与催办">
            <div class="w-full" data-testid="timeout-meta">
              <el-table :data="metaRows" size="small" border>
                <el-table-column label="状态" width="150">
                  <template #default="{ row }">
                    <el-select v-model="row.state" size="small" placeholder="选状态" class="!w-[130px]">
                      <el-option v-for="st in metaStateOptions" :key="st" :label="st" :value="st" />
                    </el-select>
                  </template>
                </el-table-column>
                <el-table-column label="超时(分钟)" width="110" align="center">
                  <template #default="{ row }">
                    <el-input-number v-model="row.timeout" size="small" :min="1" :max="525600" :controls="false" style="width: 88px" />
                  </template>
                </el-table-column>
                <el-table-column label="催办对象" width="150">
                  <template #default="{ row }">
                    <el-checkbox v-model="row.notifyAssignee" size="small">处理人</el-checkbox>
                    <el-checkbox v-model="row.notifySupervisor" size="small">上级</el-checkbox>
                  </template>
                </el-table-column>
                <el-table-column label="间隔(分钟)" width="110" align="center">
                  <template #default="{ row }">
                    <el-input-number v-model="row.interval" size="small" :min="5" :max="525600" :controls="false" style="width: 88px" placeholder="缺省 240" />
                  </template>
                </el-table-column>
                <el-table-column label="次数上限" width="100" align="center">
                  <template #default="{ row }">
                    <el-input-number v-model="row.max" size="small" :min="0" :max="99" :controls="false" style="width: 78px" placeholder="缺省 3" />
                  </template>
                </el-table-column>
                <el-table-column label="操作" width="60" align="center">
                  <template #default="{ $index }">
                    <el-button link type="danger" size="small" @click="removeMetaRow($index)">删</el-button>
                  </template>
                </el-table-column>
              </el-table>
              <div class="mt-1 flex items-center gap-2">
                <el-button size="small" :disabled="!metaStateOptions.length" data-testid="add-timeout-row" @click="addMetaRow">添加节点超时</el-button>
                <span class="text-xs text-gray-400">超时→催办通知（间隔/上限缺省 240 分钟/3 次）；「上级」=发起/分派时人工指定的催办上级</span>
              </div>
            </div>
          </el-form-item>
          <el-alert
            type="warning" :closable="false" class="mb-2"
            title="状态图决定可选流转；实际可执行动作还受权限、转换条件与校验器限制。审批节点能力尚未启用。"
          />
        </template>
      </el-form>
      <el-alert v-if="typeDialog.error" id="type-dialog-error" role="alert" :title="typeDialog.error" type="error" show-icon class="mb-2" :closable="false" />
      <template #footer>
        <el-button @click="typeDialog.visible = false">取消</el-button>
        <el-button type="primary" :loading="typeDialog.loading" @click="submitType">保存草稿</el-button>
      </template>
    </el-dialog>

    <!-- 字段编辑器（全量替换——危险确认；隐式关闭经 before-close 守卫留/弃，取消与保存成功仍直关） -->
    <el-dialog
      v-model="fieldsDialog.visible" :close-on-click-modal="false" :close-on-press-escape="!fieldsDialog.saving"
      :show-close="!fieldsDialog.saving" :before-close="guardFieldsClose" :title="`字段配置 — ${fieldsDialog.name}`" width="960px"
    >
      <div v-if="fieldsDialog.loading" v-loading="true" class="h-20">正在加载字段配置</div>
      <el-tabs v-if="fieldsDialog.ready" v-model="fieldsDialog.mode" v-loading="fieldsDialog.saving">
        <el-tab-pane label="设计模式" name="designer">
          <div class="mb-1 text-xs text-gray-400">
            拖拽排序或编辑属性。保存将整体替换草稿字段。
          </div>
          <FormDesigner :state="fieldEditor" />
        </el-tab-pane>
        <el-tab-pane label="专家模式（表格）" name="expert">
          <div class="mb-2 flex items-center justify-between">
            <span class="text-xs text-gray-400">保存将整体替换草稿字段。带独立值的选项和字典请在设计模式编辑。</span>
            <el-button v-permission="'ticket:type:manage'" size="small" @click="fieldEditor.add('input')">添加字段</el-button>
          </div>
          <el-table :data="fieldRows" row-key="_uid" size="small" border>
        <el-table-column label="field_key" width="150">
          <template #default="{ row }"><el-input v-model="row.field_key" size="small" placeholder="英文键" maxlength="50" /></template>
        </el-table-column>
        <el-table-column label="label" width="140">
          <template #default="{ row }"><el-input v-model="row.field_label" size="small" maxlength="100" /></template>
        </el-table-column>
        <el-table-column label="类型" width="130">
          <template #default="{ row, $index }">
            <el-select :model-value="row.field_type" size="small" @change="fieldEditor.update($index, { field_type: $event })">
              <el-option v-for="t in FIELD_CATALOG" :key="t.type" :label="t.label" :value="t.type" />
            </el-select>
          </template>
        </el-table-column>
        <el-table-column label="选项(逗号分隔)" min-width="150">
          <template #default="{ row, $index }">
            <el-input
              v-if="canEditExpertOptions(fieldRows[$index])"
              :model-value="fieldRows[$index].field_options?.map(({ value, label }) => value || label).join(',') ?? ''"
              :model-modifiers="{ lazy: true }"
              size="small" placeholder="选项1,选项2" @change="updateExpertOptions(fieldRows[$index], $event)"
            />
            <span v-else-if="row.dictRef" class="text-gray-500">字典 {{ row.dictRef }}（设计模式编辑）</span>
            <span v-else-if="isOptionType(row.field_type)" class="text-gray-500">共 {{ row.field_options?.length ?? 0 }} 项（设计模式编辑）</span>
            <span v-else class="text-gray-300">—</span>
          </template>
        </el-table-column>
        <el-table-column label="必填" width="60" align="center">
          <template #default="{ row }"><el-switch v-model="row.required" size="small" :disabled="row.field_type === 'tips'" /></template>
        </el-table-column>
        <el-table-column label="regex" width="140">
          <template #default="{ row }"><el-input v-model="row.validate_regex" size="small" placeholder="可选" maxlength="200" /></template>
        </el-table-column>
        <el-table-column label="排序" width="90" align="center">
          <template #default="{ row }"><el-input-number v-model="row.sort_order" size="small" :min="0" :controls="false" style="width: 70px" /></template>
        </el-table-column>
        <el-table-column label="操作" width="70" align="center">
          <template #default="{ $index }">
            <el-button link type="danger" size="small" @click="fieldEditor.remove($index)">删除</el-button>
          </template>
        </el-table-column>
      </el-table>
        </el-tab-pane>
      </el-tabs>
      <el-alert v-if="fieldsDialog.error" :title="fieldsDialog.error" type="error" show-icon class="mt-2" :closable="false" />
      <template #footer>
        <el-button :disabled="fieldsDialog.saving" @click="fieldsDialog.visible = false">取消</el-button>
        <el-button type="primary" :disabled="!fieldsDialog.ready" :loading="fieldsDialog.saving" @click="saveFields">保存草稿（整体替换）</el-button>
      </template>
    </el-dialog>

    <!-- 模板新建/编辑（隐式关闭经 before-close 守卫留/弃；取消与保存成功仍直关） -->
    <el-dialog :close-on-click-modal="false" :before-close="guardTplClose" v-model="tplDialog.visible" :title="tplDialog.isCreate ? '新建模板' : '编辑模板'" width="560px">
      <el-form ref="tplFormRef" :model="tplForm" :rules="tplRules" label-width="120px">
        <el-form-item label="编码" prop="code">
          <el-input v-model="tplForm.code" :disabled="!tplDialog.isCreate" maxlength="50" />
        </el-form-item>
        <el-form-item label="名称" prop="name">
          <el-input v-model="tplForm.name" maxlength="200" />
        </el-form-item>
        <el-form-item label="工单类型" prop="type_code">
          <el-select v-model="tplForm.type_code" :disabled="!tplDialog.isCreate" class="!w-full">
            <el-option v-for="t in typesQuery.data.value ?? []" :key="t.code" :label="`${t.name}（${t.code}）`" :value="t.code" />
          </el-select>
        </el-form-item>
        <el-form-item v-if="tplDialog.isCreate" label="归属组织" prop="org_id">
          <el-select v-model="tplForm.org_id" filterable class="!w-full" placeholder="选择组织（决定可见范围）">
            <el-option v-for="o in orgOptions" :key="o.value" :label="o.label" :value="o.value" />
          </el-select>
        </el-form-item>
        <el-form-item label="默认优先级">
          <el-select v-model="tplForm.default_priority" class="!w-[140px]">
            <el-option label="紧急" :value="1" />
            <el-option label="高" :value="2" />
            <el-option label="中" :value="3" />
            <el-option label="低" :value="4" />
          </el-select>
        </el-form-item>
        <el-form-item label="默认 SLA(分钟)">
          <el-input-number v-model="tplForm.default_sla_minutes" :min="1" :controls="false" />
        </el-form-item>
        <el-form-item label="默认字段(JSON)">
          <el-input v-model="tplForm.default_fields_text" type="textarea" :rows="3" placeholder='{"env":"生产"}（可选）' />
        </el-form-item>
      </el-form>
      <el-alert v-if="tplDialog.error" :title="tplDialog.error" type="error" show-icon class="mb-2" :closable="false" />
      <template #footer>
        <el-button @click="tplDialog.visible = false">取消</el-button>
        <el-button type="primary" :loading="tplDialog.loading" @click="submitTpl">保存</el-button>
      </template>
    </el-dialog>
    <ConfigPromotionDialog
      :promotion="promotion"
      :types="(typesQuery.data.value ?? []) as TicketTypeManagementRow[]"
      :templates="(templatesQuery.data.value ?? []) as TicketTemplateRow[]"
      @locate-type="locateTypeFromPromotion"
    />
  </div>
</template>
