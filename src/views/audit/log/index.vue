<script setup lang="ts">
/**
 * 审计日志（P4-W5——audit_log 菜单页，audit:read；纯查询页无写操作）
 *
 * - 搜索四维：工号（含软删用户——历史审计可查 D2-27）/path/时间范围（YYYY-MM-DD
 *   服务端严格解析，start>end 由后端 400 显式提示）
 * - offset 分页（ProTable）；行展开显 request_body/user_agent（审计溯源载荷）
 * - P4-8 对账/指标极简查询页：后端本体未开工（穿插池件），本页不含——随本体批交付
 * - 2026-12-02 读取作用域批：主日志表接 ProTable readScope（会话代次经既有代次观察镜像
 *   响应式+主体+权限+当前过滤；换代补读发出前现查激活/当前路由/会话/路由可达（无 route:
 *   码族降级放行），失效置 stale 恢复恰补一次，过滤仍走防抖即时生效口径）
 */
import { apiReadError } from '@/utils/apiError'
import { formatDateTime } from '@/utils/datetime'
import { computed, nextTick, onActivated, onDeactivated, onMounted, onScopeDispose, onUnmounted, reactive, ref, watch } from 'vue'
import { useRoute } from 'vue-router'
import { ElMessage, ElAlert, ElButton, ElCard, ElDatePicker, ElDescriptions, ElDescriptionsItem, ElDrawer, ElInput, ElOption, ElPagination, ElSelect, ElTabPane, ElTable, ElTableColumn, ElTabs, ElTag, ElRadioButton, ElRadioGroup} from 'element-plus'
import ProTable from '@/components/ProTable/index.vue'
import UserNameText from '@/components/UserNameText/index.vue'
import type { ProTableColumn } from '@/components/ProTable/types'
import { listAuditLogsApi, type AuditLogRow, listPanicsApi, reconcileAuditApi, type PanicRow } from '@/api/audit'
import FilterBar from '@/components/FilterBar/index.vue'
import { useAutoFilterRun, useDatePresetRange, useTableFit } from '@vea/hooks'
import { isLoggedIn } from '@/common/auth'
import { getSessionGeneration, onSessionGenerationChange } from '@/common/auth/tokenStorage'
import { checkRoutePermission } from '@/router/routePermission'
import { useUserStore } from '@/store/modules/user'

// keep-alive 契约：name=动态路由名（菜单 code audit_log，组件路径 audit/log/index）
defineOptions({ name: 'audit_log_page' })

const tableRef = ref<InstanceType<typeof ProTable>>()
const search = reactive({ employee_no: '', path: '', method: [] as string[], range: [] as string[] })
// 日期快捷段（2026-10-29 统一形态批）：preset 选择/重置驱动 search.range
const datePreset = useDatePresetRange()
const presetValue = datePreset.preset
const applyPreset = datePreset.apply
watch(datePreset.range, (r) => { search.range = (r ?? []) as string[] })

