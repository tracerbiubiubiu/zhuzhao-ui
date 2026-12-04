<script setup lang="ts">
/**
 * 类型配置工作区（FE-PRE-10「复杂配置改为可审的独立编辑区」独立编辑页）
 *
 * - 列表行「配置工作区」进入（参数路由 /tickets/types/:code/edit，豁免对齐 /tickets/:id
 *   先例：入口按钮挂 ticket:type:manage，真实边界在后端 L2/L3）；头部识别草稿修订与
 *   已发布版本；基本信息/字段/流程三区导航，区间切换不丢输入；退出回列表由列表记忆
 *   origin 恢复滚动与行焦点
 * - 三区共用同一行的 version CAS，任一区保存成功后重读行刷新版本/草稿/发布状态；
 *   跨区载荷只带「已加载基线」不带其他区未保存改动——保存草稿不隐式发布（发布仍在
 *   列表「发布规则」显式操作），轻量动作沿原入口
 * - 离开保护：任一区有未保存改动（标量/字段 serialize/流程文本+画布结构基线）时，
 *   返回按钮与路由离开先给留/弃（onBeforeRouteLeave + beforeunload）；流程区画布
 *   口径与编辑对话框一致——视图平移/坐标不算改动，无效图视为改动且不被校验抹掉
 */
import { computed, nextTick, onBeforeUnmount, onMounted, reactive, ref, shallowRef } from 'vue'
import { useRouter } from 'vue-router'
import {
  ElAlert, ElButton, ElCard, ElCheckbox, ElDialog, ElForm, ElFormItem, ElInput, ElInputNumber, ElMessage, ElMessageBox,
  ElOption, ElRadioButton, ElRadioGroup, ElSelect, ElSwitch, ElTable, ElTableColumn, ElTabPane, ElTabs, ElTag,
} from 'element-plus'
import { useQueryClient } from '@tanstack/vue-query'
import {
  getTicketTypeFieldsApi, listTicketsApi, listTicketTypesApi, replaceTicketTypeFieldsApi,
  STATUS_LABEL, updateTicketTypeApi, type TicketTypeFullRow,
} from '@/api/ticket'
import {
  readDraftRevision, readPublicationBaseline, type PublicationDraftMetadata,
} from '@/api/ticket/definitionPublication'
import { usePermission } from '@/common/auth'
import FormDesigner from '@/components/FormDesigner/index.vue'
import { isOptionType } from '@/components/FormDesigner/schemaAdapter'
import { FIELD_CATALOG, type DesignerField } from '@/components/FormDesigner/types'
import { createDesignerState } from '@/components/FormDesigner/useDesigner'
import FlowGraphDesigner from '@/components/FlowGraphDesigner/index.vue'
import { validateTicketTypeContract } from '@/components/FlowGraphDesigner/contract'
import { stuckStates } from '@/components/FlowGraphDesigner/lint'
import { DEFAULT_STATES, DEFAULT_TRANSITIONS, type Adjacency } from '@/components/FlowGraphDesigner/types'
import { buildTransitionMeta, splitTransitionMeta, type MetaDraft } from '../transitionMeta'

// 常量路由实名（无种子可派生，见 viewNames 契约）；不进 keep-alive 缓存，进出即新鲜加载
defineOptions({ name: 'TicketTypeEdit' })

/** 与列表同口径：行 + 发布草稿元数据（草稿修订/发布基线展示用） */
type WorkspaceRow = TicketTypeFullRow & PublicationDraftMetadata

const props = defineProps<{ code: string }>()
const router = useRouter()
const queryClient = useQueryClient()
// 页门复用列表入口同一权限合同（ticket:type:manage）；真实边界在后端 L2/L3。
// 参数路由对 routePermission 豁免（对齐 /tickets/:id 先例），无权会话直达时
// 不加载类型/字段、不渲染编辑界面、不触发任何读写请求。
const { hasPerm } = usePermission()

const wsState = reactive({ loading: true, notFound: false, denied: false })
const typeCode = ref('')
const typeName = ref('')
const rowVersion = ref(0)
const row = shallowRef<TicketTypeFullRow>()

const zone = ref<'basics' | 'fields' | 'flow'>('basics')

// 并发核定（写后重读版本必须与 Core 写响应相符；fields 响应无版本视为不可信）：
// 不符时置 stale——各区保存停用、提示重读，防止其他区旧表单携新版本静默覆盖并发改动
const concurrentStale = ref(false)
// 在途串行：写确认/异步重读期间所有区保存按钮与入口一并挡住
const saveInFlight = ref(false)
const reReading = ref(false)
// 结果待确认（写已发但浏览器无回执：网络中断/5xx）：三区停写，原位两读重读
// （不发写）核实；成功据服务端实际值与修订恢复并保留其他区草稿，失败保持可重试。
// 已确认的 409/校验失败（HTTP 状态可辨）不进入此态，维持各自提示。
const resultPending = ref(false)
let pendingZone: 'basics' | 'fields' | 'flow' | null = null
// 逐区服务端基线（接纳新版本时的外部改动比对基准）与区写锁：
// 有未提交草稿的区若服务端基线已被外部改动 → 保留草稿但禁其继续写（明确重载/核对，
// 不自动接受他人新版本配本区旧草稿，不做自动合并）
const zoneWriteLocked = reactive({ basics: false, fields: false, flow: false })
const fieldsServerRaw = ref('')
const flowServerBaseline = ref('')
const ZONE_LOCK_GUIDE = (zone: string) => `「${zone}」的服务端内容已被他人修改，为避免覆盖，本区写已停用；请先复制未保存草稿，再点击「重载已锁区」载入服务端最新内容。`
const PENDING_GUIDE = '保存结果待确认：服务端可能已成功，为避免重复写，各区保存已暂停；请点击「重新读取」核实最新配置（重读不发写）。'

/** 无 HTTP 状态（网络中断/超时）或 5xx → 写是否已提交不可辨；4xx 结构化错误可辨 */
function isAmbiguousWriteError(err: unknown): boolean {
  const status = (err as { response?: { status?: number } } | null)?.response?.status
  return typeof status !== 'number' || status >= 500
}
const CONCURRENT_GUIDE = '检测到他人并发修改（或版本无法核定），为避免旧草稿覆盖，各区保存已停用；请先复制未保存改动，再点击「重新读取」核对最新配置。'
const IN_FLIGHT_GUIDE = '上一次保存仍在进行中（写确认/重读未完成），请稍候再试。'

// ─── 跨区基线：加载时行快照；任一区保存成功后重读行刷新（避免跨区保存互相回滚）───
let loadedGraph: { states?: unknown; transitions?: unknown; transition_meta?: unknown } = {}
let loadedScalars = { name: '', description: '', is_active: true }

const draftRevision = computed(() => (row.value ? readDraftRevision(row.value as WorkspaceRow) : null))
const publishedVersionText = computed(() => {
  if (!row.value) return '待核实'
  const baseline = readPublicationBaseline(row.value as WorkspaceRow)
  return baseline ? baseline.expected_published_version || '未发布' : '待核实'
})

