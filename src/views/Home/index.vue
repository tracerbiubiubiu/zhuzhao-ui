<script setup lang="ts">
import { computed, nextTick, onActivated, onMounted, onUnmounted, ref, watch, type Ref } from 'vue'
import { RouterLink, useRouter } from 'vue-router'
import { ElAlert, ElButton, ElCard, ElEmpty, ElTable, ElTableColumn, ElTag } from 'element-plus'
import { useTableFit } from '@vea/hooks'
import { usePermission } from '@/common/auth'
import { getSessionGeneration } from '@/common/auth/tokenStorage'
import { useUserStore } from '@/store/modules/user'
import { getMyOrgsApi, type MyOrgItem } from '@/api/org/selfService'
import { getBadgesApi, listTicketsApi, type TicketRow, type TicketListQuery } from '@/api/ticket'
import { listRunsApi } from '@/api/task'
import { apiReadError } from '@/utils/apiError'
import { formatDateTime } from '@/utils/datetime'
import { PRIORITY_LABELS as priorityLabels } from '../ticket/priority'
import {
  claimHomeEntryFocus, currentFocusOwner, installHomeFocusBridge,
  rememberHomeTrigger, restoreHomeTrigger,
} from '@/utils/homeViewFocus'

defineOptions({ name: 'home_page' })

interface Reading<T> {
  data: T | null
  at: string
  error: string
}

function emptyReading<T>(): Reading<T> {
  return { data: null, at: '', error: '' }
}

const statusLabels: Record<string, string> = {
  open: '待处理', assigned: '已分派', in_progress: '进行中',
  pending_verify: '待验证', closed: '已关闭', rejected: '已驳回',
}
const priorityTypes: Array<'primary' | 'success' | 'info' | 'warning' | 'danger'> = ['info', 'danger', 'warning', 'info', 'success']

const statusCards = ['open', 'assigned', 'in_progress', 'closed'].map(status => ({
  key: status,
  label: statusLabels[status],
  reading: ref(emptyReading<number>()),
}))
const myTodo = ref(emptyReading<number>())
const myDone = ref(emptyReading<number>())
const recent = ref(emptyReading<TicketRow[]>())
const orgs = ref(emptyReading<MyOrgItem[]>())
const myTasks = ref(emptyReading<number>())
const unread = ref(emptyReading<number>())
const loading = ref(true)
const userStore = useUserStore()
const { hasRoute, hasPerm } = usePermission()
const router = useRouter()
const canReadTicket = computed(() => hasPerm('ticket:read'))
const canReadTasks = computed(() => hasRoute('/tasks') && hasPerm('task:read'))
const homeTable = ref()
useTableFit(homeTable, () => recent.value.data ?? [])

const todoFilter = { assignee: 'me', statuses: 'assigned,in_progress' } as const
const doneFilter = { assignee: 'me', status: 'closed' } as const
const personalCards = [
  { label: '我的待办', description: '分派给我，已分派 / 进行中', query: todoFilter, reading: myTodo },
  { label: '我的已办', description: '分派给我，已关闭', query: doneFilter, reading: myDone },
]

let homeSeq = 0
let unreadSeq = 0
let observedSession = getSessionGeneration()
function clearTickets() {
  for (const { reading } of statusCards) reading.value = emptyReading()
  myTodo.value = emptyReading()
  myDone.value = emptyReading()
  recent.value = emptyReading()
}

async function read<T>(reading: Ref<Reading<T>>, load: () => Promise<T>, isCurrent: () => boolean, fallback?: string) {
  try {
    const data = await load()
    if (isCurrent()) reading.value = { data, at: new Date().toISOString(), error: '' }
  } catch (error) {
    if (!isCurrent()) return
    const transport = error as { response?: { status?: number }; __sessionTransient?: boolean }
    const status = transport?.response?.status
    const prior = status === 403 || (status === 401 && !transport.__sessionTransient) ? emptyReading<T>() : reading.value
    reading.value = { ...prior, error: apiReadError(error, fallback) }
  }
}

function loadUnread() {
  const seq = ++unreadSeq
  const session = getSessionGeneration()
  return read(unread, async () => {
    const badges = await getBadgesApi({ _silentError: true })
    if (typeof badges.unread !== 'number') throw new Error('未读分项不可用')
    return badges.unread
  }, () => seq === unreadSeq && session === getSessionGeneration(), '未读消息读取失败')
}

