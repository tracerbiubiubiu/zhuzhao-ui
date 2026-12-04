<script setup lang="ts">
/**
 * 工单列表（P4-W4；2026-10-08 筛选与导航批；第18项已应用筛选切片）
 *
 * - 搜索严格按端点（无假搜索项）：type_code/status/priority/assignee=me/created_by=me/
 *   keyword/created_from~to——priority 存量即支持，keyword/时间/created_by 为 2026-10-08
 *   后端同补参数（keyword=标题 ILIKE 子串，纯数字 OR 工单 ID；时间=YYYY-MM-DD UTC 切日）
 * - 筛选草稿/已应用两态：编辑输入只落 search 草稿，「应用筛选」/回车才写入 appliedFilters
 *   并重查——分页、导出、统计与列表读数（ProTable readScope）共用同一份已应用条件
 * - 详情入口=标题链接（ticket:read 权限判定，无权限降级纯文本），点击记下筛选/页码/滚动
 *   焦点，从详情沿应用内列表历史返回时恢复；readScope 隔离换条件后的失败/等待与旧数据
 * - 详情路由 → 静态路由 /tickets/:id（§3.2④；发起页/详情页均菜单外静态路由）
 * - 新建入口（ticket:create）→ /tickets/new（发起表单页=form-create 渲染器）
 * - 批量添加标签（第18项 U03/U8 切片）：选择列（≤50 票/批）+工具条动作+逐票回执弹窗，
 *   复用 addTicketTagsApi 串行逐票追加；仅重试失败项，403/404 同形通用反馈；
 *   应用筛选/账号权限/会话换代即清选择并停发未发项（草稿输入不清，翻页保留所选）
 */
import { formatDateTime } from '@/utils/datetime'
import { computed, nextTick, onActivated, onDeactivated, onUnmounted, reactive, ref, watch } from 'vue'
import {
  ElAlert, ElButton, ElCard, ElCheckbox, ElDialog, ElDrawer, ElDatePicker, ElInput,
  ElOption, ElSelect, ElTag, ElRadioButton, ElRadioGroup} from 'element-plus'
import { ElMessage } from 'element-plus'
import { RouterLink, useRoute, useRouter } from 'vue-router'
import { useQuery } from '@tanstack/vue-query'
import { useDatePresetRange} from '@vea/hooks'
import { useMediaQuery } from '@vueuse/core'
import FilterBar from '@/components/FilterBar/index.vue'
import ProTable from '@/components/ProTable/index.vue'
import UserNameText from '@/components/UserNameText/index.vue'
import type { ProTableColumn } from '@/components/ProTable/types'
import { addTicketTagsApi, getTicketStatsApi, type TicketStatsGroup, exportTicketsApi, listTicketTypesApi, listTicketsApi, STATUS_LABEL, TICKET_STATUSES } from '@/api/ticket'
import { apiReadError } from '@/utils/apiError'
import { usePermission } from '@/common/auth'
import { getSessionGeneration, onSessionGenerationChange } from '@/common/auth/tokenStorage'
import { useUserStore } from '@/store/modules/user'
import { bulkTagLimit, useBulkTags } from './bulkTags'
import { PRIORITY_LABELS } from '../priority'

// keep-alive 契约：name=动态路由名（菜单 code ticket_list，组件路径 ticket/list/index）
defineOptions({ name: 'ticket_list' })

const router = useRouter()
const route = useRoute()
const { hasPerm, hasRoute } = usePermission()
const userStore = useUserStore()
const tableRef = ref<InstanceType<typeof ProTable>>()
const canReadDetails = computed(() => hasPerm('ticket:read'))

// 窄视口退让填充链（视口 <768 CSS px，含浏览器缩放折算——390 窗口原生 125% 实测
// 312 CSS px 时筛选/工具条/分页吃满定高，表格区被压到 0~3px，标题行虽持键盘焦点
// 却不可见不可命中）：本页回到文档流整页滚动、表格自然高；≥768 保持
// 「页面不动、表格内滚、分页钉底」的 fill 原契约不变
const isNarrowViewport = useMediaQuery('(max-width: 767.98px)')