// ─── 基本信息 ───
const basicsForm = reactive({ name: '', description: '', is_active: true })
const basicsBaseline = ref('')
const basicsError = ref('')
const basicsSaving = ref(false)
const basicsFormRef = ref()

function basicsSnapshot(): string {
  return JSON.stringify({ name: basicsForm.name, description: basicsForm.description, is_active: basicsForm.is_active })
}
function basicsDirty(): boolean {
  return basicsBaseline.value !== '' && basicsBaseline.value !== basicsSnapshot()
}

async function saveBasics() {
  if (zoneWriteLocked.basics) {
    basicsError.value = ZONE_LOCK_GUIDE('基本信息')
    return
  }
  if (reLoadingLocked.value) {
    basicsError.value = '工作区正在重载，请稍候再试。'
    return
  }
  if (reReading.value || reReadingPending.value) {
    basicsError.value = '工作区正在重载，请稍候再试。'
    return
  }
  if (resultPending.value) {
    basicsError.value = PENDING_GUIDE
    return
  }
  if (saveInFlight.value) {
    basicsError.value = IN_FLIGHT_GUIDE
    return
  }
  if (concurrentStale.value) {
    basicsError.value = CONCURRENT_GUIDE
    return
  }
  // 发写前复检页门（权限撤销即时生效；真实边界仍在后端 L2/L3）
  if (!hasPerm('ticket:type:manage')) {
    basicsError.value = '权限已变化：当前会话已无类型配置权限，写操作已停用'
    return
  }
  if (basicsSaving.value || !basicsDirty()) {
    if (!basicsDirty()) basicsError.value = '基本信息无改动'
    return
  }
  basicsSaving.value = true
  saveInFlight.value = true
  basicsError.value = ''
  try {
    const valid = await basicsFormRef.value?.validate().catch(() => false)
    if (!valid) return
    const result = await updateTicketTypeApi({
      id: row.value?.id, code: typeCode.value,
      name: basicsForm.name, description: basicsForm.description || undefined, is_active: basicsForm.is_active,
      states: loadedGraph.states, transitions: loadedGraph.transitions, transition_meta: loadedGraph.transition_meta,
      version: rowVersion.value,
    })
    ElMessage.success('基本信息草稿已保存')
    basicsBaseline.value = basicsSnapshot()
    const expected = result?.version
    const settled = await refreshRowMeta(expected)
    if (!settled || concurrentStale.value) basicsError.value = CONCURRENT_GUIDE
    await queryClient.invalidateQueries({ queryKey: ['ticket', 'types'] })
  } catch (err: unknown) {
    if (isAmbiguousWriteError(err)) {
      pendingZone = 'basics'
      resultPending.value = true
      basicsError.value = PENDING_GUIDE
    } else {
      basicsError.value = saveErrorMessage(err, '基本信息')
    }
  } finally {
    basicsSaving.value = false
    saveInFlight.value = false
  }
}

// ─── 字段（全量替换——危险确认，与列表字段配置同合同）───
const fieldsDialogState = reactive({ ready: false, error: '', saving: false })
const fieldEditor = createDesignerState()
const fieldRows = fieldEditor.fields
const fieldsBaseline = ref('')

function fieldsDirty(): boolean {
  return fieldsBaseline.value !== '' && fieldsBaseline.value !== JSON.stringify(fieldEditor.serialize())
}

function canEditExpertOptions(rowItem: DesignerField): boolean {
  return isOptionType(rowItem.field_type) && !rowItem.dictRef && (rowItem.field_options ?? []).every(({ source, label, value }) => {
    const simpleValue = value || label
    return !source && label === simpleValue && !simpleValue.includes(',') && simpleValue.trim() === simpleValue
  })
}

function updateExpertOptions(rowItem: DesignerField, value: string) {
  if (!canEditExpertOptions(rowItem)) return
  rowItem.field_options = value.split(',').map((option) => option.trim()).filter(Boolean)
    .map((option) => ({ label: option, value: option }))
}

async function saveFields() {
  if (zoneWriteLocked.fields) {
    fieldsDialogState.error = ZONE_LOCK_GUIDE('字段')
    return
  }
  if (reLoadingLocked.value || reReading.value || reReadingPending.value) {
    fieldsDialogState.error = '工作区正在重载，请稍候再试。'
    return
  }
  if (resultPending.value) {
    fieldsDialogState.error = PENDING_GUIDE
    return
  }
  if (saveInFlight.value) {
    fieldsDialogState.error = IN_FLIGHT_GUIDE
    return
  }
  if (concurrentStale.value) {
    fieldsDialogState.error = CONCURRENT_GUIDE
    return
  }
  // 发写前复检页门
  if (!hasPerm('ticket:type:manage')) {
    fieldsDialogState.error = '权限已变化：当前会话已无类型配置权限，写操作已停用'
    return
  }
  if (fieldsDialogState.saving) return
  const errors = fieldEditor.validate(true)
  if (errors.length > 0) {
    fieldsDialogState.error = errors.map((e) => `第 ${e.field_index + 1} 项：${e.message}`).join('；')
    return
  }
  const fields = fieldEditor.serialize()
  fieldsDialogState.saving = true
  saveInFlight.value = true
  fieldsDialogState.error = ''
  try {
    const confirmed = await ElMessageBox.confirm(
      `字段草稿采用「全量替换」：类型「${typeName.value}」的草稿字段组将被以下 ${fields.length} 行整体覆盖（含删除未列出的字段）。确认？`,
      '危险操作', { type: 'warning', confirmButtonText: '整体替换', confirmButtonClass: 'el-button--danger' },
    ).catch(() => false)
    if (!confirmed) return
    // 确认后复核资格（弹窗期间权限可能变化）
    if (!hasPerm('ticket:type:manage')) {
      fieldsDialogState.error = '权限已变化：当前会话已无类型配置权限，写操作已停用'
      return
    }
    // fields 响应仅返回字段数组、不携带新版本（Core response.OK(c, fields)）——保存成功后
    // 版本无法核定 → 不重读接纳：直接置停用并指引重读（宁拦勿覆盖，重读完整成功后恢复）
    await replaceTicketTypeFieldsApi({ id: row.value?.id, code: typeCode.value, fields, version: rowVersion.value })
    ElMessage.success('字段草稿已保存')
    fieldsBaseline.value = JSON.stringify(fieldEditor.serialize())
    concurrentStale.value = true
    await queryClient.invalidateQueries({ queryKey: ['ticket', 'types'] })
  } catch (err: unknown) {
    if (isAmbiguousWriteError(err)) {
      pendingZone = 'fields'
      resultPending.value = true
      fieldsDialogState.error = PENDING_GUIDE
    } else {
      fieldsDialogState.error = saveErrorMessage(err, '字段')
    }
  } finally {
    fieldsDialogState.saving = false
    saveInFlight.value = false
  }
}

