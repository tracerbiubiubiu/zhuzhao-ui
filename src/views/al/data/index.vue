<script setup lang="ts">
/**
 * 活动列表（P4-W5——al_data 菜单页，activelist:data:read 可见/写操作挂 data:write；2026-10-08 由「名单数据」改名；2026-10-13 菜单改「活动数据」（顶级「活动列表」命名批））
 *
 * - 列由所选类型的 schema 驱动（字段四类型：int/string/int_list/string_list）——
 *   动态列表格+动态表单，sensitive 字段原样显示（脱敏属日志侧语义）
 * - cursor 分页（无 total——十三批「无 total 形态」）：页栈管理见 ./cursorPager（单测防漂移）
 * - 导出=blob 下载（裸 JSON 数组流）；导入=同格式文件直发 body（网关上限 1MB 前端预检）
 * - 编辑带 version 乐观锁（冲突 409+100008——activelist 跨服务码段）
 * - 2026-10-08 排版改版：类型上下文头（schema 徽标）/行详情抽屉（点行开，全字段+系统字段）/
 *   空态引导（去注册/写入首条）；废弃类型只读视图——浏览/导出/删行放行（gateType 对读与
 *   软删本就放行），写入/导入/编辑随 409 门同步隐藏
 * - 2026-10-12 两栏改版：类型选择由下拉改**左右双栏**（左类型清单分组+搜索，右数据区）——
 *   类型全集与废弃态一眼可见；废弃只读/门控语义不变
 * - 2026-12-03 失败恢复（合同 §4）：同作用域刷新失败保留旧行与该页分页并标「旧数据」+
 *   重试（按失败请求原参数只读重放，不重写）；首读失败/成功空集/确定失败分别展示，
 *   真暂态（网络/5xx/401 续期抖动）才保留；换类型/有效筛选/页号先清旧行与作用域，
 *   翻页/刷新收敛到生效条件防混合请求，防抖期间迟到旧响应不回填。行作用域=类型+
 *   实际发送参数+会话三维快照（会话代次/主体/路由读权，task/list readScope 同款现行
 *   信号）——换代即清旧行与旧详情引用并失效在途，撤权不补发新读。读发送/采用前校验
 *   会话+读权（撤权/换代作废排队中的旧筛选防抖与迟到回包），失效清行后空态须有已
 *   成功读取（rowsScope）才显示，不以「暂无数据」冒充成功空集
 * - 2026-12-03 页签刷新页内通道：当前页签「重新加载」（按钮/菜单同入口，TagsView
 *   tagRefresh 注册表中转）不清缓存不重入，沿精确已生效类型/真实筛选/当前页/原游标
 *   只重读一次；登记随实例释放，未接入路由保持原 /redirect 分支
 * - 2026-12-03 生效读快照（issuedScope）：发起即替换、成败不变——首读失败页的页签
 *   刷新/翻页/返回仍沿已生效类型/筛选/游标整体，不回退未生效草稿；换号/撤权清空
 * - 2026-12-03 加载时无行（含无已确认行与已确认空集再刷新）不挂载空表格（EP 默认
 *   空态文字「暂无数据」透过遮罩可见），只显示明确加载状态；成功空集/有行/失败
 *   展示不变
 * - 2026-12-03 键盘与窄屏（合同 §4「窄屏类型侧栏可收纳为选择器，类型/字段/错误与
 *   按钮有键盘名称」）：分组折叠与类型项改原生 button（Enter/Space 切换、可见焦点、
 *   aria-expanded/aria-current 选中反馈），选型仍写同一 selectedType（同 watch/
 *   fetchPage 单读取通道，重复同选不重读）；≤767px（Layout 移动端同断点）双栏改
 *   纵向、类型侧栏收纳为选择器（el-select，同一 selectedType 通道，分组随
 *   option-group 保留），卡头主动作可换行——桌面分组/搜索/选型语义与废弃类型
 *   只读权限不变
 * - 2026-12-03 选型入口边界收口：窄屏选择器候选改用可选全量类型（独立 computed，
 *   不受桌面搜索草稿 typeFilter 影响——搜索框窄屏隐藏，其语义不适用；选择器自带
 *   filterable 独立过滤，桌面搜索/分组状态保持）；类型清单读取错误（typesError
 *   既有判定）时选择器禁用——与桌面错误态同口径禁止新选型，重试仍走既有告警
 *   重试入口，成功后恢复可用（confirmedTypes 保留与表单恢复路径不变）
 */
import { apiErrorBody, apiReadError } from '@/utils/apiError'
import { formatDateTime } from '@/utils/datetime'
import { computed, nextTick, onActivated, onDeactivated, onScopeDispose, reactive, ref, watch } from 'vue'
import { useTableFit } from '@vea/hooks'
import {
  ElAlert, ElButton, ElCard, ElCheckbox, ElDescriptions, ElDescriptionsItem, ElDialog, ElDrawer,
  ElEmpty, ElForm, ElFormItem, ElInput, ElInputNumber, ElMessage, ElMessageBox,
  ElOption, ElOptionGroup, ElSelect, ElTable, ElTableColumn, ElTag, type InputInstance, type SelectInstance,
} from 'element-plus'
import { useRouter } from 'vue-router'
import { useQuery } from '@tanstack/vue-query'
import {
  createAlDataApi, deleteAlDataApi, exportAlDataApi, importAlDataApi, listAlDataApi,
  listAlTypesApi, restoreAlDataApi, updateAlDataApi,
  type AlCursor, type AlDataDoc, type AlFieldDef, type AlTypeDef,
} from '@/api/al'
import { getSessionGeneration, isLoggedIn, onSessionGenerationChange } from '@/common/auth/tokenStorage'
import { registerTagRefresh } from '@/components/TagsView/tagRefresh'
import { checkRoutePermission } from '@/router/routePermission'
import { useUserStore } from '@/store/modules/user'
import { popCursor, pushCursor, resetCursor } from './cursorPager'

// keep-alive 契约：name=动态路由名（菜单 code al_data，组件路径 al/data/index）
defineOptions({ name: 'al_data' })

const router = useRouter()

// ─── 类型选择（schema 驱动列；废弃类型只读可见——API 读取本就放行（gateType 仅查存在），
//     UI 开只读存档入口：浏览/导出/删行清理放行，写入/导入/编辑随 409 门同步关闭）───
const typesQuery = useQuery({ queryKey: ['al', 'types'], queryFn: listAlTypesApi })
const typesError = computed(() => typesQuery.error?.value ? apiReadError(typesQuery.error.value) : '')
const typeSelect = ref<SelectInstance>()
const typeSearch = ref<InputInstance>()
let pendingTypeRetry: { button: Element; removedWithFocus: boolean } | undefined

// 查询可能在 refetch 返回前触发渲染。按钮卸载前区分焦点仍在按钮与用户已主动失焦到 body。
function captureTypeRetryFocus() {
  if (pendingTypeRetry) pendingTypeRetry.removedWithFocus = document.activeElement === pendingTypeRetry.button
}

function cancelTypeRetryFocus() {
  if (!pendingTypeRetry) return
  pendingTypeRetry = undefined
  document.removeEventListener('focusin', cancelTypeRetryFocus, true)
}