// 批量添加标签（第18项）：composable 管选中/串行发送/逐票回执；
// 权限门沿用本模块路由权限的真实现有表示（hasRoute），不猜行级后端能力
const canTagTickets = computed(() => hasRoute('/tickets'))
const bulk = useBulkTags({
  addTags: addTicketTagsApi,
  session: getSessionGeneration,
  allowed: () => canTagTickets.value,
})
const bulkVisible = ref(false)
const bulkLabel = ref('')
const bulkStateLabels = { pending: '等待发送', sending: '发送中', succeeded: '成功', failed: '失败', rejected: '失败（不可重试）', unavailable: '不可用', unsent: '未发送' }
const hasBulkErrors = computed(() => bulk.rows.value.some(row => row.state === 'failed'))
function closeBulk() {
  if (bulk.running.value) bulk.cancel()
  else bulkVisible.value = false
}
function openBulk() {
  bulkLabel.value = ''
  bulkVisible.value = true
}
function resetBulk() {
  bulk.reset()
  bulkVisible.value = false
}
watch(canTagTickets, (allowed) => { if (!allowed) resetBulk() }, { flush: 'sync' })
// 会话拆除（登出/401 终态/守卫失败）同步清批量批次——不依赖 keep-alive 激活时机；
// 卸载退订（与风险报表同款接缝）。permissionScope 与已应用条件处理保持原有路径
const stopSessionWatch = onSessionGenerationChange(resetBulk)
onUnmounted(() => { stopSessionWatch() })

// 详情返回恢复（列表与详情返回切片）：点击标题时记下来源条件、滚动与焦点靶点；
// keep-alive 激活且路由历史确为「列表 → 本详情」才恢复，其余（深链/换页签）按新读取走
let listSession = getSessionGeneration()
let detailOrigin: { id: string; path: string; scrollTop: number } | undefined

function tableScrollContainer() {
  return (tableRef.value?.$el as HTMLElement | undefined)
    ?.querySelector<HTMLElement>('.el-table__body-wrapper .el-scrollbar__wrap')
}

function rememberDetailSource(event: MouseEvent, id: string) {
  if (event.ctrlKey || event.metaKey || event.altKey || event.shiftKey || event.button !== 0) return
  detailOrigin = { id, path: route.fullPath, scrollTop: tableScrollContainer()?.scrollTop ?? 0 }
}

async function restoreDetailSource(id: string, scrollTop: number) {
  await nextTick()
  const scrollContainer = tableScrollContainer()
  if (scrollContainer) scrollContainer.scrollTop = scrollTop
  const links = (tableRef.value?.$el as HTMLElement | undefined)
    ?.querySelectorAll<HTMLAnchorElement>('[data-ticket-title-id]')
  // fill 态由内滚容器对位（preventScroll 防跳动）；退让态无内滚，交浏览器把焦点行滚入视口
  Array.from(links ?? []).find(link => link.dataset.ticketTitleId === id)
    ?.focus({ preventScroll: !isNarrowViewport.value })
}

const typesQuery = useQuery({ queryKey: ['ticket', 'types'], queryFn: listTicketTypesApi })

const search = reactive({
  keyword: '',
  type_code: '',
  status: '',
  excludeStatuses: '',
  priority: '' as '' | number,
  mineHandle: false, // assignee=me（仅字面量 me，后端解析为当前用户）
  mineCreated: false, // created_by=me
  tag: '', // 标签（S10 B10-2——精确匹配）
})

// URL 参数预填（首页统计卡/外部入口跳转——FE4 配套基础设施）：白名单键，非法值忽略。
// 状态三种模式互斥，首页/角标各自兑现其服务端统计口径。
function applyRouteFilters(): boolean {
  const q = route.query
  // 普通无 query 页签仍保留用户筛选；显式深链每次激活都重新兑现其筛选口径。
  // AppView 按 fullPath 缓存，手动改筛选后再次点同一首页卡会复用该实例。
  if (!['status', 'statuses', 'exclude_statuses', 'assignee', 'created_by', 'keyword', 'type_code', 'tag'].some((key) => key in q)) return false
  Object.assign(search, {
    status: typeof q.exclude_statuses === 'string' ? '' : (typeof q.statuses === 'string' ? q.statuses : (typeof q.status === 'string' ? q.status : '')),
    excludeStatuses: typeof q.exclude_statuses === 'string' ? q.exclude_statuses : '',
    mineHandle: q.assignee === 'me',
    mineCreated: q.created_by === 'me',
    keyword: typeof q.keyword === 'string' ? q.keyword : '',
    type_code: typeof q.type_code === 'string' ? q.type_code : '',
    tag: typeof q.tag === 'string' ? q.tag : '',
    priority: '',
  })
  return true
}
applyRouteFilters()