// 读取作用域（ticket 列表同款）：会话代次+主体+有效权限+当前过滤——任一维度变化即换范围，
// ProTable 据此隔离等待/失败与旧数据；迟到回包不落新范围（契约见 ProTable/readScope.test.ts）。
// 过滤抽 computed 与 fetcher 同源（条件即作用域的一部分）。会话代次非反应式，且存在绕过
// resetState 的 clearTokens 直调（请求层 401 终态兜底，Pinia 未初始化分支仅清 token）——
// 挂载型 UI 按既有接缝 onSessionGenerationChange 镜像为响应式（onScopeDispose 退订），
// 代次切换即失效旧读、不误发无会话请求。
const userStore = useUserStore()
const route = useRoute()
const permissionScope = computed(() => JSON.stringify([userStore.profile?.id, userStore.permissions]))
const sessionGeneration = ref(getSessionGeneration())
const stopGenerationWatch = onSessionGenerationChange(() => { sessionGeneration.value = getSessionGeneration() })
onScopeDispose(stopGenerationWatch)
const filters = computed(() => ({
  ...(search.employee_no ? { employee_no: search.employee_no.trim() } : {}),
  ...(search.path ? { path: search.path.trim() } : {}),
  ...(search.method.length ? { method: search.method.join(',') } : {}),
  ...(search.range?.[0] ? { start: String(search.range[0]) } : {}),
  ...(search.range?.[1] ? { end: String(search.range[1]) } : {}),
}))
const readScope = computed(() => JSON.stringify([sessionGeneration.value, userStore.profile?.id, userStore.permissions, filters.value]))
// 主动补读发出前现查：页激活、当前路由、会话仍有效（clearTokens 直调可留旧 profile，凭
// isLoggedIn 判断）与路由可达（checkRoutePermission：无 route: 码族降级放行）。任一失效
// 不发出、保持 stale 留待恢复恰补一次；筛选/重置等既有用户入口不设门。排读成功即消 stale
// 并置 pending——同一调度批次只发一次，排队到发出间隙失效则置回 stale。
let auditPageActive = false
let logsScopeStale = false
let logsProactiveReadPending = false
let logsPendingReadScope = ''
let logsCoveredScope = ''
let logsScopeAtFilterEdit = ''
function canProactiveRead(): boolean {
  return auditPageActive
    && route.path === '/audit'
    && isLoggedIn()
    && checkRoutePermission({ path: '/audit' }, userStore.permissions).allow
}
// 去重只作用于同一段实际作用域：作用域一变即清 covered——重入同值作用域必须重读
//（ProTable 每次真实作用域变化都同步清上次读数）。记录筛选变更时的会话及有效作用域，
// 过时防抖不得以新账号借发（页面内最小调度，不改共享 hook）
watch(readScope, () => { logsCoveredScope = '' })
watch(search, () => { logsScopeAtFilterEdit = readScope.value })
// 页面排程读统一出口（换代 watcher / 激活重放 / 重置）：排队记快照作用域，发出前现查
// canProactiveRead()——排队到发出间隙的离台/撤权/清会话不发出，置 stale 留待恢复恰补
// 一次；排队后作用域已变则让位。同快照重复排程合并为一次；发出成功记 covered 作用域
// ——防抖到点同范围让位（合并重置显式读的防抖回声）。
function scheduleLogsRead(queuedScope: string): void {
  if (logsProactiveReadPending && logsPendingReadScope === queuedScope) return
  logsProactiveReadPending = true
  logsPendingReadScope = queuedScope
  logsScopeStale = false
  void nextTick(() => {
    logsProactiveReadPending = false
    if (!canProactiveRead()) { logsScopeStale = true; return }
    if (readScope.value !== queuedScope) return
    logsCoveredScope = queuedScope
    tableRef.value?.refresh({ resetPage: true })
  })
}
// 主体/权限换代补读：默认 pre flush 把 resetState/loadSession 同 tick 的 profile+permissions
// 双写合并为一轮恰一次；经排程出口发出（现查 + 快照让位 + 单批合并）。筛选变化仍走下方
// 防抖即时生效口径。
watch(permissionScope, () => {
  if (!canProactiveRead()) { logsScopeStale = true; return }
  scheduleLogsRead(readScope.value)
})

// 筛选即时生效（筛选栏配方触发口径：全部控件变更即查，文本防抖 300ms 收敛）。防抖到点
// 现查：离台/失效不后台发读（置 stale，恢复激活按有效条件恰补一次）；显式排程读已覆盖
// 同一作用域时让位（合并重置显式读的防抖回声，见 logsCoveredScope）
useAutoFilterRun(
  () => ({ ...search, range: search.range }),
  () => {
    if (!canProactiveRead()) { logsScopeStale = true; return }
    if (readScope.value !== logsScopeAtFilterEdit) return // 会话/作用域已变的过时防抖：不以新账号借发
    if (readScope.value === logsCoveredScope) return
    logsCoveredScope = readScope.value
    tableRef.value?.refresh({ resetPage: true })
  },
)

function onReset() {
  search.employee_no = ''
  search.path = ''
  search.method = []
  search.range = []
  datePreset.reset()
  // 同 tick 清了过滤（作用域入参）——经排程出口延至 nextTick：发出前现查，排队后离页/
  // 失效不后台发读（恢复激活恰补一次），作用域已变让位
  scheduleLogsRead(readScope.value)
}

function fetcher(params: { page: number; page_size: number }) {
  return listAuditLogsApi({ ...params, ...filters.value })
}