// ─── 流程（画布 / JSON 源码——同一文本单一数据源；口径与编辑对话框一致）───
const flowForm = reactive({ statesText: '', transitionsText: '' })
const flowBaseline = ref('')
const flowError = ref('')
const flowSaving = ref(false)
const graphMode = ref<'canvas' | 'json' | 'basic'>('canvas')
let lastGraphMode: 'canvas' | 'json' | 'basic' = 'canvas'
const flowRef = ref<InstanceType<typeof FlowGraphDesigner>>()
const originalStates = ref<string[]>([])
const canvasBaseline = ref('')
const canvasBaselinePending = ref(false)
const statesInputRef = shallowRef<{ focus?: () => void }>()
const transitionsInputRef = shallowRef<{ focus?: () => void }>()
const flowErrorFields = ref<('states' | 'transitions')[]>([])

const metaRows = ref<MetaDraft[]>([])
const preservedMeta = ref<Record<string, unknown>>({})
const metaStateOptions = computed<string[]>(() => {
  try {
    const v = JSON.parse(flowForm.statesText || '[]')
    return Array.isArray(v) ? v.filter((x): x is string => typeof x === 'string') : []
  } catch {
    return []
  }
})

function flowSnapshot(): string {
  return JSON.stringify({ text: { statesText: flowForm.statesText, transitionsText: flowForm.transitionsText }, meta: metaRows.value })
}

/** 服务端字段的稳定序列化（与 designer 无关，供外部改动比对） */
function serverFieldsSignature(fields: Array<{ field_key?: string; field_label?: string; field_type?: string; field_options?: unknown; required?: boolean; validate_regex?: string; sort_order?: number; field_meta?: unknown }>): string {
  return JSON.stringify([...fields].sort((a, b) => (a.field_key ?? '').localeCompare(b.field_key ?? '')))
}

/** 服务端流程的稳定签名（结构规范化 + meta） */
function serverFlowSignature(states: unknown, transitions: unknown, transitionMeta: unknown): string {
  if (!Array.isArray(states) || typeof transitions !== 'object' || transitions === null || Array.isArray(transitions)) return 'unparsed'
  const okStates = states.every((x) => typeof x === 'string')
  if (!okStates) return 'unparsed'
  const t = transitions as Record<string, unknown>
  return `${canonicalGraph(states as string[], t as Adjacency)}#meta:${JSON.stringify(transitionMeta ?? null)}`
}

function canonicalGraph(states: string[], transitions: Adjacency): string {
  const edges = Object.keys(transitions).sort()
    .map((k) => `${k}:${[...(transitions[k] ?? [])].sort().join(',')}`)
    .join('|')
  return `${states.join(',')}#${edges}`
}

function canvasDirty(): boolean {
  if (graphMode.value !== 'canvas' || !canvasBaseline.value) return false
  const r = flowRef.value?.serialize()
  if (!r) return false
  if (!r.ok) return true
  return canonicalGraph(r.states, r.transitions) !== canvasBaseline.value
}

function flowDirty(): boolean {
  return (flowBaseline.value !== '' && flowBaseline.value !== flowSnapshot()) || canvasDirty()
}

function parseJsonText(text: string): { ok: true; value?: unknown } | { ok: false } {
  if (!text.trim()) return { ok: true }
  try {
    return { ok: true, value: JSON.parse(text) }
  } catch {
    return { ok: false }
  }
}

function setTypeError(message: string, fields: ('states' | 'transitions')[] = []) {
  flowError.value = message
  flowErrorFields.value = fields
}

function contractErrorFields(errs: string[]): ('states' | 'transitions')[] {
  const fields = new Set<'states' | 'transitions'>()
  for (const e of errs) {
    if (e.startsWith('transitions')) fields.add('transitions')
    else if (e.startsWith('states')) fields.add('states')
    else { fields.add('states'); fields.add('transitions') }
  }
  return [...fields]
}

async function focusJsonError() {
  const field = flowErrorFields.value[0]
  if (!field || graphMode.value !== 'json') return
  await nextTick()
  const input = field === 'states' ? statesInputRef.value : transitionsInputRef.value
  input?.focus?.()
}

function graphFromText(): { states: string[]; transitions: Adjacency } | null {
  const states = parseJsonText(flowForm.statesText)
  const transitions = parseJsonText(flowForm.transitionsText)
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
  flowErrorFields.value = []
  return { states: s as string[], transitions: t as Adjacency }
}

async function loadCanvasFromText() {
  const g = graphFromText()
  if (!g) {
    graphMode.value = 'json'
    return
  }
  flowError.value = ''
  flowErrorFields.value = []
  await flowRef.value?.load(g.states, g.transitions)
  if (canvasBaselinePending.value) {
    canvasBaselinePending.value = false
    const r = flowRef.value?.serialize()
    canvasBaseline.value = r?.ok ? canonicalGraph(r.states, r.transitions) : ''
  }
}

function syncCanvasToText(): boolean {
  const r = flowRef.value?.serialize()
  if (!r) return true
  if (!r.ok) {
    setTypeError(r.errors.map((e) => e.message).join('；'), contractErrorFields(r.errors.map((e) => e.message)))
    return false
  }
  flowForm.statesText = JSON.stringify(r.states)
  flowForm.transitionsText = JSON.stringify(r.transitions)
  flowError.value = ''
  flowErrorFields.value = []
  return true
}

async function onGraphModeChange(mode: string | number | boolean | undefined) {
  const prev = lastGraphMode
  if (mode === 'canvas') {
    await loadCanvasFromText()
    if (graphMode.value === 'canvas') lastGraphMode = 'canvas'
    return
  }
  // json / basic 均以文本为源；仅从画布离开时先回写（basic→json 不得拿挂起画布覆盖文本）
  if (prev === 'canvas' && !syncCanvasToText()) {
    graphMode.value = 'canvas'
    return
  }
  lastGraphMode = mode === 'basic' ? 'basic' : 'json'
}

// ─── 普通模式（具名可读起终点控件、可读连线列表替代拖锚点）───
const basicFrom = ref('')
const basicTo = ref('')

function parseTransitions(): Record<string, unknown> | null {
  try {
    return JSON.parse(flowForm.transitionsText || '{}') as Record<string, unknown>
  } catch {
    setTypeError('transitions 须为合法 JSON', ['transitions'])
    return null
  }
}

function writeTransitions(t: Record<string, unknown>) {
  flowForm.transitionsText = JSON.stringify(t)
  flowError.value = ''
  flowErrorFields.value = []
}

/** 解析 transitionsText 为可读边列表（与画布/JSON「每状态都出键」同构） */
const basicEdges = computed<Array<{ from: string; to: string }>>(() => {
  try {
    const t = JSON.parse(flowForm.transitionsText || '{}') as Record<string, unknown>
    const edges: Array<{ from: string; to: string }> = []
    for (const from of Object.keys(t)) {
      const tos = t[from]
      if (!Array.isArray(tos)) continue
      for (const to of tos) if (typeof to === 'string') edges.push({ from, to })
    }
    return edges
  } catch {
    return []
  }
})