/** 创建日期范围 [from, to]（YYYY-MM-DD）——快捷段+自定义（2026-10-29 统一形态批，composable） */
const { preset: datePreset, range: dateRange, apply: applyDatePreset, reset: presetReset } = useDatePresetRange()
onActivated(() => {
  if (route.path !== '/tickets') return
  // 会话换代（重登/换账号）后不恢复上一会话的详情来源，同时清空上一会话的批量选择
  if (listSession !== getSessionGeneration()) {
    listSession = getSessionGeneration()
    resetBulk()
    detailOrigin = undefined
  }
  const origin = detailOrigin
  detailOrigin = undefined
  if (origin && origin.path === route.fullPath && router.options?.history.state.forward === `/tickets/${origin.id}`) {
    void restoreDetailSource(origin.id, origin.scrollTop)
    return
  }
  if (applyRouteFilters()) {
    presetReset()
    applyFilters()
  }
})

// 首页两状态与角标非终态均走后端过滤；选择普通单状态或清空时退出集合模式。
const statusSelection = computed({
  get: () => search.excludeStatuses ? `exclude:${search.excludeStatuses}` : search.status,
  set: (value: string | undefined) => {
    const selected = value ?? ''
    search.excludeStatuses = selected.startsWith('exclude:') ? selected.slice(8) : ''
    search.status = selected.startsWith('exclude:') ? '' : selected
  },
})
const statusFilter = () => search.excludeStatuses
  ? { exclude_statuses: search.excludeStatuses }
  : (search.status.includes(',') ? { statuses: search.status } : (search.status ? { status: search.status } : {}))
const statusSetLabel = computed(() => search.excludeStatuses
  ? `排除 ${search.excludeStatuses.split(',').map((s) => STATUS_LABEL[s] ?? s).join(' / ')}`
  : (search.status === 'assigned,in_progress' ? '待办（已分派 / 进行中）'
    : search.status.split(',').map((s) => STATUS_LABEL[s] ?? s).join(' / ')))

function readFilters() {
  return {
    ...(search.keyword.trim() ? { keyword: search.keyword.trim() } : {}),
    ...(search.type_code ? { type_code: search.type_code } : {}),
    ...statusFilter(),
    ...(search.priority !== '' ? { priority: search.priority } : {}),
    ...(search.mineHandle ? { assignee: 'me' as const } : {}),
    ...(search.mineCreated ? { created_by: 'me' as const } : {}),
    ...(search.tag.trim() ? { tag: search.tag.trim() } : {}),
    ...(dateRange.value ? { created_from: dateRange.value[0], created_to: dateRange.value[1] } : {}),
  }
}
const appliedFilters = ref(readFilters())
// 读取作用域=会话+权限+已应用条件：换任一维度即换范围，ProTable 据此隔离失败/等待/旧数据
const permissionScope = computed(() => JSON.stringify([userStore.profile?.id, userStore.permissions]))
const readScope = computed(() => JSON.stringify([getSessionGeneration(), permissionScope.value, appliedFilters.value]))
watch(permissionScope, () => {
  resetBulk()
  detailOrigin = undefined
  statsVisible.value = false
  void nextTick(() => tableRef.value?.refresh({ resetPage: true }))
}, { flush: 'sync' })
function applyFilters() {
  // 仅条件真变才清批量选择：草稿输入不清，翻页保留显式所选
  const filters = readFilters()
  if (JSON.stringify(filters) !== JSON.stringify(appliedFilters.value)) resetBulk()
  appliedFilters.value = filters
  void nextTick(() => tableRef.value?.refresh({ resetPage: true }))
}
const appliedSummary = computed(() => {
  const filter = appliedFilters.value
  return [
    filter.keyword && `标题或编号：${filter.keyword}`,
    filter.type_code && `类型：${typeLabel(filter.type_code)}`,
    filter.status && `状态：${STATUS_LABEL[filter.status] ?? filter.status}`,
    filter.statuses && `状态：${filter.statuses.split(',').map(status => STATUS_LABEL[status] ?? status).join(' / ')}`,
    filter.exclude_statuses && `排除：${filter.exclude_statuses.split(',').map(status => STATUS_LABEL[status] ?? status).join(' / ')}`,
    filter.priority && `优先级：${PRIORITY_LABELS[filter.priority]}`,
    filter.assignee && '只看我处理的',
    filter.created_by && '我发起的',
    filter.tag && `标签：${filter.tag}`,
    filter.created_from && `创建日期：${filter.created_from} 至 ${filter.created_to}`,
  ].filter(Boolean).join(' · ')
})