async function retryTypes(event: MouseEvent) {
  cancelTypeRetryFocus()
  const button = document.activeElement
  const attempt = button && button === event.currentTarget && readContextValid()
    ? { button, removedWithFocus: false } : undefined
  pendingTypeRetry = attempt
  // 无缓存时告警可在请求开始就卸载。期间用户聚焦过其他位置，即使后来回到 body 也不接管。
  if (attempt) document.addEventListener('focusin', cancelTypeRetryFocus, true)
  try {
    const result = await typesQuery.refetch()
    if (!attempt || !result.isSuccess) return
    await nextTick()
    if (pendingTypeRetry !== attempt || !attempt.removedWithFocus || !readContextValid() || typesError.value) return
    if (document.activeElement !== document.body && document.activeElement !== button) return
    // 使用恢复时的实际布局，选取当前可见控件。focus 不触发选型。
    const target = [typeSelect.value, typeSearch.value].find(control => control?.$el.getClientRects().length)
    target?.focus()
  } finally {
    if (pendingTypeRetry === attempt) cancelTypeRetryFocus()
  }
}

// 后台重读失败不撤掉已打开表单的字段定义；成功重读后才采用新 schema。
const confirmedTypes = ref<AlTypeDef[]>([])
watch([() => typesQuery.data.value, typesError], ([data, error]) => {
  if (data && !error) confirmedTypes.value = data.list
}, { immediate: true, flush: 'sync' })
const allTypes = computed(() => confirmedTypes.value)
// 左栏类型清单搜索（两栏改版——取代下拉；按类型名不区分大小写过滤）
const typeFilter = ref('')
const filteredTypes = computed(() => {
  const kw = typeFilter.value.trim().toLowerCase()
  return kw ? allTypes.value.filter((t) => t.type_name.toLowerCase().includes(kw)) : allTypes.value
})
const activeFiltered = computed(() => filteredTypes.value.filter((t) => t.status === 'active'))
const deprecatedFiltered = computed(() => filteredTypes.value.filter((t) => t.status === 'deprecated'))
// 窄屏选择器候选：可选全量类型（不受桌面搜索草稿 typeFilter 影响——搜索框在窄屏
// 隐藏，其筛选语义不适用；选择器自带 filterable 独立过滤）。桌面搜索/分组状态不变。
const selectableActive = computed(() => allTypes.value.filter((t) => t.status === 'active'))
const selectableDeprecated = computed(() => allTypes.value.filter((t) => t.status === 'deprecated'))
// 分组折叠：已废弃默认收起（E2E 累积类型多——藏噪音）；搜索时强制展开命中分组
const activeOpen = ref(true)
const deprecatedOpen = ref(false)
const activeOpenEff = computed(() => activeOpen.value || !!typeFilter.value.trim())
const deprecatedOpenEff = computed(() => deprecatedOpen.value || !!typeFilter.value.trim())
const selectedType = ref('')
const selectedDef = computed(() => allTypes.value.find((t) => t.type_name === selectedType.value))
const isDeprecated = computed(() => selectedDef.value?.status === 'deprecated')
const schema = computed<AlFieldDef[]>(
  () => selectedDef.value?.fields ?? [],
)
const schemaReady = computed(() =>
  !typesError.value && !typesQuery.isLoading.value && !!typesQuery.data.value && !!selectedDef.value,
)
const canWrite = computed(() => schemaReady.value && !isDeprecated.value)

const FIELD_TYPE_LABELS: Record<AlFieldDef['type'], string> = {
  int: '整数', string: '文本', int_list: '整数列表', string_list: '文本列表',
}
function fieldTypeLabel(t: AlFieldDef['type']): string {
  return FIELD_TYPE_LABELS[t] ?? t
}

// ─── cursor 分页列表 ───
const list = ref<AlDataDoc[]>([])
const listLoading = ref(false)
const listError = ref('')
/** 旧数据标记：同作用域刷新失败保留旧行时置位（重试成功或作用域变更即清除） */
const listStale = ref(false)
const pageSize = ref(20)
const nextCursor = ref<AlCursor | null>(null)
/** 页栈：stack[k-1]=第 k 页末 cursor——上一页弹栈、下一页压栈（纯函数见 cursorPager） */
const cursorStack = ref<AlCursor[]>([])
const page = computed(() => cursorStack.value.length + 1)

/** 行作用域（frontend-page-family-detail §4 上下文键）：类型+实际发送参数（page_size/
 *  include_deleted/q/成对 field/value/两个精确游标字段）+会话三维快照。刷新失败只有作用域
 *  完全相同才保留旧行；换作用域先清行——失败或迟到回包不得把跨作用域内容留下
 *  （未成对的 field/value 草稿不进请求=同一查询，不构成新作用域）。 */
interface ListRowsScope { type: string; params: Record<string, unknown>; session: string }
const rowsScope = ref<ListRowsScope | null>(null)
/** 生效读取快照：发起即替换（无论成败——首读失败页的页签刷新/翻页/返回同样沿已生效
 *  条件，不依赖是否有成功行，不回退未生效草稿）；换号/撤权即清空，不借旧依据 */
const issuedScope = ref<ListRowsScope | null>(null)
/** 失败读取快照：重试按失败请求的原类型+原参数原页重放（只读——不重放任何业务写） */
const lastFailedRead = ref<{ type: string; params: Record<string, unknown> } | null>(null)
function sameRowsScope(a: ListRowsScope | null, b: ListRowsScope | null): boolean {
  return !!a && !!b && a.type === b.type && a.session === b.session
    && JSON.stringify(a.params) === JSON.stringify(b.params)
}
/** 真暂态读失败：网络层无响应、5xx 服务端暂不可用、401 续期抖动（请求层 __sessionTransient
 *  标记，errorBehavior §3.3 同源）。仅这三类在同作用域保留旧行标「旧数据」；400/422/403/404
 *  等确定失败一律清旧行。 */
function isTransientReadError(err: unknown): boolean {
  const e = err as { response?: { status?: number }; __sessionTransient?: boolean } | null
  const status = e?.response?.status
  if (status === undefined) return true
  if (status === 401) return !!e?.__sessionTransient
  return status >= 500
}
/** 发送参数唯一构造出口：q 与成对 field/value 才进请求——作用域与比较均以实际发送为准 */
function buildListParams(filter: { q: string; field: string; value: string }, size: number, cursor: AlCursor | null): Record<string, unknown> {
  return {
    page_size: size,
    include_deleted: true,
    ...(filter.q ? { q: filter.q } : {}),
    ...(filter.field && filter.value ? { field: filter.field, value: filter.value } : {}),
    ...(cursor ? { after_created_at: cursor.after_created_at, after_id: cursor.after_id } : {}),
  }
}
const liveFilter = () => ({ q: filt.q, field: filt.field, value: filt.value })
/** 翻页/刷新/重试/页签重载收敛到当前生效读取快照（issuedScope 的实际发送筛选——发起
 *  即替换，不依赖是否有成功行）——防抖草稿不参与，防止新筛选配旧游标的混合请求；
 *  尚无任何已发起读取时（上下文新建）用现行草稿。 */
function effectiveFilter(): { q: string; field: string; value: string } {
  const params = issuedScope.value?.params as { q?: string; field?: string; value?: string } | undefined
  return params ? { q: params.q ?? '', field: params.field ?? '', value: params.value ?? '' } : liveFilter()
}
/** 现行草稿下的作用域：迟到回包采用资格的判定基准（防抖草稿未生效即不代表当前范围） */
function currentLiveScope(): ListRowsScope {
  return {
    type: selectedType.value,
    params: buildListParams(liveFilter(), pageSize.value, cursorStack.value[cursorStack.value.length - 1] ?? null),
    session: currentSessionScope(),
  }
}

// 审计修复（2026-09-30 P2）：切类型竞态守卫（ticket/create 的 fieldsSeq 同款）——
// 旧类型在途响应后到不得覆盖新选中类型
let fetchSeq = 0
/** replay=失败重试的重放读取：请求即当前生效范围的原样重发，采纳只受 seq 守卫
 *  （任何应用域变化都经 fetchPage 触发 seq 递增，迟到重放自动弃置）——防抖草稿不参与。 */
