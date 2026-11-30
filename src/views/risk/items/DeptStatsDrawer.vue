<script setup lang="ts">
import { computed, nextTick, onScopeDispose, ref, watch } from 'vue'
import { ElAlert, ElButton, ElDrawer, ElEmpty, ElPagination, ElTag } from 'element-plus'
import ProTable from '@/components/ProTable/index.vue'
import type { ProTableColumn, ProTableFetcher } from '@/components/ProTable/types'
import UserNameText from '@/components/UserNameText/index.vue'
import {
  getDispatchStatisticsApi, getDispatchStatisticsDetailApi,
  type DeptHistoryStatRow, type DeptStatsDetailKind, type DeptStatsDetailQuery, type DeptTodoStatRow,
} from '@/api/risk/dispatch'
import { onSessionGenerationChange } from '@/common/auth/tokenStorage'
import { useDeptStatsDetailReads, useDeptStatsReads } from './deptStatsReads'

// 入口与权限由风险页提供（route:/risks 页面行投影）；行级授权与聚合全在服务端
// （stats 路由策略 + 工单可见性谓词），本组件按服务返回逐行显示——不重分桶、
// 不合并 0/null 同投影键、不用客户端过滤替代服务端双重授权。
const props = defineProps<{ modelValue: boolean, canRead: boolean }>()
const emit = defineEmits<{
  'update:modelValue': [value: boolean]
  /** 终态 401/普通 403 权限失败（清结果、就地关闭）——父级入口就地反馈原因。 */
  denied: [message: string]
  'open-object': [id: string, kind: 'ticket' | 'risk']
}>()

const { state, fetch: loadStats, clear: clearStats } = useDeptStatsReads(() => props.canRead ? getDispatchStatisticsApi : undefined)

const detailSelection = ref<{ label: string, query: DeptStatsDetailQuery }>()
const ticketDetails = computed(() => detailSelection.value?.query.detail.endsWith('_tickets') === true)
const { state: detailState, fetch: loadDetail, clear: clearDetail } = useDeptStatsDetailReads(() => {
  const query = detailSelection.value?.query
  if (props.modelValue && props.canRead && query) {
    return signal => getDispatchStatisticsDetailApi(query, signal)
  }
})

const statusElement = ref<HTMLElement | null>(null)
let disposed = false
// 会话代际变更（clearTokens：实际登出/401 终态/守卫失败）：同主体续期 setTokens
// 不走此通知。立即清掉已显示表、取消在途、结束 loading 并关闭抽屉。
const stopSessionWatch = onSessionGenerationChange(() => {
  if (props.modelValue) close()
  else clearReads()
})
onScopeDispose(() => {
  disposed = true
  stopSessionWatch()
  clearReads()
})

function closeDetail() {
  clearDetail()
  detailSelection.value = undefined
}

function clearReads() {
  clearStats()
  closeDetail()
}

function close() {
  clearReads()
  emit('update:modelValue', false)
}

async function focusStatus() {
  await nextTick()
  if (!disposed && props.modelValue) statusElement.value?.focus()
}

function reload() {
  closeDetail()
  if (props.canRead) void loadStats()
}

// 打开即取最新统计；关闭即取消在途并清结果——不留可被旧回包复活的数据。
watch(() => props.modelValue, (open) => {
  if (open) {
    if (!props.canRead) { close(); return }
    void loadStats()
  } else {
    clearReads()
  }
}, { flush: 'sync' })

// 终态 401/普通 403 权限失败：已清结果，向父级就地反馈原因并关闭弹层
// （刷新瞬态 401 不经此分支——reads 层归为可重试 error，抽屉保留）。
watch([state, detailState], ([summary, details]) => {
  const denied = summary.kind === 'denied' ? summary : details.kind === 'denied' ? details : undefined
  if (denied) {
    emit('denied', denied.message)
    close()
  }
}, { flush: 'post' })

// 撤权/主体身份或当前组织切换（权限投影失效）：取消在途、清结果并关闭。
watch(() => props.canRead, (allowed) => {
  if (!allowed) {
    if (props.modelValue) close()
    else clearReads()
  }
}, { flush: 'sync' })

type CurrentRow = DeptTodoStatRow & { _key: string }
type HistoryRow = DeptHistoryStatRow & { _key: string }
const readyStats = computed(() => state.value.kind === 'ready' ? state.value.stats : null)
// 0/null 在服务端可能投影为同显示键多行：保留服务端各行（含索引的合成 key），
// 不去重、不推断来源。
const currentRows = computed<CurrentRow[]>(() => (readyStats.value?.current ?? [])
  .map((row, index) => ({ ...row, _key: `c-${index}-${row.dept_id}` })))
const historyRows = computed<HistoryRow[]>(() => (readyStats.value?.history ?? [])
  .map((row, index) => ({ ...row, _key: `h-${index}-${row.dept_id}-${row.owner_user_id}` })))