function addBasicEdge(): boolean {
  if (!basicFrom.value || !basicTo.value) return false
  const t = parseTransitions()
  if (!t) return false
  const list = Array.isArray(t[basicFrom.value]) ? (t[basicFrom.value] as unknown[]) : []
  if (list.includes(basicTo.value)) {
    ElMessage.warning(`连线 ${basicFrom.value} → ${basicTo.value} 已存在`)
    return false
  }
  t[basicFrom.value] = [...list, basicTo.value]
  writeTransitions(t)
  return true
}

function removeBasicEdge(from: string, to: string): boolean {
  const t = parseTransitions()
  if (!t) return false
  const list = Array.isArray(t[from]) ? (t[from] as unknown[]) : []
  // 删空保留出键（与画布/JSON「每状态都出键」同构）
  t[from] = list.filter((x) => x !== to)
  writeTransitions(t)
  return true
}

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

function snapshotFlowGraph(): { payload: Record<string, unknown>; candidates: string[] } | null {
  if (graphMode.value === 'canvas' && !syncCanvasToText()) return null
  const graph = graphFromText()
  if (!graph) return null
  const transitionMeta = serializeMeta(graph.states)
  if (transitionMeta === null) return null
  return {
    payload: {
      ...graph,
      transition_meta: JSON.parse(JSON.stringify(transitionMeta)) as Record<string, unknown>,
    },
    candidates: stuckStates(originalStates.value, graph.states, graph.transitions),
  }
}