async function fetchWithParams(type: string, params: Record<string, unknown>, replay = false) {
  if (!type || !readContextValid()) return // 撤权/会话失效后不发读——排队中的旧筛选防抖到点同样拦下
  const seq = ++fetchSeq
  const reqScope: ListRowsScope = { type, params, session: currentSessionScope() }
  issuedScope.value = reqScope // 发起即替换生效读快照（成败不变——范围不符不借旧依据）
  const retryingRows = sameRowsScope(reqScope, rowsScope.value)
  listLoading.value = true
  listError.value = ''
  listStale.value = false
  if (!retryingRows) {
    // 换作用域读取（类型/筛选/页号/会话变化）：先清旧行与该页已知分页，防相反时序回包填回旧内容
    list.value = []
    nextCursor.value = null
    rowsScope.value = null
  }
  try {
    const res = await listAlDataApi(type, params)
    if (seq !== fetchSeq) return // 已有更新请求在途——弃置过期响应
    if (!readContextValid()) return // 发起→回包间隙撤权/换代（watcher 已 bump seq，此处兜底）不得落位
    if (!replay && !sameRowsScope(reqScope, currentLiveScope())) return // 发起后防抖期间筛选已改——响应不代表当前有效范围
    list.value = res.list
    pageSize.value = res.page_size
    nextCursor.value = res.next_cursor
    rowsScope.value = reqScope
    lastFailedRead.value = null // 读取已成功落位，失败重试参数作废
  } catch (err) {
    if (seq !== fetchSeq) return
    if (!replay && !sameRowsScope(reqScope, currentLiveScope())) return // 防抖草稿已变——旧读失败不再代表当前范围
    lastFailedRead.value = { type, params }
    if (isTransientReadError(err) && retryingRows && list.value.length) {
      // 同作用域刷新失败：保留旧行与该页已知分页状态，标「旧数据」供重试——错误不冒充零条
      listError.value = apiReadError(err)
      listStale.value = true
    } else {
      // 首次失败/确定失败/撤权查无/作用域已变：清旧行——错误与「无数据」空态区分展示
      list.value = []
      nextCursor.value = null
      rowsScope.value = null
      listError.value = apiReadError(err)
    }
  } finally {
    if (seq === fetchSeq) listLoading.value = false
  }
}

function fetchPage(cursor: AlCursor | null) {
  return fetchWithParams(selectedType.value, buildListParams(liveFilter(), pageSize.value, cursor))
}

/** 失败重试：按失败请求原参数重放（只读——不重放任何业务写） */
function retryList() {
  const failed = lastFailedRead.value
  if (failed) return fetchWithParams(failed.type, failed.params, true)
  return fetchPage(cursorStack.value[cursorStack.value.length - 1] ?? null)
}

/** 页签「重新加载」（当前页签页内通道，TagsView 中转——按钮与页签菜单同入口）：
 *  沿精确已生效类型/真实筛选参数/当前页/原游标只重读一次，不清缓存不重入；
 *  replay 通道——请求即当前生效范围的原样重发，防抖草稿不参与读取与采纳（草稿
 *  实际生效必经 fetchPage 递增 seq，旧回包届时自动弃置）；暂态失败沿同作用域
 *  保留旧行标旧数据，页内重试精确重发原读 */
function reloadCurrentView() {
  if (!selectedType.value) return
  return fetchWithParams(selectedType.value, buildListParams(effectiveFilter(), pageSize.value, cursorStack.value[cursorStack.value.length - 1] ?? null), true)
}

function goNext() {
  if (!nextCursor.value) return
  fetchWithParams(selectedType.value, buildListParams(effectiveFilter(), pageSize.value, pushCursor(cursorStack.value, { ...nextCursor.value })))
}

function goPrev() {
  fetchWithParams(selectedType.value, buildListParams(effectiveFilter(), pageSize.value, popCursor(cursorStack.value)))
}

// ─── 搜索/筛选（2026-10-28：q 全标量字段模糊 + 字段/值精确——后端同批交付）───
// 变更即查（筛选栏配方：文本 300ms 防抖）；筛选变更重置游标从头查
const filt = reactive({ q: '', field: '', value: '' })
const scalarFieldNames = computed(() =>
  schema.value.filter((f) => f.type === 'int' || f.type === 'string').map((f) => f.name),
)
let filtTimer: ReturnType<typeof setTimeout> | undefined
function scheduleFiltFetch() {
  clearTimeout(filtTimer)
  filtTimer = setTimeout(() => {
    resetCursor(cursorStack.value)
    fetchPage(null)
  }, 300)
}
function resetFilt() {
  clearTimeout(filtTimer)
  filt.q = ''
  filt.field = ''
  filt.value = ''
  resetCursor(cursorStack.value)
  fetchPage(null)
}

watch(selectedType, () => {
  clearTimeout(filtTimer)
  filt.q = ''
  filt.field = ''
  filt.value = ''
  resetCursor(cursorStack.value)
  list.value = []
  fetchPage(null)
})

/** filterScope='applied'（默认）收敛到生效条件（写后回读等）；'visible' 用现行输入框
 *  可见筛选——keep-alive 返回时排队防抖已被离台取消，激活读取即补上本轮生效条件，
 *  页面不再停留在旧行+新筛选的混合状态。 */
function refresh(expectedDetailSession = detailSession, filterScope: 'applied' | 'visible' = 'applied') {
  // 刷新回首页（cursor 可能因写入漂移——保守重置）
  resetCursor(cursorStack.value)
  if (expectedDetailSession === detailSession) {
    detailVisible.value = false
    detailRow.value = null
  }
  const filter = filterScope === 'visible' ? liveFilter() : effectiveFilter()
  return fetchWithParams(selectedType.value, buildListParams(filter, pageSize.value, null))
}

// ─── 新增/编辑（schema 驱动表单）───
const formVisible = ref(false)
const formIsCreate = ref(true)
const formSaving = ref(false)
const formError = ref('')
const formConflict = ref(false)
let formSession = 0
let formType = ''
let pageGeneration = 0
function invalidateForm() {
  ++formSession
  formSaving.value = false
  formConflict.value = false
}
watch(formVisible, (visible) => {
  if (!visible) invalidateForm()
}, { flush: 'sync' })
/** 编辑态隐藏携带：行 id+version 乐观锁 */
const editing = reactive({ id: '', version: 0 })
/** 编辑态文本列表逐项保存边界；快捷分隔输入仅用于创建和整数列表。 */
const formData = ref<Record<string, unknown>>({})
const listText = ref<Record<string, string>>({})
const originalData = ref<Record<string, unknown>>({})
const originalListText = ref<Record<string, string>>({})

function cloneFieldValue(value: unknown): unknown {
  // schema 仅含标量和标量数组；草稿及对照快照均不得引用列表原行的数组。
  return Array.isArray(value) ? [...value] : value
}

function toFormFieldValue(f: AlFieldDef, doc?: AlDataDoc): { value: unknown; text: string } {
  if (!doc) return { value: f.type === 'int' ? undefined : '', text: '' }
  const raw = cloneFieldValue(doc.data[f.name])
  if (f.type === 'int_list' || f.type === 'string_list') {
    return { value: raw, text: Array.isArray(raw) ? raw.join('\n') : String(raw ?? '') }
  }
  return { value: raw, text: '' }
}