const currentFetcher: ProTableFetcher = async ({ page, page_size }) => ({
  list: currentRows.value.slice((page - 1) * page_size, page * page_size), total: currentRows.value.length,
})
const historyFetcher: ProTableFetcher = async ({ page, page_size }) => ({
  list: historyRows.value.slice((page - 1) * page_size, page * page_size), total: historyRows.value.length,
})

/** dept_id=0（派单时未归属/现势无主部门/主体已软删）或服务端未给出名称时按未归属提示。 */
function deptUnattributed(row: { dept_id: string, dept_name: string }): boolean {
  return row.dept_id === '0' || !row.dept_name.trim()
}

const currentMeasures = [
  { prop: 'open_tickets', label: '在办工单', width: 100, detail: 'current_tickets' },
  { prop: 'open_risks', label: '风险条目', width: 100, detail: 'current_risks' },
  { prop: 'overdue_open_risks', label: '逾期在办风险条目', width: 158, detail: 'current_overdue_risks' },
] as const
const historyMeasures = [
  { prop: 'dispatches', label: '派单次数', width: 96, detail: 'history_tickets' },
  { prop: 'tickets', label: '工单数', width: 90, detail: 'history_tickets' },
  { prop: 'risks', label: '风险条目', width: 96, detail: 'history_risks' },
] as const
const currentColumns: ProTableColumn[] = [
  { prop: 'dept', label: '部门（现主部门）', minWidth: 180 },
  ...currentMeasures.map(({ prop, label, width }) => ({ prop, label, width, align: 'right' as const })),
]
const historyColumns: ProTableColumn[] = [
  { prop: 'owner', label: '责任人（派单时）', minWidth: 150 },
  { prop: 'dept', label: '部门（派单时）', minWidth: 180 },
  ...historyMeasures.map(({ prop, label, width }) => ({ prop, label, width, align: 'right' as const })),
]

// The detail panel uses fixed-size server pages and the current summary cutoff.
function openDetails(detail: DeptStatsDetailKind, row: CurrentRow | HistoryRow, label: string) {
  const asOf = readyStats.value?.as_of
  if (!props.modelValue || !props.canRead || !asOf) return
  const query: DeptStatsDetailQuery = { detail, dept_id: row.dept_id, page: 1, page_size: 20 }
  if ('owner_user_id' in row) {
    query.owner_user_id = row.owner_user_id
    if (row.dept_unrecorded) query.dept_unrecorded = true
  }
  if (detail === 'current_overdue_risks') query.as_of = asOf
  detailSelection.value = { label, query }
  void loadDetail()
}

function changeDetailPage(page: number) {
  const selection = detailSelection.value
  if (!selection || page === selection.query.page) return
  detailSelection.value = { ...selection, query: { ...selection.query, page } }
  void loadDetail()
}

function openObject(id: string) {
  const selection = detailSelection.value
  if (!selection || !props.modelValue || !props.canRead || detailState.value.kind !== 'ready'
    || !detailState.value.page.list.some(row => row.id === id)) return
  const kind = ticketDetails.value ? 'ticket' : 'risk'
  close()
  emit('open-object', id, kind)
}

</script>