/** 被删/失去全部出边的非终态上若有工单，提示草稿与历史规则差异（口径与编辑对话框一致） */
async function confirmInflightImpact(candidates: string[]): Promise<boolean> {
  if (!candidates.length) return true
  const counts = await Promise.all(candidates.map(async (s) => {
    try {
      const { total } = await listTicketsApi(
        { page: 1, page_size: 1, type_code: typeCode.value, status: s },
        { _silentError: true },
      )
      return [s, total] as const
    } catch {
      return [s, -1] as const
    }
  }))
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

async function saveFlow() {
  if (zoneWriteLocked.flow) {
    flowError.value = ZONE_LOCK_GUIDE('流程')
    return
  }
  if (reLoadingLocked.value || reReading.value || reReadingPending.value) {
    flowError.value = '工作区正在重载，请稍候再试。'
    return
  }
  if (resultPending.value) {
    flowError.value = PENDING_GUIDE
    return
  }
  if (saveInFlight.value) {
    flowError.value = IN_FLIGHT_GUIDE
    return
  }
  if (concurrentStale.value) {
    flowError.value = CONCURRENT_GUIDE
    return
  }
  // 发写前复检页门
  if (!hasPerm('ticket:type:manage')) {
    flowError.value = '权限已变化：当前会话已无类型配置权限，写操作已停用'
    return
  }
  if (flowSaving.value) return
  // 三区共用写锁：自入口起覆盖到写与必要重读完成（finally 包住所有出口）
  flowSaving.value = true
  saveInFlight.value = true
  flowError.value = ''
  flowErrorFields.value = []
  try {
    const edit = snapshotFlowGraph()
    if (!edit) {
      void focusJsonError()
      return
    }
    if (!(await confirmInflightImpact(edit.candidates))) return
    const result = await updateTicketTypeApi({ id: row.value?.id, code: typeCode.value, name: loadedScalars.name, description: loadedScalars.description || undefined, is_active: loadedScalars.is_active, ...edit.payload, version: rowVersion.value })
    ElMessage.success('流程草稿已保存')
    flowBaseline.value = flowSnapshot()
    canvasBaseline.value = ''
    const expected = result?.version
    await refreshRowMeta(expected)
    if (concurrentStale.value) flowError.value = CONCURRENT_GUIDE
    await queryClient.invalidateQueries({ queryKey: ['ticket', 'types'] })
  } catch (err: unknown) {
    if (isAmbiguousWriteError(err)) {
      pendingZone = 'flow'
      resultPending.value = true
      flowError.value = PENDING_GUIDE
    } else {
      flowError.value = saveErrorMessage(err, '流程')
    }
  } finally {
    flowSaving.value = false
    saveInFlight.value = false
  }
}

function saveErrorMessage(err: unknown, zone: string): string {
  const resp = (err as { response?: { data?: { code?: number; message?: string } } })?.response?.data
  if (resp?.code === 10006 || (err as { response?: { status?: number } })?.response?.status === 409) {
    return `类型已变化，${zone}草稿已保留；其他区未保存输入不受影响，可先复制改动，退出工作区重新进入核对最新配置后再提交`
  }
  return resp?.message ?? '保存失败，请稍后重试'
}

// ─── 加载与重读 ───
/** 保存成功后的轻量重读：**先判断后赋值**——仅当 expected 为有效正整数（本次写响应
 * 核定的新版本，Core response.OK(c, t)）且本次有效重读版本与之匹配时才接纳新版本；
 * 写响应缺失版本、读回为空/失败、版本失配一律不接纳（rowVersion 保持原值）、置
 * concurrentStale 停保存并保留草稿。返回是否完整核定接纳。 */
async function refreshRowMeta(expectedVersion?: number): Promise<boolean> {
  let types: TicketTypeFullRow[]
  try {
    types = (await listTicketTypesApi({ includeInactive: true })) as TicketTypeFullRow[]
  } catch {
    concurrentStale.value = true
    return false
  }
  const current = types.find((t) => t.code === typeCode.value)
  if (!current || !Number.isSafeInteger(current.version) || current.version < 1) {
    // 读回为空/版本不可用：不接纳
    concurrentStale.value = true
    return false
  }
  const trusted = typeof expectedVersion === 'number' && Number.isSafeInteger(expectedVersion) && expectedVersion >= 1
  if (!trusted || current.version !== expectedVersion) {
    concurrentStale.value = true
    return false
  }
  row.value = current
  rowVersion.value = current.version
  typeName.value = current.name
  loadedGraph = { states: current.states, transitions: current.transitions, transition_meta: current.transition_meta }
  loadedScalars = { name: current.name, description: current.description ?? '', is_active: current.is_active }
  return true
}

/** 结果待确认的原位重读：两读零写；据服务端实际值与修订恢复，本区回读重置、
 * 其他区未保存草稿保留；失败保持待确认可重试。 */
const reReadingPending = ref(false)
async function reReadPending() {
  if (reReadingPending.value || reLoadingLocked.value || reReading.value || saveInFlight.value || !resultPending.value) return
  const zone = pendingZone
  if (!zone) {
    resultPending.value = false
    return
  }
  reReadingPending.value = true
  wsState.loading = true
  try {
    const types = (await listTicketTypesApi({ includeInactive: true })) as TicketTypeFullRow[]
    const current = types.find((t) => t.code === typeCode.value)
    if (!current || !Number.isSafeInteger(current.version) || current.version < 1) throw new Error('类型读取失败')
    const fields = await getTicketTypeFieldsApi(typeCode.value)
    // 两读完整成功：先逐区比对——有未提交草稿的区若服务端基线被外部改动，
    // 保留该区草稿但禁其继续写（明确重载/核对），其余区据服务端实际值恢复
    const serverBasicsSnap = JSON.stringify({ name: current.name, description: current.description ?? '', is_active: current.is_active })
    const serverFieldsRaw = serverFieldsSignature(Array.isArray(fields) ? fields as never[] : [])
    const serverFlowSig = serverFlowSignature(current.states, current.transitions, current.transition_meta)
    if (zone !== 'basics' && basicsDirty() && serverBasicsSnap !== basicsBaseline.value) zoneWriteLocked.basics = true
    if (zone !== 'fields' && fieldsDirty() && serverFieldsRaw !== fieldsServerRaw.value) zoneWriteLocked.fields = true
    if (zone !== 'flow' && flowDirty() && serverFlowSig !== flowServerBaseline.value) zoneWriteLocked.flow = true
    row.value = current
    rowVersion.value = current.version
    typeName.value = current.name
    loadedGraph = { states: current.states, transitions: current.transitions, transition_meta: current.transition_meta }
    loadedScalars = { name: current.name, description: current.description ?? '', is_active: current.is_active }
    fieldsServerRaw.value = serverFieldsRaw
    flowServerBaseline.value = serverFlowSig
    // 三路：已锁区保草稿禁写；待确认区回读重置（据实际值）；基线一致的他区草稿保留
    if (zoneWriteLocked.basics) {
      basicsError.value = ZONE_LOCK_GUIDE('基本信息')
    } else if (zone === 'basics' || !basicsDirty()) {
      basicsForm.name = loadedScalars.name
      basicsForm.description = loadedScalars.description
      basicsForm.is_active = loadedScalars.is_active
      basicsBaseline.value = basicsSnapshot()
      basicsError.value = ''
    }
    if (zoneWriteLocked.fields) {
      fieldsDialogState.error = ZONE_LOCK_GUIDE('字段')
    } else if (zone === 'fields' || !fieldsDirty()) {
      fieldEditor.loadFromDefs(fields)
      fieldsBaseline.value = JSON.stringify(fieldEditor.serialize())
      fieldsDialogState.error = ''
    }
    if (zoneWriteLocked.flow) {
      flowError.value = ZONE_LOCK_GUIDE('流程')
    } else if (zone === 'flow' || !flowDirty()) {
      flowForm.statesText = current.states ? JSON.stringify(current.states, null, 0) : ''
      flowForm.transitionsText = current.transitions ? JSON.stringify(current.transitions, null, 0) : ''
      originalStates.value = Array.isArray(current.states) ? (current.states as unknown[]).filter((st): st is string => typeof st === 'string') : []
      const { stateRows, preserved } = splitTransitionMeta(current.transition_meta)
      metaRows.value = stateRows
      preservedMeta.value = preserved
      flowBaseline.value = flowSnapshot()
      flowError.value = ''
      flowErrorFields.value = []
      graphMode.value = 'canvas'
      canvasBaseline.value = ''
      canvasBaselinePending.value = true
      void nextTick().then(() => { void loadCanvasFromText() })
    }
    resultPending.value = false
    pendingZone = null
  } catch {
    // 重读失败：保持待确认（不发写、可重试）
  } finally {
    reReadingPending.value = false
    wsState.loading = false
  }
}

/** 重载已锁区（明确放弃其草稿）：两读完整成功后仅重置被锁区并解锁，其他区（含草稿）
 * 不动；任一读失败保留锁定与可重试。 */
const reLoadingLocked = ref(false)
async function reloadLockedZones() {
  if (reLoadingLocked.value || reReading.value || reReadingPending.value || saveInFlight.value) return
  const locked = (['basics', 'fields', 'flow'] as const).filter((z) => zoneWriteLocked[z])
  if (!locked.length) return
  // 三区共用锁：自入口起覆盖到两读完成（外层 finally 包住确认取消与读写所有出口）
  reLoadingLocked.value = true
  try {
    try {
      await ElMessageBox.confirm(`将放弃${locked.map((z) => (z === 'basics' ? '基本信息' : z === 'fields' ? '字段' : '流程')).join('、')}区的未保存草稿，并载入服务端最新内容；其他区保留。确认？`, '重载已锁区', {
        type: 'warning', confirmButtonText: '重载已锁区', confirmButtonClass: 'el-button--danger', cancelButtonText: '取消', autofocus: false,
      })
    } catch {
      return
    }
    wsState.loading = true
    try {
      const types = (await listTicketTypesApi({ includeInactive: true })) as TicketTypeFullRow[]
      const current = types.find((t) => t.code === typeCode.value)
      if (!current || !Number.isSafeInteger(current.version) || current.version < 1) throw new Error('类型读取失败')
      const fields = await getTicketTypeFieldsApi(typeCode.value)
      // 两读成功后：逐区比对——重载期间其他有草稿区若服务端基线又被外部改动，保留草稿但锁写
      const originalLocked = { basics: zoneWriteLocked.basics, fields: zoneWriteLocked.fields, flow: zoneWriteLocked.flow }
      const serverBasicsSnap = JSON.stringify({ name: current.name, description: current.description ?? '', is_active: current.is_active })
      const serverFieldsRaw = serverFieldsSignature(Array.isArray(fields) ? fields as never[] : [])
      const serverFlowSig = serverFlowSignature(current.states, current.transitions, current.transition_meta)
      if (!zoneWriteLocked.basics && basicsDirty() && serverBasicsSnap !== basicsBaseline.value) zoneWriteLocked.basics = true
      if (!zoneWriteLocked.fields && fieldsDirty() && serverFieldsRaw !== fieldsServerRaw.value) zoneWriteLocked.fields = true
      if (!zoneWriteLocked.flow && flowDirty() && serverFlowSig !== flowServerBaseline.value) zoneWriteLocked.flow = true
      // 接纳新版本/基线（已锁区无法携旧草稿写入，安全）
      row.value = current
      rowVersion.value = current.version
      typeName.value = current.name
      loadedGraph = { states: current.states, transitions: current.transitions, transition_meta: current.transition_meta }
      loadedScalars = { name: current.name, description: current.description ?? '', is_active: current.is_active }
      fieldsServerRaw.value = serverFieldsRaw
      flowServerBaseline.value = serverFlowSig
      // 四路：原锁区=用户确认放弃→重置+解锁；新锁区（非原锁区且外部改动）=保留草稿禁写；
      // 非锁区无草稿=静默回读重置；非锁区有草稿且服务端未变=完整保留本地草稿与原基线
      if (originalLocked.basics) {
        basicsForm.name = loadedScalars.name
        basicsForm.description = loadedScalars.description
        basicsForm.is_active = loadedScalars.is_active
        basicsBaseline.value = basicsSnapshot()
        basicsError.value = ''
        zoneWriteLocked.basics = false
      } else if (zoneWriteLocked.basics) {
        basicsError.value = ZONE_LOCK_GUIDE('基本信息')
      } else if (!basicsDirty()) {
        basicsForm.name = loadedScalars.name
        basicsForm.description = loadedScalars.description
        basicsForm.is_active = loadedScalars.is_active
        basicsBaseline.value = basicsSnapshot()
      }
      if (originalLocked.fields) {
        fieldEditor.loadFromDefs(fields)
        fieldsBaseline.value = JSON.stringify(fieldEditor.serialize())
        fieldsDialogState.error = ''
        zoneWriteLocked.fields = false
      } else if (zoneWriteLocked.fields) {
        fieldsDialogState.error = ZONE_LOCK_GUIDE('字段')
      } else if (!fieldsDirty()) {
        fieldEditor.loadFromDefs(fields)
        fieldsBaseline.value = JSON.stringify(fieldEditor.serialize())
      }
      if (originalLocked.flow) {
        flowForm.statesText = current.states ? JSON.stringify(current.states, null, 0) : ''
        flowForm.transitionsText = current.transitions ? JSON.stringify(current.transitions, null, 0) : ''
        originalStates.value = Array.isArray(current.states) ? (current.states as unknown[]).filter((st): st is string => typeof st === 'string') : []
        const { stateRows, preserved } = splitTransitionMeta(current.transition_meta)
        metaRows.value = stateRows
        preservedMeta.value = preserved
        flowBaseline.value = flowSnapshot()
        flowError.value = ''
        flowErrorFields.value = []
        graphMode.value = 'canvas'
        canvasBaseline.value = ''
        canvasBaselinePending.value = true
        void nextTick().then(() => { void loadCanvasFromText() })
        zoneWriteLocked.flow = false
      } else if (zoneWriteLocked.flow) {
        flowError.value = ZONE_LOCK_GUIDE('流程')
      } else if (!flowDirty()) {
        flowForm.statesText = current.states ? JSON.stringify(current.states, null, 0) : ''
        flowForm.transitionsText = current.transitions ? JSON.stringify(current.transitions, null, 0) : ''
        originalStates.value = Array.isArray(current.states) ? (current.states as unknown[]).filter((st): st is string => typeof st === 'string') : []
        const { stateRows, preserved } = splitTransitionMeta(current.transition_meta)
        metaRows.value = stateRows
        preservedMeta.value = preserved
        flowBaseline.value = flowSnapshot()
        graphMode.value = 'canvas'
        canvasBaseline.value = ''
        canvasBaselinePending.value = true
        void nextTick().then(() => { void loadCanvasFromText() })
      }
    } catch {
      fieldsDialogState.error = '重载未完成（类型或字段加载失败），锁定保留；请稍后重试。'
    }
  } finally {
    wsState.loading = false
    reLoadingLocked.value = false
  }
}

/** 重新读取（并发停用后的出路）：**先完成类型+字段两读、完整成功才应用并清停用**；
 * 任一读失败保留 concurrentStale（旧字段不配新版本、保存持续停用）与可重试入口。 */
async function reReadAll() {
  if (reReading.value || reLoadingLocked.value || reReadingPending.value || saveInFlight.value) return
  reReading.value = true
  try {
    try {
      await ElMessageBox.confirm('重新读取将放弃各区未保存的改动，并以服务端最新配置重置工作区。确认？', '重新读取', {
        type: 'warning', confirmButtonText: '重新读取', confirmButtonClass: 'el-button--danger', cancelButtonText: '继续编辑', autofocus: false,
      })
    } catch {
      return
    }
    wsState.loading = true
    try {
      const types = (await listTicketTypesApi({ includeInactive: true })) as TicketTypeFullRow[]
      const current = types.find((t) => t.code === typeCode.value)
      if (!current || !Number.isSafeInteger(current.version) || current.version < 1) throw new Error('类型读取失败')
      const fields = await getTicketTypeFieldsApi(typeCode.value)
      // 两读完整成功才应用：避免「旧字段配新版本、保存重新启用」
      applyRow(current)
      fieldEditor.loadFromDefs(fields)
      fieldsBaseline.value = JSON.stringify(fieldEditor.serialize())
      fieldsServerRaw.value = serverFieldsSignature(fields)
      flowServerBaseline.value = serverFlowSignature(current.states, current.transitions, current.transition_meta)
      zoneWriteLocked.basics = false
      zoneWriteLocked.fields = false
      zoneWriteLocked.flow = false
      concurrentStale.value = false
      basicsError.value = ''
      fieldsDialogState.error = ''
      flowError.value = ''
      flowErrorFields.value = []
    } catch {
      // 部分失败：不清停用（保存持续停用），错误提示 + 提示条（重试入口）保留
      fieldsDialogState.error = '重新读取未完成（类型或字段加载失败），工作区仍处于停用状态；请稍后重试「重新读取」。'
    }
  } finally {
    wsState.loading = false
    reReading.value = false
  }
}

function applyRow(current: TicketTypeFullRow) {
  row.value = current
  rowVersion.value = current.version
  typeName.value = current.name
  loadedGraph = { states: current.states, transitions: current.transitions, transition_meta: current.transition_meta }
  loadedScalars = { name: current.name, description: current.description ?? '', is_active: current.is_active }
  basicsForm.name = current.name
  basicsForm.description = current.description ?? ''
  basicsForm.is_active = current.is_active
  basicsBaseline.value = basicsSnapshot()
  flowForm.statesText = current.states ? JSON.stringify(current.states, null, 0) : ''
  flowForm.transitionsText = current.transitions ? JSON.stringify(current.transitions, null, 0) : ''
  originalStates.value = Array.isArray(current.states) ? (current.states as unknown[]).filter((s): s is string => typeof s === 'string') : []
  const { stateRows, preserved } = splitTransitionMeta(current.transition_meta)
  metaRows.value = stateRows
  preservedMeta.value = preserved
  flowBaseline.value = flowSnapshot()
  fieldsServerRaw.value = '' // 初载时字段由独立读取填充（onMounted 内另行记录）
  flowServerBaseline.value = serverFlowSignature(current.states, current.transitions, current.transition_meta)
  graphMode.value = 'canvas'
  canvasBaseline.value = ''
  canvasBaselinePending.value = true
  void nextTick().then(() => { void loadCanvasFromText() })
}

onMounted(async () => {
  typeCode.value = decodeURIComponent(props.code)
  if (!hasPerm('ticket:type:manage')) {
    wsState.denied = true
    wsState.loading = false
    return
  }
  try {
    const types = (await listTicketTypesApi({ includeInactive: true })) as TicketTypeFullRow[]
    const current = types.find((t) => t.code === typeCode.value)
    if (!current || !Number.isSafeInteger(current.version) || current.version < 1) {
      wsState.notFound = true
      wsState.loading = false
      return
    }
    applyRow(current)
    const fields = await getTicketTypeFieldsApi(typeCode.value)
    fieldEditor.loadFromDefs(fields)
    fieldsBaseline.value = JSON.stringify(fieldEditor.serialize())
    fieldsServerRaw.value = serverFieldsSignature(fields)
    fieldsDialogState.ready = true
  } catch {
    fieldsDialogState.error = '工作区加载失败，请返回列表重试'
  } finally {
    wsState.loading = false
  }
})

// ─── 离开保护 ───
function anyDirty(): boolean {
  return basicsDirty() || fieldsDirty() || flowDirty()
}

/** 离开保护（确定性方案）：脏时全局守卫同步 return false 阻断导航（本结构下
 * pending 异步守卫不可靠），打开页面内留/弃对话框；「舍弃并离开」一次性放行后
 * 显式重导航到被拦目标。不用 EP MessageBox 服务（守卫上下文不渲染，实测）。 */
const leaveConfirmVisible = ref(false)
let bypassNext = false
let pendingTo: string | null = null

const removeWorkspaceGuard = router.beforeEach((to) => {
  if (bypassNext) {
    bypassNext = false
    return true
  }
  if (!anyDirty() || to.fullPath === router.currentRoute.value.fullPath) return true
  pendingTo = to.fullPath
  leaveConfirmVisible.value = true
  return false
})

function onLeaveDiscard() {
  leaveConfirmVisible.value = false
  const target = pendingTo ?? '/tickets/types'
  pendingTo = null
  bypassNext = true
  void router.push(target)
}

function onLeaveStay() {
  leaveConfirmVisible.value = false
  pendingTo = null
}

/** 页面作用域离开保护：本应用根/嵌套 RouterView 结构下 vue-router 5.5 的组件级
 * onBeforeRouteLeave 静默不注册（inject 回退空对象，重设计文档 FE-PRE-10 记载全仓
 * 无先例），故用全局守卫在位期间拦截一切应用内导航，卸载即注销 */
// 守卫见下方同步阻断实现（leaveConfirmVisible 区块）

const beforeUnloadGuard = (e: BeforeUnloadEvent) => {
  if (anyDirty()) {
    e.preventDefault()
    e.returnValue = ''
  }
}
onMounted(() => { if (typeof window !== 'undefined') window.addEventListener('beforeunload', beforeUnloadGuard) })
onBeforeUnmount(() => {
  if (typeof window !== 'undefined') window.removeEventListener('beforeunload', beforeUnloadGuard)
  removeWorkspaceGuard()
})

/** 返回列表：历史确为「列表 → 本工作区」时沿历史回退（保列表筛选/分页/滚动），否则显式回列表 */
function backTarget(): 'back' | 'push' {
  const { back } = router.options.history.state
  return typeof back === 'string' && back.split(/[?#]/, 1)[0] === '/tickets/types' ? 'back' : 'push'
}

/** 返回列表：历史确为「列表 → 本工作区」时沿历史回退（保列表筛选/分页/滚动）；
 * 脏改动由 onBeforeRouteLeave 统一拦截确认（此处不自查，避免连弹两框） */
function exitWorkspace() {
  if (backTarget() === 'back') router.back()
  else void router.push('/tickets/types')
}
</script>

<template>
  <div class="fill-page p-4">
    <el-card shadow="never" v-loading="wsState.loading">
      <template v-if="wsState.denied">
        <el-alert type="error" :closable="false" show-icon title="没有类型配置权限（ticket:type:manage），不能编辑工作区" class="mb-3" />
        <el-button data-testid="ws-back" @click="exitWorkspace">返回列表</el-button>
      </template>
      <template v-else-if="wsState.notFound">
        <el-alert type="warning" :closable="false" show-icon title="未找到该类型或版本不可用，可能已被删除" class="mb-3" />
        <el-button data-testid="ws-back" @click="exitWorkspace">返回列表</el-button>
      </template>
      <template v-else>
        <div class="mb-3 flex items-center gap-3">
          <el-button data-testid="ws-back" @click="exitWorkspace">返回列表</el-button>
          <span class="text-base font-medium">{{ typeName }}（{{ typeCode }}）</span>
          <el-tag size="small" type="info" data-testid="ws-draft-rev-tag">草稿修订 {{ draftRevision ?? '待核实' }}</el-tag>
          <el-tag size="small" type="info" data-testid="ws-published-ver-tag">发布版本 {{ publishedVersionText }}</el-tag>
          <span class="text-xs text-gray-400">保存均为草稿；发布仍在列表「发布规则」显式操作</span>
        </div>
        <el-alert
          v-if="resultPending" type="warning" :closable="false" show-icon class="mb-3" data-testid="ws-pending-alert"
          title="保存结果待确认：服务端可能已成功，为避免重复写，各区保存已暂停。"
        >
          <el-button size="small" :loading="reReadingPending" :disabled="reLoadingLocked || reReading || saveInFlight" data-testid="ws-reread-pending" @click="reReadPending">重新读取（不发写）</el-button>
        </el-alert>
        <el-alert
          v-if="zoneWriteLocked.basics || zoneWriteLocked.fields || zoneWriteLocked.flow"
          type="warning" :closable="false" show-icon class="mb-3" data-testid="ws-zone-lock-alert"
          :title="`以下区服务端内容已被他人修改，本区写已停用：${[zoneWriteLocked.basics ? '基本信息' : '', zoneWriteLocked.fields ? '字段' : '', zoneWriteLocked.flow ? '流程' : ''].filter(Boolean).join('、')}。请复制未保存草稿后重载。`"
        >
          <el-button size="small" :loading="reLoadingLocked" :disabled="reLoadingLocked || reReading || reReadingPending || saveInFlight" data-testid="ws-reload-locked" @click="reloadLockedZones">重载已锁区（放弃其草稿，其他区保留）</el-button>
        </el-alert>
        <el-alert
          v-if="concurrentStale" type="error" :closable="false" show-icon class="mb-3" data-testid="ws-concurrent-alert"
          title="检测到他人并发修改（或版本无法核定），为避免旧草稿覆盖，各区保存已停用；请先复制未保存改动，再重新读取核对最新配置。"
        >
          <el-button size="small" :loading="reReading" :disabled="reLoadingLocked || reReadingPending || saveInFlight" data-testid="ws-reread" @click="reReadAll">已复制改动，重新读取</el-button>
        </el-alert>
        <el-tabs v-model="zone" data-testid="ws-zone-tabs">
          <el-tab-pane label="基本信息" name="basics">
            <el-form ref="basicsFormRef" :model="basicsForm" label-width="110px" class="max-w-[560px]">
              <el-form-item label="编码">
                <el-input :model-value="typeCode" disabled />
              </el-form-item>
              <el-form-item label="名称" required>
                <el-input v-model="basicsForm.name" maxlength="100" />
              </el-form-item>
              <el-form-item label="描述">
                <el-input v-model="basicsForm.description" type="textarea" :rows="2" />
              </el-form-item>
              <el-form-item label="启用">
                <el-switch v-model="basicsForm.is_active" />
                <span class="text-xs text-gray-400 ml-2">停用后新工单不可选该类型（存量不受影响）</span>
              </el-form-item>
              <el-alert v-if="basicsError" :title="basicsError" type="error" show-icon class="mb-2" :closable="false" />
              <el-button v-permission="'ticket:type:manage'" type="primary" :loading="basicsSaving" :disabled="zoneWriteLocked.basics || reLoadingLocked || reReading || reReadingPending || concurrentStale || saveInFlight || resultPending" data-testid="ws-save-basics" @click="saveBasics">保存基本信息</el-button>
            </el-form>
          </el-tab-pane>
          <el-tab-pane label="字段" name="fields">
            <div class="mb-1 text-xs text-gray-400">
              拖拽排序或编辑属性。保存将整体替换草稿字段。
            </div>
            <FormDesigner :state="fieldEditor" />
            <el-alert v-if="fieldsDialogState.error" :title="fieldsDialogState.error" type="error" show-icon class="mt-2" :closable="false" />
            <div class="mt-3">
              <div class="mb-2 flex items-center justify-between">
                <span class="text-xs text-gray-400">专家模式（表格）——保存将整体替换草稿字段。带独立值的选项和字典请在设计模式编辑。</span>
                <el-button size="small" data-testid="ws-add-field" @click="fieldEditor.add('input')">添加字段</el-button>
              </div>
              <el-table :data="fieldRows" row-key="_uid" size="small" border data-testid="ws-field-table">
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
            </div>
            <el-button
              v-permission="'ticket:type:manage'" type="primary" class="mt-2" :loading="fieldsDialogState.saving" :disabled="zoneWriteLocked.fields || reLoadingLocked || reReading || reReadingPending || concurrentStale || saveInFlight || resultPending"
              data-testid="ws-save-fields" @click="saveFields"
            >保存字段草稿（整体替换）</el-button>
          </el-tab-pane>
          <el-tab-pane label="流程" name="flow">
            <p class="mb-3">流程与字段先保存为草稿，从工单类型列表的「发布规则」预览并发布。</p>
            <el-form label-width="110px">
              <el-form-item label="状态图">
                <el-radio-group v-model="graphMode" size="small" data-testid="ws-graph-mode" @change="onGraphModeChange">
                  <el-radio-button value="basic">普通模式</el-radio-button>
                  <el-radio-button value="canvas">画布</el-radio-button>
                  <el-radio-button value="json">JSON 源码</el-radio-button>
                </el-radio-group>
                <span class="text-xs text-gray-400 ml-2">普通模式用具名控件添加连线（键盘可完成）</span>
                <span class="text-xs text-gray-400 ml-2">画布与源码为同一份数据，切换即同步；节点坐标只存本机不入库</span>
              </el-form-item>
            </el-form>
            <div v-show="graphMode === 'canvas'" class="mb-3">
              <FlowGraphDesigner :key="typeCode" ref="flowRef" :type-code="typeCode" />
            </div>
            <template v-if="graphMode === 'json'">
              <el-form label-width="110px">
                <el-form-item label="states(JSON)">
                  <el-input
                    ref="statesInputRef" v-model="flowForm.statesText" type="textarea" :rows="3" placeholder='["open","assigned",...]'
                    :aria-invalid="flowErrorFields.includes('states') ? 'true' : undefined"
                    :aria-describedby="flowErrorFields.includes('states') ? 'ws-flow-error' : undefined"
                  />
                </el-form-item>
                <el-form-item label="transitions(JSON)">
                  <el-input
                    ref="transitionsInputRef" v-model="flowForm.transitionsText" type="textarea" :rows="4" placeholder='{"open":["assigned","closed"],...}'
                    :aria-invalid="flowErrorFields.includes('transitions') ? 'true' : undefined"
                    :aria-describedby="flowErrorFields.includes('transitions') ? 'ws-flow-error' : undefined"
                  />
                </el-form-item>
              </el-form>
            </template>
            <el-form-item v-if="graphMode === 'basic'" label="添加连线">
              <div class="w-full" data-testid="ws-basic-edge">
                <div class="flex items-center gap-2">
                  <el-select
                    v-model="basicFrom" placeholder="选择起点状态" aria-label="起点状态" size="small" filterable
                    data-testid="ws-basic-from" class="!w-[190px]"
                  >
                    <el-option v-for="st in metaStateOptions" :key="st" :label="st" :value="st" />
                  </el-select>
                  <span aria-hidden="true">→</span>
                  <el-select
                    v-model="basicTo" placeholder="选择终点状态" aria-label="终点状态" size="small" filterable
                    data-testid="ws-basic-to" class="!w-[190px]"
                  >
                    <el-option v-for="st in metaStateOptions" :key="st" :label="st" :value="st" />
                  </el-select>
                  <el-button size="small" type="primary" data-testid="ws-basic-add" :disabled="!basicFrom || !basicTo" @click="addBasicEdge">添加连线</el-button>
                  <span class="text-xs text-gray-400">保存流程草稿时按同一合同校验（保留态/悬空端点就地拦截）</span>
                </div>
                <el-table :data="basicEdges" size="small" border class="mt-2" data-testid="ws-basic-edges" aria-label="当前连线列表">
                  <el-table-column label="起点状态" prop="from" width="180" />
                  <el-table-column label="终点状态" prop="to" width="180" />
                  <el-table-column label="操作" width="90" align="center">
                    <template #default="{ row }">
                      <el-button link type="danger" size="small" @click="removeBasicEdge(row.from, row.to)">删边</el-button>
                    </template>
                  </el-table-column>
                </el-table>
              </div>
            </el-form-item>
            <el-form-item label="超时与催办">
              <div class="w-full" data-testid="ws-timeout-meta">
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
                      <el-button link type="danger" size="small" @click="metaRows.splice($index, 1)">删</el-button>
                    </template>
                  </el-table-column>
                </el-table>
                <div class="mt-1 flex items-center gap-2">
                  <el-button size="small" :disabled="!metaStateOptions.length" data-testid="ws-add-timeout-row" @click="metaRows.push({ state: '', timeout: undefined, notifyAssignee: true, notifySupervisor: false, interval: undefined, max: undefined })">添加节点超时</el-button>
                  <span class="text-xs text-gray-400">超时→催办通知（间隔/上限缺省 240 分钟/3 次）；「上级」=发起/分派时人工指定的催办上级</span>
                </div>
              </div>
            </el-form-item>
            <el-alert
              type="warning" :closable="false" class="mb-2"
              title="状态图决定可选流转；实际可执行动作还受权限、转换条件与校验器限制。审批节点能力尚未启用。"
            />
            <el-alert v-if="flowError" id="ws-flow-error" role="alert" :title="flowError" type="error" show-icon class="mb-2" :closable="false" />
            <el-button v-permission="'ticket:type:manage'" type="primary" :loading="flowSaving" :disabled="zoneWriteLocked.flow || reLoadingLocked || reReading || reReadingPending || concurrentStale || saveInFlight || resultPending" data-testid="ws-save-flow" @click="saveFlow">保存流程草稿</el-button>
          </el-tab-pane>
        </el-tabs>
      </template>
    </el-card>
    <el-dialog
      :model-value="leaveConfirmVisible" title="未保存的工作区改动" width="460px"
      :close-on-click-modal="false" :close-on-press-escape="false" :show-close="false"
      data-testid="ws-leave-confirm"
    >
      <p>工作区有尚未保存的改动，离开后本次输入将丢失。</p>
      <template #footer>
        <el-button data-testid="ws-leave-stay" @click="onLeaveStay">继续编辑</el-button>
        <el-button type="danger" data-testid="ws-leave-discard" @click="onLeaveDiscard">舍弃并离开</el-button>
      </template>
    </el-dialog>
  </div>
</template>