function openCreate() {
  if (!canWrite.value) return
  invalidateForm()
  formType = selectedType.value
  formIsCreate.value = true
  formError.value = ''
  formData.value = {}
  listText.value = {}
  originalData.value = {}
  originalListText.value = {}
  for (const f of schema.value) {
    const { value, text } = toFormFieldValue(f)
    formData.value[f.name] = value
    listText.value[f.name] = text
  }
  formVisible.value = true
}

function openEdit(row: AlDataDoc) {
  if (listLoading.value || !canWrite.value) return
  invalidateForm()
  formType = selectedType.value
  formIsCreate.value = false
  formError.value = ''
  editing.id = row.id
  editing.version = row.version
  formData.value = {}
  listText.value = {}
  originalData.value = {}
  originalListText.value = {}
  for (const f of schema.value) {
    const { value, text } = toFormFieldValue(f, row)
    formData.value[f.name] = value
    listText.value[f.name] = text
    originalData.value[f.name] = cloneFieldValue(value)
    originalListText.value[f.name] = text
  }
  formVisible.value = true
}

/** 列表文本 → 项数组（容积分隔：换行/逗号/分号中英文皆可——Excel 列粘贴与
 *  逗号串直接可用；trim + 剔空。校验与提交共用此解析，无第二份分隔语义） */
function parseListLines(text: string | undefined): string[] {
  return (text ?? '').split(/[\n,，;；]+/).map((s) => s.trim()).filter(Boolean)
}

/** 文本列表编辑不解析分隔符，空字符串也占一项。 */
function listItems(f: AlFieldDef): string[] {
  if (!formIsCreate.value && f.type === 'string_list') {
    const value = formData.value[f.name]
    return Array.isArray(value) ? value : []
  }
  return parseListLines(listText.value[f.name])
}

function addTextItem(name: string) {
  const value = formData.value[name]
  formData.value[name] = [...(Array.isArray(value) ? value : []), '']
}

function sameFieldValue(left: unknown, right: unknown): boolean {
  if (Array.isArray(left) && Array.isArray(right)) {
    return left.length === right.length && left.every((item, i) => item === right[i])
  }
  return left === right
}

/** 去重（保序，首个出现位留原值）写回文本域 */
function dedupList(name: string) {
  const lines = parseListLines(listText.value[name])
  const seen = new Set<string>()
  const out = lines.filter((s) => !seen.has(s) && seen.add(s))
  const removed = lines.length - out.length
  listText.value[name] = out.join('\n')
  if (removed > 0) ElMessage.success(`已去重 ${removed} 项`)
  else ElMessage.info('无重复项')
}

/** 创建保留快捷粘贴语义；更新只提交相对打开时快照的实际变化。 */
function buildDataBody(): Record<string, unknown> {
  const out: Record<string, unknown> = {}
  for (const f of schema.value) {
    let value = formData.value[f.name]
    if (f.type === 'int_list' || f.type === 'string_list') {
      if (formIsCreate.value || (f.type === 'int_list' && listText.value[f.name] !== originalListText.value[f.name])) {
        const items = listItems(f)
        value = f.type === 'int_list' ? items.map(Number) : items
      }
    }
    if (formIsCreate.value) {
      if (value !== undefined && value !== '') out[f.name] = value
      continue
    }
    const original = originalData.value[f.name]
    if (sameFieldValue(value, original)) continue
    if (f.type === 'string' && (value === '' || value == null)) {
      // 从未有值的输入仍属未修改；已有文本被明确清空才覆写为 null。
      if (original === '' || original == null) continue
      value = null
    }
    if (value !== undefined) out[f.name] = cloneFieldValue(value)
  }
  return out
}

async function submitForm() {
  if (!canWrite.value || !formVisible.value || formSaving.value || formConflict.value || formType !== selectedType.value) return
  const session = formSession
  const details = detailSession
  const type = formType
  const isCreate = formIsCreate.value
  const { id, version } = editing
  const isCurrent = () => session === formSession && formVisible.value && type === selectedType.value
  const body = buildDataBody()
  // required + 长度手检（动态 prop 校验在此场景过重——四类型封闭手检即可；
  // 长度上限与后端 checkValue 同源语义：字符数非字节，0/缺省=255——2026-10-27 拍板）
  for (const f of schema.value) {
    if (!formIsCreate.value && !Object.hasOwn(body, f.name)) continue
    if (f.required) {
      if (f.type === 'int_list' || f.type === 'string_list') {
        if (!listItems(f).length) {
          formError.value = `「${f.name}」为必填`
          return
        }
      } else if (formData.value[f.name] == null || formData.value[f.name] === '') {
        formError.value = `「${f.name}」为必填`
        return
      }
    }
    if (f.type === 'int_list' || f.type === 'string_list') {
      const items = listItems(f)
      const itemLimit = f.max_list_items || 100
      if (items.length > itemLimit) {
        formError.value = `「${f.name}」共 ${items.length} 项，超上限 ${itemLimit}`
        return
      }
    }
    if (f.type === 'string_list') {
      const limit = f.max_chars || 255
      const lines = listItems(f)
      const bad = lines.findIndex((s) => [...s].length > limit)
      if (bad >= 0) {
        formError.value = `「${f.name}」第 ${bad + 1} 项超长（上限 ${limit} 字符）`
        return
      }
    }
  }
  formSaving.value = true
  formError.value = ''
  try {
    if (isCreate) await createAlDataApi(type, body)
    else await updateAlDataApi(type, id, { data: body, version })
    if (!isCurrent()) return
    ElMessage.success(isCreate ? '已写入' : '已更新')
    formVisible.value = false
    await refresh(details)
  } catch (err: unknown) {
    if (!isCurrent()) return
    const resp = apiErrorBody(err)
    // AL 同一冲突码还用于唯一键和短时锁冲突。只有过期的行快照需要重开。
    const message = resp.message ?? ''
    const changed = message.startsWith('数据已软删') || /[（；]expected_version=\d+/.test(message)
    if (!isCreate && resp.code === 100008 && changed) {
      formConflict.value = true
      formError.value = message.startsWith('数据已软删') ? message : '版本冲突：该行已被他人变更，请关闭后从刷新列表重新打开确认（乐观锁）'
      list.value = []
      await refresh(details)
    } else {
      formError.value = resp.message ?? '保存失败，请核对结果后重试'
    }
  } finally {
    if (isCurrent()) formSaving.value = false
  }
}

// ─── 删除/恢复（目标快照 + 可选版本 CAS；不自动重试写入）───
const pendingRows = new Set<string>()
async function changeRowState(row: AlDataDoc, restore: boolean) {
  if (!schemaReady.value || !selectedType.value || listLoading.value) return
  // 首个 await 前拍下目标，确认过程中切类型或原行对象变化均不能改写目标。
  const details = detailSession
  const target = { type: selectedType.value, id: row.id, version: row.version, generation: pageGeneration }
  const key = `${target.type}/${target.id}`
  if (pendingRows.has(key)) return
  pendingRows.add(key)
  const action = restore ? '恢复' : '删除'
  const isCurrent = () => target.generation === pageGeneration && target.type === selectedType.value
  try {
    try {
      await ElMessageBox.confirm(`确认${action}「${target.type}」#${target.id}（v${target.version}）？${restore ? '' : '（软删，可恢复）'}`, `${action}数据`, {
        type: 'warning', confirmButtonText: action, cancelButtonText: '取消',
      })
    } catch { return }
    if (!isCurrent() || !schemaReady.value) return
    try {
      if (restore) await restoreAlDataApi(target.type, target.id, target.version)
      else await deleteAlDataApi(target.type, target.id, target.version)
      if (!isCurrent()) return
      ElMessage.success(`#${target.id} 已${action}${restore ? '' : '（软删）'}`)
      await refresh(details)
    } catch (err: unknown) {
      if (!isCurrent()) return
      const resp = apiErrorBody(err)
      if (resp.code === 100008) {
        ElMessage.error(`${action}冲突：${resp.message ?? '该行已变更'}，请从刷新列表重新确认`)
        list.value = []
        await refresh(details)
      } else {
        ElMessage.error(resp.message ?? `${action}失败，请核对结果后重试`)
      }
    }
  } finally {
    pendingRows.delete(key)
  }
}
function onDelete(row: AlDataDoc) { return changeRowState(row, false) }
/** 恢复软删行：废弃类型仍放行，目标态幂等由服务端判断。 */
function onRestore(row: AlDataDoc) { return changeRowState(row, true) }