<template>
  <el-drawer
    :model-value="modelValue" title="部门派单统计" direction="rtl"
    size="min(760px, 100vw)" :close-on-press-escape="true"
    @update:model-value="visible => { if (!visible) close() }" @opened="focusStatus"
  >
    <div data-testid="dept-stats-drawer" class="dept-stats-body">
      <div ref="statusElement" tabindex="-1" role="status" aria-live="polite" class="dept-stats-status">
        <p>待办按责任人现主部门汇总；历史行冻结派单时的责任人与部门 ID，不随后续调动改写。</p>
        <p>历史行的部门/责任人名称为服务端当前回填标签：同 ID 改名只改标签、不改冻结归属。每个分桶按风险条目去重，不跨分桶加总。逾期按风险整改期限计算。</p>
        <p v-if="state.kind === 'loading'">正在加载部门派单统计…</p>
        <el-alert v-else-if="state.kind === 'error'" :title="state.message" type="error" :closable="false" show-icon />
        <el-button
          data-testid="dept-stats-retry" class="mt-2" :disabled="state.kind === 'loading'"
          @click="reload"
        >{{ state.kind === 'error' ? '重试' : '刷新' }}</el-button>
      </div>
      <el-empty v-if="state.kind === 'empty'" description="当前授权范围内暂无部门派单统计" role="status" />
      <template v-else-if="state.kind === 'ready'">
        <section aria-label="当前待办（按责任人现主部门）" class="mt-4">
          <h3 class="dept-stats-heading">当前待办（按责任人现主部门）</h3>
          <!-- ProTable 不转发 #empty：两侧独立渲染局部显式空态，不依赖公共表格 -->
          <template v-if="currentRows.length">
            <ProTable data-testid="dept-stats-current" :columns="currentColumns" :fetcher="currentFetcher" row-key="_key">
              <template #dept="{ row }">
                <el-tag v-if="deptUnattributed(row)" type="info">部门未记录或未归属</el-tag>
                <template v-else>{{ row.dept_name }}</template>
              </template>
              <template v-for="measure in currentMeasures" #[measure.prop]="{ row }">
                <el-button
                  v-if="readyStats?.as_of && row[measure.prop] > 0" link type="primary"
                  :key="measure.prop + '-link'"
                  :data-testid="'dept-detail-' + measure.prop"
                  :aria-label="measure.label + '明细，' + row[measure.prop] + ' 条'"
                  @click="openDetails(measure.detail, row, measure.label)"
                >{{ row[measure.prop] }}</el-button>
                <span v-else :key="measure.prop + '-value'">{{ row[measure.prop] ?? '—' }}</span>
                <small
                  v-if="measure.prop === 'overdue_open_risks' && row.open_risks_without_deadline"
                  :key="measure.prop + '-missing-deadline'" class="dept-missing-deadline"
                >
                  缺期限 {{ row.open_risks_without_deadline }}
                </small>
              </template>
            </ProTable>
          </template>
          <el-empty v-else data-testid="dept-stats-current-empty" description="当前无在办派单待办" />
        </section>
        <section aria-label="历史派单（派单时冻结的责任人与部门 ID，名称为服务端当前回填）" class="mt-4">
          <h3 class="dept-stats-heading">历史派单（派单时冻结的责任人与部门 ID）</h3>
          <template v-if="historyRows.length">
            <ProTable data-testid="dept-stats-history" :columns="historyColumns" :fetcher="historyFetcher" row-key="_key">
              <template #owner="{ row }">
                <!-- 冻结责任人 ID；名称列为服务端当前回填标签，缺失降级为冻结 ID -->
                <UserNameText :name="row.owner_name" :fallback="row.owner_user_id" />
              </template>
              <template #dept="{ row }">
                <el-tag v-if="deptUnattributed(row)" type="info">部门未记录或未归属</el-tag>
                <template v-else>{{ row.dept_name }}</template>
              </template>
              <template v-for="measure in historyMeasures" #[measure.prop]="{ row }">
                <el-button
                  v-if="readyStats?.as_of && row[measure.prop] > 0" link type="primary"
                  :key="measure.prop + '-link'"
                  :data-testid="'dept-detail-' + measure.prop"
                  :aria-label="measure.label + '明细，' + row[measure.prop] + ' 条'"
                  @click="openDetails(measure.detail, row, measure.label)"
                >{{ row[measure.prop] }}</el-button>
                <span v-else :key="measure.prop + '-value'">{{ row[measure.prop] }}</span>
              </template>
            </ProTable>
          </template>
          <el-empty v-else data-testid="dept-stats-history-empty" description="暂无历史派单记录" />
        </section>
      </template>
    </div>
  </el-drawer>
  <el-drawer
    v-if="detailSelection"
    :model-value="true" :title="detailSelection.label + '明细'" direction="rtl"
    size="min(560px, 100vw)" append-to-body
    @update:model-value="visible => { if (!visible) closeDetail() }"
  >
    <div data-testid="dept-stats-detail">
      <p v-if="detailState.kind === 'loading'" role="status">正在加载明细…</p>
      <template v-else-if="detailState.kind === 'error'">
        <el-alert :title="detailState.message" type="error" :closable="false" show-icon />
        <el-button class="mt-2" @click="loadDetail">重试</el-button>
      </template>
      <template v-else-if="detailState.kind === 'ready'">
        <ul v-if="detailState.page.list.length" class="dept-detail-list">
          <li v-for="item in detailState.page.list" :key="item.id">
            <el-button class="dept-detail-object" link type="primary" @click="openObject(item.id)">
              {{ ticketDetails ? '#' + item.id + ' ' + item.title : item.title || item.id }}
            </el-button>
          </li>
        </ul>
        <el-empty v-else description="当前授权范围内本页无记录" role="status" />
        <el-pagination
          v-if="detailState.page.total > detailState.page.page_size"
          :current-page="detailSelection.query.page" :page-size="detailState.page.page_size"
          :total="detailState.page.total" layout="prev, pager, next, total"
          @current-change="changeDetailPage"
        />
        <el-button v-else-if="detailSelection.query.page > 1" @click="changeDetailPage(1)">返回第一页</el-button>
      </template>
    </div>
  </el-drawer>
</template>

<style scoped>
.dept-stats-body {
  overflow-wrap: anywhere;
}
.dept-stats-status:focus-visible {
  outline: 2px solid var(--el-color-primary);
  outline-offset: 2px;
}
.dept-stats-heading {
  margin: 0 0 8px;
  font-size: 14px;
  font-weight: 600;
}
.dept-missing-deadline {
  display: block;
  color: var(--el-text-color-secondary);
}
.dept-detail-list {
  margin: 0 0 16px;
  padding-inline-start: 20px;
}
.dept-detail-object {
  height: auto;
  margin-block: 6px;
  text-align: start;
  white-space: normal;
  overflow-wrap: anywhere;
}
</style>