const columns: ProTableColumn[] = [
  { prop: 'id', label: 'ID', width: 90 },
  // 操作人快照（000044）：人名(工号)，存量行无快照降级 username（登录账号名）
  { prop: 'username', label: '操作人', width: 150, slot: 'operator' },
  { prop: 'method', label: '方法', width: 70, align: 'center' },
  { prop: 'path', label: '路径', minWidth: 220 },
  { prop: 'status_code', label: '状态', width: 80, align: 'center', slot: 'status' },
  { prop: 'duration', label: '耗时(ms)', width: 90, align: 'right' },
  { prop: 'ip', label: 'IP', width: 130 },
  { prop: 'request_id', label: 'request_id', width: 200 },
  { prop: 'created_at', label: '时间', width: 170, slot: 'time' },
  { prop: 'actions', label: '操作', width: 80, fixed: 'right', slot: 'actions', wrap: true },
]

function statusTag(code: number): 'success' | 'danger' | 'warning' {
  if (code < 300) return 'success'
  if (code < 500) return 'warning'
  return 'danger'
}

function formatTime(iso?: string): string {
  if (!iso) return '—'
  return formatDateTime(iso)
}

const payloadVisible = ref(false)
const payloadRow = ref<AuditLogRow | null>(null)

function openPayload(row: AuditLogRow) {
  payloadRow.value = row
  payloadVisible.value = true
}

/** 展开区载荷（request_body 可能较大——审计溯源） */
function prettyBody(row: AuditLogRow): string {
  if (!row.request_body) return '（无 body）'
  try {
    return JSON.stringify(JSON.parse(row.request_body), null, 2)
  } catch {
    return row.request_body
  }
}

/** 一键复制请求报文（格式化 JSON；空报文提示） */
async function copyRequestBody() {
  if (!payloadRow.value) return
  const text = prettyBody(payloadRow.value)
  if (!text || text === '（无 body）') {
    ElMessage.info('该请求无报文（GET 类或空 body）')
    return
  }
  try {
    await navigator.clipboard.writeText(text)
    ElMessage.success('已复制请求报文')
  } catch {
    ElMessage.error('复制失败（浏览器剪贴板权限）')
  }
}

// ─── P4-8：panic 聚合 + 路由对账 ───
const activeTab = ref('logs')
const panics = ref<PanicRow[]>([])
const panicsLoading = ref(false)
const panicsTotal = ref<number | null>(null)
const panicsPage = ref(1)
watch(activeTab, (t) => { if (t === 'panics' && !panics.value.length) fetchPanics() })

const panicsError = ref('')
let panicsSeq = 0
let panicsPaused = false
function pausePanics() { panicsPaused = true; panicsSeq++; panicsLoading.value = false }
onActivated(() => {
  auditPageActive = true
  if (panicsPaused && activeTab.value === 'panics') void fetchPanics()
  panicsPaused = false
  if (logsScopeStale) {
    scheduleLogsRead(readScope.value)
  }
})
onDeactivated(() => {
  pausePanics()
  auditPageActive = false
})
onScopeDispose(pausePanics)
// 首次正常挂载不走 keep-alive activate（AppView :include 由 post watch 后置，mounted=1/activated=0）
// ——active 与真实挂载/销毁同步维护：挂载即 active，实际销毁（unmount/scope dispose，含同路径
// 轮换）即 inactive 并作废未发排程读；KeepAlive 的 activate/deactivate 仍保留
onMounted(() => { auditPageActive = true })
onUnmounted(() => { auditPageActive = false })
onScopeDispose(() => { auditPageActive = false })
async function fetchPanics(p = panicsPage.value) {
  const seq = ++panicsSeq
  panicsPage.value = p
  panics.value = []
  panicsError.value = ''
  panicsLoading.value = true
  try {
    const data = await listPanicsApi(p, 20)
    if (seq !== panicsSeq) return
    panics.value = data.list ?? []
    panicsTotal.value = data.total
    panicsPage.value = data.page
  } catch (err) {
    if (seq === panicsSeq) panicsError.value = apiReadError(err)
  } finally {
    if (seq === panicsSeq) panicsLoading.value = false
  }
}

const reconcileGaps = ref<string[]>([])
const reconcileLoading = ref(false)
const reconcileAt = ref('')

async function runReconcile() {
  reconcileLoading.value = true
  try {
    const data = await reconcileAuditApi()
    reconcileGaps.value = data.gaps ?? []
    reconcileAt.value = data.checked_at
  } finally {
    reconcileLoading.value = false
  }
}