/** 行样式：软删行灰态（已删除徽标+恢复入口的数据面） */
function rowClass({ row }: { row: AlDataDoc }): string {
  return row.status === 'deleted' ? 'al-row-deleted' : 'al-data-row'
}

// ─── 导出/导入 ───
async function onExport() {
  const type = selectedType.value
  try {
    const blob = await exportAlDataApi(type)
    const url = URL.createObjectURL(blob)
    const a = document.createElement('a')
    a.href = url
    a.download = `${type}_${new Date().toISOString().slice(0, 10)}.json`
    a.click()
    URL.revokeObjectURL(url)
  } catch (err: unknown) {
    const resp = (err as { response?: { data?: { message?: string } } })?.response?.data
    ElMessage.error(resp?.message ?? '导出失败')
  }
}

const IMPORT_MAX_BYTES = 1024 * 1024
const importVisible = ref(false)
const importType = ref('')
const importText = ref('')
const importReading = ref(false)
const importBusy = ref(false)
const importError = ref('')
const importResult = ref('')
const replaceConfirmed = ref(false)
let importReadSeq = 0
const importPayload = computed(() => importText.value.trim())
const importFormatError = computed(() => {
  if (!importPayload.value) return ''
  if (new TextEncoder().encode(importPayload.value).length > IMPORT_MAX_BYTES) {
    return '导入内容超过 1 MiB'
  }
  try {
    if (Array.isArray(JSON.parse(importPayload.value))) return ''
  } catch {
    // 无效 JSON 与非数组同样不能确认。
  }
  return '导入内容须为有效的 JSON 数组'
})
const importReady = computed(() =>
  importVisible.value && importType.value === selectedType.value && canWrite.value
  && !importReading.value && !importBusy.value && !!importPayload.value && !importFormatError.value,
)

function editImportText(value: string) {
  ++importReadSeq
  importReading.value = false
  importText.value = value
  importError.value = ''
  importResult.value = ''
  replaceConfirmed.value = false
}

function openImport() {
  if (importBusy.value || !canWrite.value) return
  editImportText('')
  importType.value = selectedType.value
  importVisible.value = true
}

async function onImportFile(ev: Event) {
  const input = ev.target as HTMLInputElement
  const file = input.files?.[0]
  if (!file || importBusy.value) return
  // 换文件先撤销上一份内容的确认。允许随后重选同一文件。
  input.value = ''
  editImportText('')
  if (file.size > IMPORT_MAX_BYTES) {
    importError.value = '文件超过 1 MiB'
    return
  }
  const readSeq = importReadSeq
  const isCurrentRead = () => readSeq === importReadSeq && importVisible.value
  importReading.value = true
  try {
    const contents = await file.text()
    if (isCurrentRead()) importText.value = contents
  } catch {
    if (isCurrentRead()) importError.value = '读取文件失败，请重新选择文件'
  } finally {
    if (isCurrentRead()) importReading.value = false
  }
}

async function submitImport() {
  if (!importReady.value || !replaceConfirmed.value) return
  const type = importType.value
  const payload = importPayload.value
  importBusy.value = true
  importError.value = ''
  importResult.value = ''
  replaceConfirmed.value = false
  try {
    const res = await importAlDataApi(type, payload)
    importResult.value = `已替换为 ${res.rows} 行（清除原有 ${res.deleted} 行）`
    ElMessage.warning(`导入为全量替换：已清除原有 ${res.deleted} 行`)
    if (selectedType.value === type) refresh()
  } catch (err: unknown) {
    importError.value = apiErrorBody(err).message ?? '未能确认导入结果，请核对数据后重试'
  } finally {
    importBusy.value = false
  }
}

// ─── 渲染辅助 ───
function cellText(f: AlFieldDef, row: AlDataDoc): string {
  const raw = row.data[f.name]
  if (raw === undefined || raw === null) return '—'
  if (Array.isArray(raw)) return raw.join('、')
  return String(raw)
}

function formatTime(iso?: string): string {
  if (!iso) return '—'
  return formatDateTime(iso)
}

// ─── 行详情抽屉（点行开——动态 schema 行的全字段视图；编辑/删除收进抽屉底部）───
const detailVisible = ref(false)
const detailRow = ref<AlDataDoc | null>(null)
let detailSession = 0
watch(detailVisible, (visible) => {
  if (!visible) ++detailSession
}, { flush: 'sync' })
function openDetail(row: AlDataDoc) {
  if (listLoading.value) return
  ++detailSession
  detailRow.value = row
  detailVisible.value = true
}

function invalidatePageTarget() {
  cancelTypeRetryFocus()
  ++pageGeneration
  ++fetchSeq
  clearTimeout(filtTimer) // 撤销排队中的旧筛选防抖——离台/卸载/切上下文后到点不得发读
  listLoading.value = false
  invalidateForm()
  formVisible.value = false
  detailVisible.value = false
  detailRow.value = null
}
watch(selectedType, invalidatePageTarget, { flush: 'sync' })

// ─── 读取作用域（task/list readScope 同款现行信号）───
// 会话代次经既有接缝 onSessionGenerationChange 镜像为响应式（onScopeDispose 退订）；
// 主体与 /al/data 路由读取授权取 user store 现值（checkRoutePermission——仅写权限丢失
// 不在此列，不误当读撤权）。任一变化即清旧行/游标/失败重试参数与旧详情引用并失效在途
// （sync 先于旧回包采用）——撤权不补发新读；新会话/恢复授权经正常入口（刷新/重选类型）
// 重读成功。同登录同权限的 keep-alive 返回不受影响，旧行保留语义不变。
const userStore = useUserStore()
const sessionGeneration = ref(getSessionGeneration())
const stopGenerationWatch = onSessionGenerationChange(() => { sessionGeneration.value = getSessionGeneration() })
onScopeDispose(stopGenerationWatch)
const canReadAlData = computed(() => checkRoutePermission({ path: '/al/data' }, userStore.permissions).allow)
/** 读发送与采用前提（task 页 canProactiveRead 同款现行判定）：会话有效且路由读权仍在 */
function readContextValid(): boolean {
  return isLoggedIn() && canReadAlData.value
}
function currentSessionScope(): string {
  return JSON.stringify([sessionGeneration.value, userStore.profile?.id, canReadAlData.value])
}
// 页签「重新加载」页内通道登记（内存级，随实例作用域释放；未接入路由保持原 /redirect 刷新；
// 不持久化、不跨身份保留数据——换代/撤权清行由上方 watcher 承载）
const releaseTagRefresh = registerTagRefresh('al_data', reloadCurrentView)
onScopeDispose(releaseTagRefresh)
function invalidateDataScope() {
  ++fetchSeq
  resetCursor(cursorStack.value)
  list.value = []
  listError.value = ''
  listStale.value = false
  listLoading.value = false
  nextCursor.value = null
  rowsScope.value = null
  issuedScope.value = null // 换号/撤权：生效读快照一并作废，不借旧依据
  lastFailedRead.value = null
  invalidatePageTarget()
}
watch([sessionGeneration, () => userStore.profile?.id, canReadAlData], invalidateDataScope, { flush: 'sync' })