async function loadHome() {
  const seq = ++homeSeq
  const session = getSessionGeneration()
  if (session !== observedSession) {
    observedSession = session
    clearTickets()
    orgs.value = emptyReading()
    unread.value = emptyReading()
    myTasks.value = emptyReading()
  }
  const current = () => seq === homeSeq && session === getSessionGeneration()
  const tickets = (filter: TicketListQuery, pageSize = 1) =>
    listTicketsApi({ ...filter, page: 1, page_size: pageSize }, { _silentError: true })

  if (!userStore.profile) {
    loading.value = false
    return
  }
  loading.value = true
  const reads = [
    read(orgs, getMyOrgsApi, current),
    loadUnread(),
  ]
  if (canReadTasks.value) {
    reads.push(read(myTasks, async () => (await listRunsApi(
      { submitted_by: 'me', page: 1, page_size: 1 }, { _silentError: true },
    )).total, current))
  }
  if (hasRoute('/tickets')) {
    for (const { key, reading } of statusCards) {
      reads.push(read(reading, async () => (await tickets({ status: key })).total, current))
    }
    reads.push(
      read(myTodo, async () => (await tickets(todoFilter)).total, current),
      read(myDone, async () => (await tickets(doneFilter)).total, current),
      read(recent, async () => (await tickets({}, 10)).list, current),
    )
  }
  await Promise.all(reads)
  if (current()) loading.value = false
}

watch(
  [() => userStore.profile?.id, () => userStore.permissions],
  ([id], [previousId]) => {
    clearTickets()
    myTasks.value = emptyReading()
    if (id !== previousId) {
      orgs.value = emptyReading()
      unread.value = emptyReading()
      unreadSeq++
    }
    void loadHome()
  },
  { flush: 'sync' },
)
// ─── 键盘返回路径的焦点衔接（src/utils/homeViewFocus）───
// 403「返回首页」→ 本页安定后焦点交页首标题（tabindex=-1，带可见 :focus 轮廓）；
// 「我提交的任务」激活时记录触发控件，浏览器后退回本页安定后还焦原控件。
// 两处均只在焦点已丢（BODY/空）时接管，不抢用户已主动定位的焦点。
const homeHeading = ref<HTMLElement | null>(null)
let focusBridge: { detach: () => void } | null = null
function settleEntryFocus() {
  void nextTick(() => {
    claimHomeEntryFocus(homeHeading.value, currentFocusOwner())
  })
}
function settleTriggerRestore() {
  void nextTick(() => {
    restoreHomeTrigger(currentFocusOwner())
  })
}
const rememberMyTasksTrigger = (event: MouseEvent) => {
  rememberHomeTrigger(event.currentTarget)
}
onMounted(() => {
  focusBridge = installHomeFocusBridge(router)
  settleEntryFocus()
  // 返回挂载读取的 Promise——保持 onMounted(loadHome) 的可等待语义（sfcHarness 依赖）
  return loadHome()
})
let activated = false
onActivated(() => {
  if (activated && userStore.profile) void loadUnread()
  activated = true
  settleTriggerRestore()
})
onUnmounted(() => {
  homeSeq++
  unreadSeq++
  focusBridge?.detach()
  focusBridge = null
})

function observation(reading: Reading<unknown>) {
  return reading.at ? `刷新失败：${reading.error}。上次更新 ${formatDateTime(reading.at)}` : reading.error
}
</script>