const statsVisible = ref(false)
const statsGroup = ref<TicketStatsGroup>('status')
const canReadStats = computed(() => hasPerm('ticket:stats'))
watch(canReadStats, allowed => { if (!allowed) statsVisible.value = false }, { flush: 'sync' })
onDeactivated(() => { statsVisible.value = false })
const statsQuery = useQuery({
  queryKey: computed(() => ['ticket', 'stats', { ...appliedFilters.value, group_by: statsGroup.value }] as const),
  queryFn: ({ queryKey, signal }) => getTicketStatsApi(queryKey[2], signal),
  enabled: computed(() => canReadStats.value && statsVisible.value),
  retry: false,
  staleTime: 0,
})

const exporting = ref(false)
async function onExport() {
  exporting.value = true
  try {
    const blob = await exportTicketsApi(appliedFilters.value)
    const url = URL.createObjectURL(blob)
    const a = document.createElement('a')
    a.href = url
    a.download = `tickets_${new Date().toISOString().slice(0, 10)}.xlsx`
    a.click()
    URL.revokeObjectURL(url)
  } catch (err: unknown) {
    const resp = (err as { response?: { data?: { message?: string } } })?.response?.data
    ElMessage.error(resp?.message ?? '导出失败（超 5 万行请收窄筛选）')
  } finally {
    exporting.value = false
  }
}

function onReset() {
  search.keyword = ''
  search.type_code = ''
  search.status = ''
  search.excludeStatuses = ''
  search.priority = ''
  search.mineHandle = false
  search.mineCreated = false
  search.tag = ''
  presetReset()
  applyFilters()
}

function fetcher(params: { page: number; page_size: number }) {
  // 错误提示交由 ProTable 的行内持续态呈现，避免全局 toast 抢戏（readScope 机制配套）
  return listTicketsApi({ ...appliedFilters.value, ...params }, { _silentError: true })
}

const PRIORITY_TYPES = ['info', 'danger', 'warning', 'info', 'success'] as const

const STATUS_TAG: Record<string, 'warning' | 'primary' | 'info' | 'success' | 'danger'> = {
  open: 'warning',
  assigned: 'primary',
  in_progress: 'info',
  pending_verify: 'info',
  closed: 'success',
  rejected: 'danger',
}

const ticketColumns: ProTableColumn[] = [
  { prop: 'id', label: 'ID', width: 90 },
  { prop: 'title', label: '标题', minWidth: 260, slot: 'title' },
  { prop: 'type_code', label: '类型', width: 130, slot: 'type_code' },
  { prop: 'status', label: '状态', width: 100, align: 'center', slot: 'status' },
  { prop: 'priority', label: '优先级', width: 90, align: 'center', slot: 'priority' },
  { prop: 'assignee_name', label: '处理人', width: 110, slot: 'assignee' },
  { prop: 'sla_due_at', label: 'SLA 截止', width: 170, slot: 'sla_due_at' },
  { prop: 'created_at', label: '创建时间', width: 170, slot: 'created_at' },
]
// 退让态列收敛（断点与 isNarrowViewport 一致）：仅留标题列——312 CSS px 下九列
// min-width 总和 1184 远超 ~190 表宽，横向裁剪后标题行只露同前缀 ~24 CSS px
// （首两字），键盘焦点处无法分辨当页对象；收敛后标题列吃满余宽并换行（wrap），
// 完整标题可见可命中。选择列保留（窄屏不砍写语义），其余列宽屏不变
const narrowColumns: ProTableColumn[] = [
  { prop: 'title', label: '标题', minWidth: 40, wrap: true, slot: 'title' },
]
// 选择列仅对具备模块路由权限的用户呈现
const columns = computed<ProTableColumn[]>(() => {
  const base = isNarrowViewport.value ? narrowColumns : ticketColumns
  return canTagTickets.value
    ? [{ prop: 'selected', label: '选择', width: 64, align: 'center', slot: 'selection' }, ...base]
    : base
})

function formatTime(iso?: string): string {
  if (!iso) return '—'
  return formatDateTime(iso)
}