onActivated(() => {
  if (selectedType.value) void refresh(detailSession, 'visible')
})
onDeactivated(invalidatePageTarget)
onScopeDispose(invalidatePageTarget)

const dataTable = ref()
useTableFit(dataTable, () => list.value)
</script>

<template>
  <div class="fill-page p-4">
    <div class="al-columns flex flex-1 gap-4 min-h-0">
      <!-- 左：类型清单（分组+搜索；点击/键盘切换——取代下拉，类型全集与废弃态一眼可见；
           窄屏（≤767）收纳为选择器——侧栏搜索/清单隐藏，选择/键盘走同一 selectedType 通道） -->
      <el-card shadow="never" class="w-[240px] al-pane al-pane--left">
        <template #header>
          <span class="font-semibold">活动类型</span>
        </template>
        <el-select
          ref="typeSelect" v-model="selectedType" class="al-type-select" filterable
          placeholder="选择类型" aria-label="选择活动类型"
          :disabled="!!typesError"
        >
          <el-option-group label="使用中">
            <el-option v-for="t in selectableActive" :key="t.type_name" :label="t.type_name" :value="t.type_name" />
          </el-option-group>
          <el-option-group v-if="selectableDeprecated.length" label="已废弃（只读）">
            <el-option v-for="t in selectableDeprecated" :key="t.type_name" :label="`${t.type_name}（已废弃，只读）`" :value="t.type_name" />
          </el-option-group>
        </el-select>
        <el-input ref="typeSearch" v-model="typeFilter" class="al-type-search mb-2" placeholder="搜索类型" clearable size="small" />
        <el-alert v-if="typesError" :title="typesError" type="error" :closable="false">
          <el-button size="small" @click="retryTypes" @vue:before-unmount="captureTypeRetryFocus">重试</el-button>
        </el-alert>
        <div v-else class="al-type-list">
          <template v-if="!typesQuery.isLoading.value && filteredTypes.length">
            <button
              type="button"
              class="al-type-group al-type-group--toggle"
              :aria-expanded="activeOpenEff"
              @click="activeOpen = !activeOpen"
            >
              <span>使用中（{{ activeFiltered.length }}）</span>
              <span class="al-type-chevron" :class="{ open: activeOpenEff }">▾</span>
            </button>
            <template v-if="activeOpenEff">
              <button
                v-for="t in activeFiltered" :key="t.type_name"
                type="button"
                class="al-type-item" :class="{ 'al-type-item--active': selectedType === t.type_name }"
                :aria-current="selectedType === t.type_name ? 'true' : undefined"
                @click="selectedType = t.type_name"
              >
                <span class="al-type-name">{{ t.type_name }}</span>
                <span class="al-type-meta">{{ t.fields.length }} 字段</span>
              </button>
            </template>
            <template v-if="deprecatedFiltered.length">
              <button
                type="button"
                class="al-type-group al-type-group--toggle mt-2"
                :aria-expanded="deprecatedOpenEff"
                @click="deprecatedOpen = !deprecatedOpen"
              >
                <span>已废弃（只读）</span>
                <span class="al-type-chevron" :class="{ open: deprecatedOpenEff }">▾</span>
              </button>
              <template v-if="deprecatedOpenEff">
                <button
                  v-for="t in deprecatedFiltered" :key="t.type_name"
                  type="button"
                  class="al-type-item" :class="{ 'al-type-item--active': selectedType === t.type_name }"
                  :aria-current="selectedType === t.type_name ? 'true' : undefined"
                  :title="`${t.type_name}（已废弃，只读）`"
                  @click="selectedType = t.type_name"
                >
                  <span class="al-type-name">{{ t.type_name }}</span>
                  <el-tag size="small" type="info">废</el-tag>
                </button>
              </template>
            </template>
          </template>
          <div v-else-if="!typesQuery.isLoading.value" class="text-xs text-gray-400 px-1">无匹配类型</div>
        </div>
      </el-card>

      <!-- 右：所选类型的数据区（原单卡内容平移） -->
      <el-card v-if="!typesError" shadow="never" class="flex-1 al-pane al-pane--right">
        <template #header>
          <div class="flex flex-wrap items-center justify-between gap-2 min-w-0">
            <span class="font-semibold truncate min-w-0">{{ selectedType || '活动数据' }}</span>
            <div v-if="selectedType" class="flex flex-wrap items-center gap-2 flex-none">
              <!-- 废弃类型只读：写入/导入随 409 门同步隐藏；导出（存档）保留 -->
              <el-button v-if="!isDeprecated" v-permission="'activelist:data:write'" type="primary" size="small" @click="openCreate">写入</el-button>
              <el-button v-if="!isDeprecated" v-permission="'activelist:data:write'" size="small" @click="openImport">导入</el-button>
              <el-button size="small" @click="onExport">导出</el-button>
            </div>
          </div>
        </template>

        <!-- 空态引导：无类型 → 去注册；有类型未选 → 选择提示 -->
        <el-empty
          v-if="!typesQuery.isLoading.value && !allTypes.length"
          description="暂无活动类型——请先在「活动类型」页注册"
        >
          <el-button type="primary" @click="router.push('/al/types')">去注册类型</el-button>
        </el-empty>
        <el-empty v-else-if="!selectedType" description="从左侧选择一个类型以查看其数据" />


        <!-- 类型上下文头：schema 徽标一眼看懂列表形状（字段·类型·必填*） -->
        <div v-if="selectedDef" class="mb-3 flex flex-wrap items-center gap-2">
          <el-tag :type="isDeprecated ? 'info' : 'success'" size="small">
            {{ isDeprecated ? '已废弃' : '使用中' }}
          </el-tag>
          <span class="text-xs text-gray-400">v{{ selectedDef.version }} · 注册于 {{ formatTime(selectedDef.created_at) }}</span>
          <el-tag v-for="f in schema" :key="f.name" size="small" effect="plain">
            {{ f.name }} · {{ fieldTypeLabel(f.type) }}{{ f.required ? ' *' : '' }}
          </el-tag>
        </div>

        <el-alert
          v-if="isDeprecated"
          title="该类型已废弃：数据只读——可导出存档、删除行清理；写入/导入/编辑已关闭"
          type="warning" show-icon :closable="false" class="mb-3"
        />

        <!-- 搜索/筛选（2026-10-28）：关键字全标量字段模糊 + 单字段精确；变更即查 300ms 防抖 -->
        <div v-if="selectedType" class="flex flex-wrap items-center gap-4 mb-3">
          <el-input
            v-model="filt.q" placeholder="关键字（全字段模糊）" class="!w-[220px]" clearable
            data-testid="al-data-q" @input="scheduleFiltFetch"
          />
          <el-select
            v-model="filt.field" placeholder="筛选字段" clearable class="!w-[140px]"
            data-testid="al-data-field" @change="scheduleFiltFetch"
          >
            <el-option v-for="n in scalarFieldNames" :key="n" :label="n" :value="n" />
          </el-select>
          <el-input
            v-model="filt.value" placeholder="字段值（精确）" class="!w-[160px]" clearable
            :disabled="!filt.field" data-testid="al-data-value" @input="scheduleFiltFetch"
          />
          <el-button size="small" @click="resetFilt">重置</el-button>
        </div>

        <el-alert v-if="selectedType && listError" :title="listError" type="error" :closable="false">
          <el-tag v-if="listStale" size="small" type="warning" data-testid="al-data-stale">旧数据</el-tag>
          <el-button size="small" @click="retryList">重试</el-button>
        </el-alert>
        <el-empty v-if="selectedType && rowsScope && !listLoading && !listError && !list.length" description="暂无数据">
          <el-button v-if="!isDeprecated" v-permission="'activelist:data:write'" type="primary" @click="openCreate">写入首条</el-button>
        </el-empty>
        <!-- 加载时无行（含已确认空集再刷新）只显示加载提示，不挂载空表格：EP 空表格
             默认渲染 locale el.table.emptyText「暂无数据」且透过加载遮罩可见；
             确实存在旧行的表格与成功空集提示/首条写、失败重试保持原展示 -->
        <template v-else-if="selectedType && list.length">
          <!-- min-h-0 flex-1 + height 100%：表格吃满剩余视口内部滚动（fill 链，与 ProTable 同款） -->
          <div class="min-h-0 flex-initial">
            <el-table ref="dataTable" :data="list" v-loading="listLoading" row-key="id" :row-class-name="rowClass" height="100%" @row-click="openDetail">
            <el-table-column prop="id" label="ID" width="90" />
            <!-- 状态列已移除（2026-10-28 走查）：软删行由整行灰态+操作列「恢复」承载，
                 活跃行整列横线是纯噪音 -->
            <!-- 动态列：schema 驱动（sensitive 原样显示——脱敏属日志侧语义） -->
            <el-table-column
              v-for="f in schema" :key="f.name" :label="f.name" :min-width="140" show-overflow-tooltip
            >
              <template #default="{ row }">{{ cellText(f, row as AlDataDoc) }}</template>
            </el-table-column>
            <el-table-column prop="version" label="v" width="60" align="center" />
            <el-table-column label="更新时间" width="170">
              <template #default="{ row }">{{ formatTime((row as AlDataDoc).updated_at) }}</template>
            </el-table-column>
            <el-table-column label="操作" width="160" fixed="right">
              <template #default="{ row }">
                <!-- .stop：行点击开详情抽屉，按钮动作不冒泡 -->
                <template v-if="(row as AlDataDoc).status === 'deleted'">
                  <el-button v-permission="'activelist:data:write'" link type="primary" size="small" :disabled="!schemaReady" @click.stop="onRestore(row as AlDataDoc)">恢复</el-button>
                </template>
                <template v-else>
                  <el-button v-if="!isDeprecated" v-permission="'activelist:data:write'" link type="primary" size="small" @click.stop="openEdit(row as AlDataDoc)">编辑</el-button>
                  <el-button v-permission="'activelist:data:write'" link type="danger" size="small" :disabled="!schemaReady" @click.stop="onDelete(row as AlDataDoc)">删除</el-button>
                </template>
              </template>
            </el-table-column>
          </el-table>
          </div>

        <!-- cursor 分页（无 total——「第 N 页」由页栈派生；空页 next_cursor=null=遍历终止） -->
        <div class="flex items-center justify-between mt-3">
          <span class="text-xs text-gray-400">第 {{ page }} 页 · 每页 {{ pageSize }} 条（无总数统计）</span>
          <div>
            <el-button size="small" :disabled="page <= 1 || listLoading" @click="goPrev">上一页</el-button>
            <el-button size="small" :disabled="!nextCursor || listLoading" @click="goNext">下一页</el-button>
          </div>
        </div>
        </template>
        <!-- 加载文字为普通可见元素（不依赖 v-loading 淡入——快速返回时短暂只画空白）；
             role=status 区域内文字即朗读内容，不另加 aria-label 重复 -->
        <div
          v-else-if="selectedType && listLoading"
          class="al-data-loading flex items-center justify-center"
          role="status"
          data-testid="al-data-loading"
        >
          <span class="text-sm text-gray-400">正在加载数据…</span>
        </div>
      </el-card>
    </div>

    <!-- 写入/编辑（schema 驱动表单——四类型） -->
    <el-dialog :close-on-click-modal="false" v-model="formVisible" :title="formIsCreate ? `写入「${selectedType}」` : `编辑 #${editing.id}`" width="560px">
      <el-alert v-if="!schemaReady" :title="typesError || '类型定义尚不可用，请重新读取后保存'" type="error" :closable="false" class="mb-4"><el-button size="small" @click="typesQuery.refetch()">重试</el-button></el-alert>
      <el-alert v-if="formError" :title="formError" type="error" show-icon class="mb-4" :closable="false" />
      <div v-if="!formIsCreate" class="text-xs text-gray-400 mb-2">编辑版本 v{{ editing.version }}</div>
      <el-form label-width="120px" class="max-h-[60vh] overflow-y-auto">
        <el-form-item v-for="f in schema" :key="f.name" :label="f.name" :required="f.required">
          <el-input-number v-if="f.type === 'int'" v-model="(formData[f.name] as number | undefined)" :controls="false" class="!w-48" />
          <el-input
            v-else-if="f.type === 'string'" v-model="(formData[f.name] as string | undefined)"
            :maxlength="f.max_chars || 255" show-word-limit clearable
          />
          <div v-else-if="!formIsCreate && f.type === 'string_list'" class="w-full">
            <div class="text-xs text-gray-400 mb-1">每个输入框为一项，保留空白、换行与分隔符；空框也算一项。</div>
            <div v-for="(_, index) in listItems(f)" :key="index" class="flex items-start gap-2 mb-2">
              <el-input
                v-model="(formData[f.name] as string[])[index]" type="textarea" :rows="2"
                :aria-label="`${f.name} 第 ${index + 1} 项`"
              />
              <el-button :aria-label="`删除 ${f.name} 第 ${index + 1} 项`" @click="(formData[f.name] as string[]).splice(index, 1)">删除项</el-button>
            </div>
            <div class="flex items-center gap-2">
              <span
                class="text-xs"
                :class="listItems(f).length > (f.max_list_items || 100) ? 'text-red-500' : 'text-gray-400'"
              >共 {{ listItems(f).length }} 项 / 上限 {{ f.max_list_items || 100 }}</span>
              <el-button :disabled="listItems(f).length >= (f.max_list_items || 100)" @click="addTextItem(f.name)">添加项</el-button>
            </div>
          </div>
          <template v-else>
            <el-input
              v-model="listText[f.name]" type="textarea" :rows="3" clearable
              :placeholder="f.type === 'int_list' ? '每行一个整数，逗号分隔亦可' : '每行一项，逗号/分号分隔亦可'"
            />
            <div v-if="(listText[f.name] ?? '').trim()" class="flex items-center gap-2 mt-1">
              <span
                class="text-xs"
                :class="parseListLines(listText[f.name]).length > (f.max_list_items || 100) ? 'text-red-500' : 'text-gray-400'"
              >共 {{ parseListLines(listText[f.name]).length }} 项 / 上限 {{ f.max_list_items || 100 }}</span>
              <el-button link type="primary" size="small" @click="dedupList(f.name)">去重</el-button>
            </div>
          </template>
        </el-form-item>
      </el-form>
      <template #footer>
        <el-button @click="formVisible = false">取消</el-button>
        <el-button type="primary" :loading="formSaving" :disabled="formConflict || !canWrite" @click="submitForm">{{ formIsCreate ? '写入' : '更新' }}</el-button>
      </template>
    </el-dialog>

    <!-- 导入（JSON 数组；网关上限 1 MiB） -->
    <el-dialog
      v-model="importVisible"
      :close-on-click-modal="false"
      :close-on-press-escape="!importBusy"
      :show-close="!importBusy"
      destroy-on-close
      title="导入数据（全量替换）"
      width="560px"
    >
      <el-alert
        title="导入为全量替换：将先清除该类型全部数据（含已删除行），再写入文件内容，不可撤销"
        type="warning" show-icon :closable="false" class="mb-4"
      />
      <el-alert v-if="importError || importFormatError" :title="importError || importFormatError" type="error" show-icon class="mb-4" :closable="false" />
      <el-alert v-if="!schemaReady" :title="typesError || '类型定义尚不可用，请重新读取后导入'" type="error" :closable="false" class="mb-4"><el-button size="small" @click="typesQuery.refetch()">重试</el-button></el-alert>
      <el-alert v-if="importResult" :title="importResult" type="success" show-icon class="mb-4" :closable="false" />
      <input type="file" accept=".json,application/json" class="mb-3" :disabled="importBusy" @change="onImportFile">
      <span v-if="importReading" class="ml-2 text-sm" role="status">正在读取文件…</span>
      <el-input
        :model-value="importText" type="textarea" :rows="8" :disabled="importBusy"
        placeholder='[{"id":"1","status":"active","data":{"name":"示例"}}]'
        @update:model-value="editImportText"
      />
      <div class="text-xs text-gray-400 mt-2">可粘贴 JSON 数组或选择文件。每行须包含正整数 ID 字符串，浏览器导入上限 1 MiB。导入空数组会清空数据。</div>
      <el-checkbox v-model="replaceConfirmed" class="mt-2" :disabled="!importReady">
        我已知晓导入会<span class="text-red-500 font-bold">清除「{{ importType }}」全部现有数据（含已删除行）</span>
      </el-checkbox>
      <template #footer>
        <el-button :disabled="importBusy || importType !== selectedType" @click="onExport">导出当前数据</el-button>
        <el-button :disabled="importBusy" @click="importVisible = false">关闭</el-button>
        <el-button type="danger" :loading="importBusy" :disabled="!importReady || !replaceConfirmed" @click="submitImport">导入（替换）</el-button>
      </template>
    </el-dialog>

    <!-- 行详情抽屉：动态 schema 全字段 + 系统字段；编辑/删除收进底部（废弃类型随只读隐藏编辑） -->
    <el-drawer v-model="detailVisible" :title="detailRow ? `数据详情 #${detailRow.id}` : '数据详情'" size="560px">
      <el-descriptions v-if="detailRow" :column="1" border size="small">
        <el-descriptions-item v-for="f in schema" :key="f.name" :label="f.name">
          {{ cellText(f, detailRow as AlDataDoc) }}
        </el-descriptions-item>
        <el-descriptions-item label="状态">
          <el-tag v-if="detailRow.status === 'deleted'" size="small" type="info">已删除</el-tag>
          <template v-else>正常</template>
        </el-descriptions-item>
        <el-descriptions-item label="版本">v{{ detailRow.version }}</el-descriptions-item>
        <el-descriptions-item label="创建人">{{ detailRow.created_by }}</el-descriptions-item>
        <el-descriptions-item label="更新人">{{ detailRow.updated_by }}</el-descriptions-item>
        <el-descriptions-item label="创建时间">{{ formatTime(detailRow.created_at) }}</el-descriptions-item>
        <el-descriptions-item label="更新时间">{{ formatTime(detailRow.updated_at) }}</el-descriptions-item>
      </el-descriptions>
      <template v-if="detailRow" #footer>
        <el-button @click="detailVisible = false">关闭</el-button>
        <template v-if="detailRow.status === 'deleted'">
          <el-button v-permission="'activelist:data:write'" type="primary" :disabled="!schemaReady" @click="detailVisible = false; onRestore(detailRow as AlDataDoc)">恢复</el-button>
        </template>
        <template v-else>
          <el-button
            v-if="!isDeprecated" v-permission="'activelist:data:write'"
            type="primary" @click="detailVisible = false; openEdit(detailRow as AlDataDoc)"
          >编辑</el-button>
          <el-button v-permission="'activelist:data:write'" type="danger" :disabled="!schemaReady" @click="detailVisible = false; onDelete(detailRow as AlDataDoc)">删除</el-button>
        </template>
      </template>
    </el-drawer>
  </div>