const panicsTable = ref()
useTableFit(panicsTable, () => panics.value)

// panic 详情抽屉（聚合行点「详情」——stack 为该指纹最近一次的完整恢复栈）
const panicDrawer = ref(false)
const panicDetail = ref<PanicRow | null>(null)
function openPanicDetail(row: PanicRow) {
  panicDetail.value = row
  panicDrawer.value = true
}
async function copyPanicStack() {
  if (!panicDetail.value?.stack) return
  try {
    await navigator.clipboard.writeText(panicDetail.value.stack)
    ElMessage.success('已复制恢复栈')
  } catch {
    ElMessage.error('复制失败（浏览器剪贴板权限）')
  }
}
</script>

<template>
  <div class="fill-page p-4">
    <el-tabs v-model="activeTab" class="fill-tabs">
      <el-tab-pane label="审计日志" name="logs">
    <el-card shadow="never">
      <ProTable ref="tableRef" :columns="columns" :fetcher="fetcher" :read-scope="readScope" fill>
        <template #search>
          <FilterBar :visible="4">
            <!-- placeholder 式+日期快捷段（2026-10-29 统一形态批：label 式/常驻 daterange 双漂移整改） -->
            <div>
              <el-input v-model="search.employee_no" placeholder="工号，如 E000001" clearable class="!w-[160px]" title="可查已删除用户的审计记录" />
            </div>
            <div>
              <el-select v-model="search.method" multiple collapse-tags placeholder="全部方法" clearable class="!w-[150px]" data-testid="audit-method-filter">
                <el-option v-for="m in ['GET', 'POST', 'PUT', 'DELETE', 'PATCH']" :key="m" :label="m" :value="m" />
              </el-select>
            </div>
            <div>
              <el-input v-model="search.path" placeholder="路径，如 /api/v1/users" clearable class="!w-[190px]" />
            </div>
            <div>
              <el-radio-group
                :model-value="presetValue" size="small"
                @update:model-value="(v: string | number | boolean | undefined) => applyPreset(v)"
              >
                <el-radio-button value="">全部</el-radio-button>
                <el-radio-button value="7d">近 7 天</el-radio-button>
                <el-radio-button value="30d">近 30 天</el-radio-button>
                <el-radio-button value="custom">自定义</el-radio-button>
              </el-radio-group>
              <el-date-picker
                v-if="presetValue === 'custom'"
                :model-value="search.range" type="daterange" value-format="YYYY-MM-DD" format="MM-DD"
                start-placeholder="起" end-placeholder="止" class="audit-daterange !flex-none"
                :style="{ '--el-date-editor-width': '210px' }"
                @update:model-value="(v: [string, string] | null) => { search.range = (v ?? []) as string[] }"
              />
            </div>
            <div class="ml-auto !mr-0" data-ignore>
              <el-button @click="onReset">重置</el-button>
            </div>
          </FilterBar>
        </template>

        <template #operator="{ row }">
          <UserNameText
            :name="(row as AuditLogRow).real_name"
            :no="(row as AuditLogRow).employee_no"
            :fallback="(row as AuditLogRow).username"
          />
        </template>
        <template #status="{ row }">
          <el-tag :type="statusTag((row as AuditLogRow).status_code)" size="small">
            {{ (row as AuditLogRow).status_code }}
          </el-tag>
        </template>
        <template #time="{ row }">{{ formatTime((row as AuditLogRow).created_at) }}</template>
        <template #actions="{ row }">
          <el-button link type="primary" size="small" @click="openPayload(row as AuditLogRow)">详情</el-button>
        </template>
      </ProTable>
    </el-card>
      </el-tab-pane>

      <!-- P4-8 panic 聚合：紧凑卡+max-height 魔数形态历经走查后（2026-10-30）被治理
           批点名为视口锁定违例（100vh-325px 不随侧栏折叠/视口自愈）——改标准 fill 列表
           面板：卡拉伸/表内滚/分页钉底，与同页主日志 tab（ProTable fill）同款 -->
      <el-tab-pane label="Panic 聚合" name="panics">
        <el-card shadow="never" class="panics-card">
          <el-alert v-if="panicsError" :title="panicsError" type="error" :closable="false"><el-button size="small" @click="fetchPanics()">重试</el-button></el-alert>
          <div class="min-h-0 flex-1">
            <el-table ref="panicsTable" :data="panics" v-loading="panicsLoading" row-key="id" height="100%">
              <template #empty><span v-if="!panicsLoading && !panicsError">暂无聚合记录</span></template>
              <el-table-column prop="count" label="次数" width="80" align="center" />
              <el-table-column prop="path" label="路径" min-width="200" />
              <el-table-column prop="message" label="消息" min-width="260" show-overflow-tooltip />
              <el-table-column prop="last_at" label="最近发生" width="170">
                <template #default="{ row }">{{ formatTime((row as { last_at: string }).last_at) }}</template>
              </el-table-column>
              <el-table-column label="操作" width="80" fixed="right">
                <template #default="{ row }">
                  <el-button link type="primary" size="small" @click="openPanicDetail(row as PanicRow)">详情</el-button>
                </template>
              </el-table-column>
            </el-table>
          </div>
          <div class="mt-3 flex flex-none items-center justify-between">
            <span v-if="panicsTotal !== null && !panicsError" class="text-xs text-gray-400">共 {{ panicsTotal }} 个聚合指纹</span>
            <el-pagination
              v-if="panicsTotal !== null"
              :total="panicsTotal"
              :current-page="panicsPage"
              :page-size="20"
              layout="prev, pager, next"
              @current-change="(p: number) => fetchPanics(p)"
            />
          </div>
        </el-card>
      </el-tab-pane>

      <!-- P4-8 路由对账 -->
      <el-tab-pane label="路由对账" name="reconcile">
        <el-card shadow="never">
          <template #header>
            <div class="flex items-center justify-between">
              <span class="font-semibold">路由 ↔ menu_apis 双向对账</span>
              <el-button size="small" :loading="reconcileLoading" @click="runReconcile">立即对账</el-button>
            </div>
          </template>
          <!-- 审计修复（2026-09-30 P2）：未执行不显示通过态（三态：未执行/通过/缺口） -->
          <el-alert v-if="!reconcileAt" type="info" title="尚未执行——点击「立即对账」"
            show-icon :closable="false" class="mb-3" />
          <el-alert v-else
            :type="reconcileGaps.length ? 'error' : 'success'"
            :title="reconcileGaps.length ? `发现 ${reconcileGaps.length} 项缺口` : '对账通过：无缺口'"
            :description="`检查时间：${reconcileAt}`"
            show-icon :closable="false" class="mb-3"
          />
          <pre v-if="reconcileGaps.length" class="text-xs whitespace-pre-wrap bg-gray-50 dark:bg-gray-800 p-3 rounded max-h-[420px] overflow-auto">{{ reconcileGaps.join('\n') }}</pre>
        </el-card>
      </el-tab-pane>
    </el-tabs>

    <!-- 审计载荷（request_body JSON 美化——溯源） -->
    <!-- 请求详情：右侧抽屉（看报文时保留列表上下文——2026-10-28 走查批由居中弹窗改）
         + 一键复制报文（格式化 JSON） -->
    <el-drawer v-model="payloadVisible" :title="`#${payloadRow?.id ?? ''} 请求详情`" size="620px">
      <template #header>
        <div class="flex items-center gap-2">
          <span class="font-semibold">#{{ payloadRow?.id ?? '' }} 请求详情</span>
          <el-button link type="primary" size="small" data-testid="audit-copy-body" @click="copyRequestBody">复制报文</el-button>
        </div>
      </template>
      <el-descriptions v-if="payloadRow" :column="2" border size="small">
        <el-descriptions-item label="操作人">{{ payloadRow.username || '—' }}</el-descriptions-item>
        <el-descriptions-item label="时间">{{ formatTime(payloadRow.created_at) }}</el-descriptions-item>
        <el-descriptions-item label="方法">{{ payloadRow.method }}</el-descriptions-item>
        <el-descriptions-item label="状态码">
          <el-tag :type="statusTag(payloadRow.status_code)" size="small">{{ payloadRow.status_code }}</el-tag>
        </el-descriptions-item>
        <el-descriptions-item label="路径" :span="2">{{ payloadRow.path }}</el-descriptions-item>
        <el-descriptions-item label="耗时">{{ payloadRow.duration }} ms</el-descriptions-item>
        <el-descriptions-item label="IP">{{ payloadRow.ip || '—' }}</el-descriptions-item>
        <el-descriptions-item label="request_id" :span="2">{{ payloadRow.request_id || '—' }}</el-descriptions-item>
        <el-descriptions-item label="User-Agent" :span="2">{{ payloadRow.user_agent || '—' }}</el-descriptions-item>
        <el-descriptions-item label="请求体" :span="2">
          <pre class="whitespace-pre-wrap text-xs bg-gray-50 dark:bg-gray-800 p-3 rounded max-h-[280px] overflow-auto m-0">{{ prettyBody(payloadRow) }}</pre>
        </el-descriptions-item>
      </el-descriptions>
    </el-drawer>

    <!-- panic 详情抽屉（聚合行「详情」——恢复栈为该指纹最近一次）；panic-drawer 收紧
         body 上下内边距（EP 默认 20px 上下各留一大截——2026-10-30 走查反馈） -->
    <el-drawer v-model="panicDrawer" size="620px" class="panic-drawer">
      <template #header>
        <span class="font-semibold">Panic #{{ panicDetail?.id ?? '' }} 详情</span>
      </template>
      <!-- 恢复栈独立于 descriptions 做弹性区块（flex-1 吃满抽屉剩余高度）：全屏高+
           栈面板撑满下部，短内容无死空白、长内容抽屉内滚动——fit-content（悬空）与
           默认（底部大空白）两形态的合并解（2026-10-30 三轮走查拍板） -->
      <el-descriptions v-if="panicDetail" :column="2" border size="small">
        <el-descriptions-item label="消息" :span="2">
          <span class="text-[var(--el-color-danger)] font-medium">{{ panicDetail.message }}</span>
        </el-descriptions-item>
        <el-descriptions-item label="路径" :span="2">{{ panicDetail.path }}</el-descriptions-item>
        <el-descriptions-item label="次数">{{ panicDetail.count }}</el-descriptions-item>
        <el-descriptions-item label="最近发生">{{ formatTime(panicDetail.last_at) }}</el-descriptions-item>
        <el-descriptions-item label="首次发生" :span="2">{{ panicDetail.first_at ? formatTime(panicDetail.first_at) : '—' }}</el-descriptions-item>
      </el-descriptions>
      <div v-if="panicDetail" class="flex flex-col flex-1 min-h-0 mt-3">
        <div class="flex items-center gap-2 mb-1">
          <span class="text-sm font-medium">恢复栈</span>
          <span class="text-xs text-gray-400">（最近一次）recovery 中间件捕获 · debug.Stack()</span>
          <!-- 复制钉栈标题行右缘（所有者拍板：随栈区走比挂抽屉头语义更顺，名即「复制」） -->
          <el-button
            link type="primary" size="small" class="!ml-auto"
            data-testid="audit-copy-stack" :disabled="!panicDetail.stack" @click="copyPanicStack"
          >复制</el-button>
        </div>
        <!-- pre-wrap+break-all：长路径帧就地折行，横向只差一点的微滚动条不出现 -->
        <pre
          class="whitespace-pre-wrap break-all text-xs bg-gray-50 dark:bg-gray-800 p-3 rounded overflow-y-auto m-0 font-mono"
          :class="panicDetail.stack ? 'flex-1 min-h-0' : ''"
        >{{ panicDetail.stack || '（无栈记录）' }}</pre>
      </div>
    </el-drawer>
  </div>
</template>

<!-- 抽屉 teleport 到 body，scoped 不可达——全局窄名空间 .panic-drawer 仅此一处使用。
     header margin-bottom EP 默认 32px（标题→表格 44px 的主凶）收到 10px；抽屉保持
     EP 默认全视口高（fit-content 悬空已否——2026-10-30 三轮），body 转 flex 列让
     恢复栈区块吃满剩余高度（消底部死空白，见模板内注释） -->
<style>
/* panics 卡：标准 fill 链——卡体 flex 列，表格区 flex:1 内滚（height=100% 解析到定高），
   分页 flex-none 钉底；EP 内 body scoped 管不到，:deep 打通 */
.panics-card :deep(.el-card__body) {
  display: flex;
  flex-direction: column;
  min-height: 0;
}

.panic-drawer .el-drawer__header {
  margin-bottom: 10px;
  padding: 16px 20px 0;
}

.panic-drawer .el-drawer__body {
  display: flex;
  flex-direction: column;
  padding: 10px 20px 14px;
}
</style>