function typeLabel(code: string): string {
  return typesQuery.data.value?.find((t) => t.code === code)?.name ?? code
}
</script>

<template>
  <div class="p-4" :class="isNarrowViewport ? '' : 'fill-page'">
    <el-card shadow="never">
      <ProTable ref="tableRef" :columns="columns" :fetcher="fetcher" :read-scope="readScope" :fill="!isNarrowViewport">
        <template #search>
        <FilterBar :visible="5">

            <div>
              <el-input
                v-model="search.keyword" placeholder="标题 / 工单号" clearable maxlength="50"
                class="!w-[160px]" @keyup.enter="applyFilters"
              />
            </div>
            <div>
              <el-select v-model="search.type_code" placeholder="全部" clearable class="!w-[120px]">
                <el-option v-for="t in typesQuery.data.value ?? []" :key="t.code" :label="t.name" :value="t.code" />
              </el-select>
            </div>
            <div>
              <el-select v-model="statusSelection" :title="statusSetLabel || '全部状态'" placeholder="全部" clearable :class="search.excludeStatuses || search.status.includes(',') ? '!w-[220px]' : '!w-[110px]'">
                <el-option v-if="search.excludeStatuses || search.status.includes(',')" :label="statusSetLabel" :value="statusSelection" />
                <el-option v-for="s in TICKET_STATUSES" :key="s.value" :label="s.label" :value="s.value" />
              </el-select>
            </div>
            <div>
              <el-input v-model="search.tag" placeholder="标签精确匹配" clearable maxlength="50" class="!w-[130px]" />
            </div>
            <div>
              <el-select v-model="search.priority" placeholder="全部" clearable class="!w-[100px]">
                <el-option v-for="(label, val) in PRIORITY_LABELS.slice(1)" :key="val" :label="label" :value="val + 1" />
              </el-select>
            </div>
            <div>
              <el-radio-group
                :model-value="datePreset" size="small"
                @update:model-value="(v: string | number | boolean | undefined) => applyDatePreset(v)"
              >
                <el-radio-button value="">全部</el-radio-button>
                <el-radio-button value="7d">近 7 天</el-radio-button>
                <el-radio-button value="30d">近 30 天</el-radio-button>
                <el-radio-button value="custom">自定义</el-radio-button>
              </el-radio-group>
              <el-date-picker
                v-if="datePreset === 'custom'"
                v-model="dateRange" type="daterange" value-format="YYYY-MM-DD" format="MM-DD"
                start-placeholder="起" end-placeholder="止" class="ticket-daterange !flex-none"
                :style="{ '--el-date-editor-width': '210px' }"
              />
            </div>
            <div>
              <el-checkbox v-model="search.mineHandle">只看我处理的</el-checkbox>
              <el-checkbox v-model="search.mineCreated">我发起的</el-checkbox>
            </div>
            <div class="ml-auto !mr-0" data-ignore>
              <el-button @click="applyFilters">应用筛选</el-button>
              <el-button @click="onReset">重置</el-button>
              <el-button v-if="canReadStats" @click="statsVisible = true">工单统计</el-button>
              <el-button :loading="exporting" data-testid="btn-export" @click="onExport">导出</el-button>
            </div>

        </FilterBar>
        <p v-if="appliedSummary" class="ticket-filter-summary" role="status">已应用：{{ appliedSummary }}</p>
      </template>

        <template #toolbar>
          <div>
            <!-- 发起页=W4 下一批（form-create 动态表单，§3.2④ 静态路由） -->
            <el-button v-permission="'ticket:create'" type="primary" @click="router.push('/tickets/new')">新建工单</el-button>
          </div>
          <div v-if="canTagTickets && (bulk.selected.value.size || bulk.rows.value.length)" class="ticket-bulk-controls">
            <span role="status">已选 {{ bulk.selected.value.size }} / {{ bulkTagLimit }} 张</span>
            <el-button v-if="bulk.rows.value.length" @click="bulkVisible = true">查看批次结果</el-button>
            <el-button v-else :disabled="!bulk.selected.value.size" @click="openBulk">批量添加标签</el-button>
            <el-button :disabled="bulk.running.value" @click="resetBulk">清空选择</el-button>
          </div>
        </template>

        <!-- 选择列：显式勾选即选定（Set 按 ID，跨页保留）；满 50 张/发送中禁再勾 -->
        <template #selection="{ row }">
          <el-checkbox
            :model-value="bulk.selected.value.has(row.id)"
            :disabled="bulk.running.value || (!bulk.selected.value.has(row.id) && bulk.selected.value.size >= bulkTagLimit)"
            :aria-label="`选择工单 ${row.title}（编号 ${row.id}）`"
            @update:model-value="value => bulk.select(row.id, value === true)"
          />
        </template>

        <!-- 标题=详情入口（业界标准靶点）；无 ticket:read 权限降级纯文本。
             RouterLink 携带 ticketListReturn 供详情沿列表历史返回；左键无修饰键才记来源
             （修饰键/中键=浏览器原生意图，不劫持） -->
        <template #title="{ row }">
          <RouterLink v-if="canReadDetails"
            class="ticket-title-link" :data-ticket-title-id="row.id"
            :to="{ path: `/tickets/${row.id}`, state: { ticketListReturn: route.fullPath } }"
            @click="rememberDetailSource($event, row.id)"
          >{{ row.title }}</RouterLink>
          <span v-else>{{ row.title }}</span>
          <!-- 退让态行内辨识（断点同 isNarrowViewport）：同名工单在勾选/进入前可核对编号与
               状态——复用宽屏 ID 列原编号与状态列原标签格式；纯文本/标签不进 Tab 链、
               不做链接、不挤占标题宽度；宽屏不渲染。仅列表权限（无详情入口）同样可见 -->
          <span v-if="isNarrowViewport" class="ticket-narrow-meta">
            <span class="ticket-narrow-no">{{ row.id }}</span>
            <el-tag :type="STATUS_TAG[row.status] ?? 'info'" size="small">{{ STATUS_LABEL[row.status] ?? row.status }}</el-tag>
          </span>
        </template>

        <template #type_code="{ row }">{{ typeLabel(row.type_code) }}</template>

        <template #status="{ row }">
          <el-tag :type="STATUS_TAG[row.status] ?? 'info'" size="small">
            {{ STATUS_LABEL[row.status] ?? row.status }}
          </el-tag>
        </template>

        <template #priority="{ row }">
          <el-tag :type="PRIORITY_TYPES[row.priority] ?? 'info'" size="small">
            {{ PRIORITY_LABELS[row.priority] ?? '中' }}
          </el-tag>
        </template>

        <!-- 处理人：结构化回填（assignee_name + assignee_no，2026-10-13 展示统一批），
             未分派/回填缺失降级显 ID -->
        <template #assignee="{ row }">
          <UserNameText :name="row.assignee_name" :no="row.assignee_no" :fallback="row.assigned_to" />
        </template>

        <template #sla_due_at="{ row }">
          <span :class="row.sla_due_at && !['closed', 'cancelled'].includes(row.status) ? 'text-[var(--el-color-danger)]' : ''">
            {{ formatTime(row.sla_due_at) }}
          </span>
        </template>

        <template #created_at="{ row }">{{ formatTime(row.created_at) }}</template>
      </ProTable>
    </el-card>
    <!-- 批量添加标签：逐票回执（aria-live）；运行中禁关闭，取消=停发未发项（已发项不假称回滚） -->
    <el-dialog v-if="canTagTickets" v-model="bulkVisible" title="批量添加标签" width="min(560px, 95vw)"
      :close-on-click-modal="!bulk.running.value" :close-on-press-escape="!bulk.running.value"
      :show-close="!bulk.running.value">
      <template v-if="!bulk.rows.value.length">
        <p>为已选的 {{ bulk.selected.value.size }} 张工单添加标签。</p>
        <el-input v-model="bulkLabel" maxlength="50" aria-label="标签" @keyup.enter="bulk.start(bulkLabel)" />
      </template>
      <ul v-else class="ticket-bulk-results" aria-label="逐票处理结果" aria-live="polite">
        <li v-for="row in bulk.rows.value" :key="row.id">
          {{ row.id }} · {{ bulkStateLabels[row.state] }}<template v-if="row.error"> · {{ row.error }}</template>
        </li>
      </ul>
      <template #footer>
        <el-button @click="closeBulk">{{ bulk.running.value ? '停止未发送项' : '关闭' }}</el-button>
        <el-button v-if="!bulk.rows.value.length" type="primary" :disabled="!bulkLabel.trim()" @click="bulk.start(bulkLabel)">添加标签</el-button>
        <el-button v-else-if="hasBulkErrors" :disabled="bulk.running.value" @click="bulk.retry">重试失败项</el-button>
      </template>
    </el-dialog>
    <el-drawer v-if="canReadStats" v-model="statsVisible" title="工单统计" size="min(620px, 95vw)">
      <el-radio-group v-model="statsGroup" aria-label="统计分组">
        <el-radio-button value="status">按状态</el-radio-button>
        <el-radio-button value="priority">按优先级</el-radio-button>
        <el-radio-button value="type_code">按类型</el-radio-button>
      </el-radio-group>
      <p v-if="statsQuery.isFetching.value" role="status">正在读取统计…</p>
      <el-alert v-else-if="statsQuery.isError.value" :title="apiReadError(statsQuery.error.value, '统计读取失败')" type="error" :closable="false">
        <el-button size="small" @click="statsQuery.refetch()">重试读取</el-button>
      </el-alert>
      <template v-else-if="statsVisible && statsQuery.data.value">
        <p>共 {{ statsQuery.data.value.total }} 份工单 · 统计时间 {{ formatTime(statsQuery.data.value.as_of) }}</p>
        <table v-if="statsQuery.data.value.items.length" class="stats-table">
          <thead><tr><th>分组</th><th>总数</th><th>进行中</th><th>逾期</th><th>逾期率</th></tr></thead>
          <tbody><tr v-for="item in statsQuery.data.value.items" :key="item.key">
            <th scope="row">{{ statsGroup === 'status' ? STATUS_LABEL[item.key] ?? item.key : statsGroup === 'priority' ? PRIORITY_LABELS[Number(item.key)] ?? item.key : typeLabel(item.key) }}</th>
            <td>{{ item.count }}</td><td>{{ item.in_progress_count }}</td><td>{{ item.overdue_count }}</td>
            <td>{{ item.overdue_rate === null ? '—' : (item.overdue_rate * 100).toFixed(1) + '%' }}</td>
          </tr></tbody>
        </table>
        <p v-else>当前筛选下没有可见工单</p>
      </template>
    </el-drawer>
  </div>