</template>

<style scoped>
/* 行可点开详情抽屉；软删行灰态 */
:deep(.al-data-row) {
  cursor: pointer;
}
:deep(.al-row-deleted) {
  cursor: pointer;
  opacity: 0.55;
}

/* 双栏骨架（dict-pane 同款）：两卡各自弹性列、卡体弹性化、内滚 */
.al-pane {
  display: flex;
  flex-direction: column;
  min-height: 0;
  overflow: hidden;
}
.al-pane--left {
  flex: none;
}
.al-pane--right {
  flex: 1;
}
.al-pane :deep(.el-card__body) {
  display: flex;
  flex: 1;
  flex-direction: column;
  min-height: 0;
}

/* 左栏类型清单：分组标题/清单项（点选/键盘切换）/选中态/元信息。
   分组与类型项为原生 button（键盘可达）——先做按钮形态归零（同特异性、
   置于 hover/选中态规则之前，后者照常覆盖背景）。 */
.al-type-select {
  display: none; /* 桌面两栏不显示；窄屏（≤767）收纳为选择器 */
}
.al-type-group--toggle,
.al-type-item {
  border: 0;
  background: transparent;
  width: 100%;
  font-family: inherit;
  text-align: left;
}
.al-type-group--toggle:focus-visible,
.al-type-item:focus-visible {
  outline: 2px solid var(--el-color-primary);
  outline-offset: -2px;
}
.al-type-list {
  flex: 1;
  min-height: 0;
  overflow-y: auto;
}
.al-data-loading {
  min-height: 160px;
}
.al-type-group {
  padding: 2px 4px;
  font-size: 12px;
  color: var(--el-text-color-secondary);
}
.al-type-group--toggle {
  display: flex;
  gap: 6px;
  align-items: center;
  justify-content: space-between;
  padding: 4px 6px;
  border-radius: 4px;
  cursor: pointer;
  font-weight: 600;
  color: var(--el-text-color-primary);
}
.al-type-group--toggle:hover {
  background: var(--el-fill-color-light);
}
.al-type-chevron {
  transition: transform 160ms ease;
  color: var(--el-text-color-secondary);
}
.al-type-chevron.open {
  transform: rotate(180deg);
}
.al-type-item {
  display: flex;
  gap: 8px;
  align-items: center;
  justify-content: space-between;
  padding: 6px 8px;
  border-radius: 4px;
  cursor: pointer;
  font-size: 13px;
}
.al-type-item:hover {
  background: var(--el-fill-color-light);
}
.al-type-item--active,
.al-type-item--active:hover {
  background: var(--el-color-primary-light-9);
}
.al-type-item--active .al-type-name {
  color: var(--el-color-primary);
  font-weight: 600;
}
.al-type-name {
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}
.al-type-meta {
  flex: none;
  font-size: 12px;
  color: var(--el-text-color-secondary);
}

/* 窄屏（≤767，Layout 移动端同断点）：双栏改纵向——类型侧栏收纳为选择器，
   数据区与卡头主动作吃满行宽；选择器与桌面类型项写同一 selectedType（同
   watch/fetchPage 通道，不新增读取面）。 */
@media (width <= 767px) {
  .al-columns {
    flex-direction: column;
  }
  .al-pane--left {
    width: auto;
  }
  .al-type-search,
  .al-type-list {
    display: none;
  }
  .al-type-select {
    display: block;
    width: 100%;
  }
}
</style>