<template>
  <div class="fill-page p-4">
    <div class="min-h-0 flex-1 overflow-y-auto overflow-x-hidden" :aria-busy="loading">
      <div class="home-heading">
        <div>
          <h1 ref="homeHeading" tabindex="-1">首页</h1>
          <p v-if="userStore.profile">
            {{ userStore.profile.real_name || userStore.profile.username }} · {{ userStore.profile.employee_no }}
          </p>
          <p v-if="orgs.error" role="status">{{ observation(orgs) }}</p>
          <p v-if="orgs.data?.length">{{ orgs.data.map(org => org.org_name).join('、') }}</p>
          <nav class="home-links" aria-label="个人入口">
            <RouterLink to="/my-org">我的组织</RouterLink>
            <RouterLink to="/messages">消息中心（{{ unread.data ?? '—' }} 未读）</RouterLink>
            <RouterLink v-if="canReadTasks" :to="{ path: '/tasks', query: { mine: '1' } }" @click="rememberMyTasksTrigger">我提交的任务（{{ myTasks.data ?? '—' }}）</RouterLink>
          </nav>
          <p v-if="unread.error" role="status">消息中心 · {{ observation(unread) }}</p>
          <p v-if="canReadTasks && myTasks.error" role="status">我提交的任务 · {{ observation(myTasks) }}</p>
        </div>
        <el-button size="small" :loading="loading" @click="loadHome">刷新</el-button>
      </div>

      <template v-if="hasRoute('/tickets')">
        <div class="home-status-grid">
          <RouterLink v-for="card in statusCards" :key="card.key" class="home-stat-link"
            :aria-label="`查看${card.label}工单`" :to="{ path: '/tickets', query: { status: card.key } }">
            <el-card shadow="hover">
              <div class="text-2xl font-bold">{{ card.reading.value.data ?? '—' }}</div>
              <div class="home-card-label">{{ card.label }}</div>
              <div v-if="card.reading.value.error" role="status" class="home-read-error">{{ observation(card.reading.value) }}</div>
            </el-card>
          </RouterLink>
        </div>
        <div class="home-personal-grid">
          <RouterLink v-for="card in personalCards" :key="card.label" class="home-stat-link"
            :aria-label="`查看${card.label}`" :to="{ path: '/tickets', query: card.query }">
            <el-card shadow="hover">
              <div class="text-2xl font-bold">{{ card.reading.value.data ?? '—' }}</div>
              <div class="home-card-label">{{ card.label }}（{{ card.description }}）</div>
              <div v-if="card.reading.value.error" role="status" class="home-read-error">{{ observation(card.reading.value) }}</div>
            </el-card>
          </RouterLink>
        </div>

        <el-card>
          <template #header><span class="font-semibold">最近工单</span></template>
          <el-alert v-if="recent.error" :title="observation(recent)" :type="recent.at ? 'warning' : 'error'" :closable="false" />
          <el-table ref="homeTable" v-if="recent.data?.length" :data="recent.data" stripe size="default"
            :row-class-name="canReadTicket ? 'home-recent-row home-recent-row--linked' : 'home-recent-row'"
            @row-click="(row: TicketRow) => canReadTicket && router.push(`/tickets/${row.id}`)">
            <el-table-column prop="title" label="标题" min-width="200" show-overflow-tooltip>
              <template #default="{ row }">
                <RouterLink v-if="canReadTicket" class="home-ticket-link" :to="`/tickets/${row.id}`" @click.stop>{{ row.title }}</RouterLink>
                <span v-else>{{ row.title }}</span>
              </template>
            </el-table-column>
            <el-table-column label="状态" width="100" align="center">
              <template #default="{ row }">
                <el-tag :type="row.status === 'closed' ? 'success' : row.status === 'open' ? 'warning' : 'info'" size="small">
                  {{ statusLabels[row.status] ?? row.status }}
                </el-tag>
              </template>
            </el-table-column>
            <el-table-column label="优先级" width="80" align="center">
              <template #default="{ row }">
                <el-tag :type="priorityTypes[row.priority]" size="small">{{ priorityLabels[row.priority] ?? '中' }}</el-tag>
              </template>
            </el-table-column>
            <el-table-column prop="created_at" label="创建时间" width="160">
              <template #default="{ row }">{{ formatDateTime(row.created_at) }}</template>
            </el-table-column>
          </el-table>
          <el-empty v-else-if="!loading && recent.data && !recent.error" description="暂无工单" />
        </el-card>
      </template>
    </div>
  </div>
</template>

<style scoped>
.home-heading, .home-links {
  display: flex;
  gap: 12px;
  flex-wrap: wrap;
}
.home-heading {
  justify-content: space-between;
  align-items: flex-start;
  margin-bottom: 16px;
}
.home-heading h1 {
  margin: 0;
  font-size: 20px;
}
/* 403 返回后程序化认焦的目标——显式 :focus 轮廓不依赖浏览器 :focus-visible
   启发式（标题非鼠标可点元素，:focus 无鼠标点击副作用） */
.home-heading h1:focus {
  outline: 2px solid var(--el-color-primary);
  outline-offset: 2px;
  border-radius: 2px;
}
.home-heading p {
  margin: 4px 0;
  overflow-wrap: anywhere;
}
.home-status-grid, .home-personal-grid {
  display: grid;
  gap: 12px;
  margin-bottom: 16px;
}
.home-status-grid {
  grid-template-columns: repeat(auto-fit, minmax(min(100%, 135px), 1fr));
}
.home-personal-grid {
  grid-template-columns: repeat(auto-fit, minmax(min(100%, 220px), 1fr));
}
.home-stat-link {
  min-width: 0;
  border-radius: var(--el-border-radius-base);
}
.home-stat-link :deep(.el-card) {
  height: 100%;
}
.home-card-label {
  color: var(--el-text-color-regular);
}
.home-read-error {
  margin-top: 4px;
  color: var(--el-text-color-regular);
  font-size: 12px;
}
.home-stat-link:focus-visible, .home-ticket-link:focus-visible, .home-links a:focus-visible {
  outline: 2px solid var(--el-color-primary);
  outline-offset: 2px;
}
.home-ticket-link, .home-links a {
  text-decoration: underline;
}
:deep(.home-recent-row--linked) {
  cursor: pointer;
}
</style>