</template>

<style scoped>
.ticket-filter-summary {
  margin: 8px 0 0;
  overflow-wrap: anywhere;
}
.ticket-title-link {
  color: var(--el-color-primary);
  text-decoration: underline;
}
/* 退让态行内辨识：换行标题下方「原编号小字 + 原状态标签」，复用宽屏字段格式——
   元素仅在退让态渲染，不进 Tab 链（纯文本/标签），不影响标题列宽与桌面布局 */
.ticket-narrow-meta {
  display: flex;
  align-items: center;
  gap: 8px;
  margin-top: 2px;
}
.ticket-narrow-no {
  font-size: 12px;
  color: var(--el-text-color-secondary);
  font-variant-numeric: tabular-nums;
}
.ticket-bulk-controls {
  display: flex;
  align-items: center;
  flex-wrap: wrap;
  gap: 8px;
}
.ticket-bulk-results {
  max-height: 45vh;
  overflow: auto;
  overflow-wrap: anywhere;
}
.stats-table { width: 100%; border-collapse: collapse; font-variant-numeric: tabular-nums; }
.stats-table th, .stats-table td { padding: 8px; text-align: right; border-bottom: 1px solid var(--el-border-color-lighter); }
.stats-table th:first-child { text-align: left; }
/* 筛选栏：EP inline 默认项距 32px 过疏——收半使首行多容一个字段；尾行「勾选居左+重置钉右」。
   inline 原生是 inline-flex 文本流（margin-left:auto 无效），转 flex+wrap 后 ml-auto 才成立 */
.ticket-filter {
  display: flex;
  flex-wrap: wrap;
}
.ticket-filter :deep(.el-form-item) {
  margin-right: 16px;
}
/* 退让态：312 CSS px 容不下「总数+页长+页码+跳转」单行——允许换行保持各件可达可点；
   fill 态桌面布局不受影响。标题换行为多行后链接转原子盒（inline-block）：
   命中测试按整盒计，行间隙/短尾行不漏命中；长 token 断行防横向溢出 */
@media (max-width: 767.98px) {
  .pro-table :deep(.el-pagination) {
    flex-wrap: wrap;
    row-gap: 4px;
    justify-content: flex-end;
  }
  .ticket-title-link {
    display: inline-block;
    max-width: 100%;
    overflow-wrap: anywhere;
  }
}
</style>
