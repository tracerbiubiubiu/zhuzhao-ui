<script setup lang="ts">
// 本机查询历史按工号存放成功元数据，最多保留 500 条，不存结果快照。
// 历史按类型和值聚合，使用客户端分组分页。
import { formatDateTime, formatDateTimeShort } from '@/utils/datetime'
import { apiReadError } from '@/utils/apiError'
import { computed, nextTick, onActivated, onDeactivated, onScopeDispose, ref, watch } from 'vue'
import {
  ElAlert, ElButton, ElCard, ElDatePicker, ElDrawer, ElEmpty, ElInput, ElMessage, ElOption,
  ElPagination, ElRadioButton, ElRadioGroup, ElSelect, ElTag,
} from 'element-plus'
import { useDatePresetRange } from '@vea/hooks'
import { queryIntelApi } from '@/api/intel'
import { getSessionGeneration } from '@/common/auth/tokenStorage'
import { classifySessionLoadError } from '@/router/sessionError'
import { useUserStore } from '@/store/modules/user'
import IntelResult from './IntelResult.vue'

// keep-alive 契约：name=动态路由名（菜单 code intel_query）
defineOptions({ name: 'intel_query_page' })

const TYPE_LABELS: Record<string, string> = { ip: 'IP', domain: '域名', hash: 'Hash', url: 'URL' }

const intelType = ref('ip')
const value = ref('')
const loading = ref(false)
const result = ref<unknown>(null)
/** JSON null 也是成功结果，是否已查询不能由结果值推断。 */
const hasResult = ref(false)
const stale = ref(false)
const refreshFailed = ref(false)
const fetchedAt = ref('')
const expiresAt = ref('')
const hitCount = ref(0)
/** 最近一次成功查询的值（结果摘要行展示用——回填历史时与输入框可能不同步） */
const lastValue = ref('')
const lastType = ref('')
const queriedAt = ref('')
const queryError = ref('')
const queryInput = ref<{ focus(): void }>()
const historyOpen = ref(false)
const accessDenied = ref(false)
const resultView = ref<'pretty' | 'raw'>('pretty')
let session = getSessionGeneration()
let querySeq = 0
let pendingTarget: { type: string; value: string } | undefined

function pauseQuery() {
  querySeq++
  pendingTarget = undefined
  loading.value = false
}

onActivated(() => { if (session !== getSessionGeneration()) resetWorkspace() })
onDeactivated(pauseQuery)
onScopeDispose(pauseQuery)

interface IntelHistoryEntry {
  type: string
  value: string
  /** 查询时间戳（ms）——列表按此降序、统计按此聚合 */
  ts: number
  stale: boolean
  hit_count: number
}

const HISTORY_CAP = 500
const userStore = useUserStore()
const accountId = computed(() => userStore.profile?.id)
const canQuery = computed(() => !!accountId.value && userStore.hasRoute('/intel'))
const historyKey = computed(() => {
  const employee = userStore.profile?.employee_no
  return canQuery.value && employee ? `intel-history:${employee}` : undefined
})

function loadHistory(key: string | undefined): IntelHistoryEntry[] {
  if (!key) return []
  try {
    const raw = localStorage.getItem(key)
    const entries = raw ? JSON.parse(raw) as IntelHistoryEntry[] : []
    return Array.isArray(entries) ? entries.filter(
      entry => entry && Object.hasOwn(TYPE_LABELS, entry.type) && typeof entry.value === 'string'
        && Number.isFinite(entry.ts) && typeof entry.stale === 'boolean' && Number.isFinite(entry.hit_count),
    ).slice(0, HISTORY_CAP) : []
  } catch {
    return []
  }
}

const history = ref<IntelHistoryEntry[]>(loadHistory(historyKey.value))

function recordHistory(key: string | undefined, entry: IntelHistoryEntry) {
  history.value = [entry, ...history.value].slice(0, HISTORY_CAP)
  if (!key) return
  try {
    localStorage.setItem(key, JSON.stringify(history.value))
  } catch {
    // 保留本页内存历史，存储不可用不影响查询。
  }
}

function clearResult() {
  hasResult.value = false
  result.value = null
  stale.value = false
  refreshFailed.value = false
  fetchedAt.value = ''
  expiresAt.value = ''
  hitCount.value = 0
  lastType.value = ''
  lastValue.value = ''
  queriedAt.value = ''
}

function clearWorkspace() {
  pauseQuery()
  clearResult()
  value.value = ''
  intelType.value = 'ip'
  queryError.value = ''
  history.value = []
  historyOpen.value = false
  trendOpen.value = false
  resultView.value = 'pretty'
  resetFilters()
}

function resetWorkspace() {
  session = getSessionGeneration()
  accessDenied.value = false
  clearWorkspace()
  history.value = loadHistory(historyKey.value)
}

function rerun(row: { type: string; value: string }) {
  if (session !== getSessionGeneration()) resetWorkspace()
  if (!canQuery.value || accessDenied.value) return
  if (pendingTarget && (row.type !== pendingTarget.type || row.value !== pendingTarget.value)) pauseQuery()
  if (row.type !== lastType.value || row.value !== lastValue.value) {
    clearResult()
    queryError.value = ''
  }
  intelType.value = row.type
  value.value = row.value
  historyOpen.value = false
  const currentSession = session
  void nextTick(() => {
    if (currentSession === getSessionGeneration() && canQuery.value && !accessDenied.value) queryInput.value?.focus()
  })
}

// ─── 查询次数统计（今日/本周/本月/累计 + 近 14 天逐日柱图）───

function dayStart(ts: number): number {
  const d = new Date(ts)
  d.setHours(0, 0, 0, 0)
  return d.getTime()
}

/** 本周周一 00:00（zh-CN 口径：周一为一周之始） */
function weekStartTs(): number {
  const d = new Date(dayStart(Date.now()))
  return d.getTime() - ((d.getDay() + 6) % 7) * 86400000
}

function monthStartTs(): number {
  const d = new Date(dayStart(Date.now()))
  d.setDate(1)
  return d.getTime()
}

const stats = computed(() => {
  const today = dayStart(Date.now())
  const week = weekStartTs()
  const month = monthStartTs()
  let day = 0
  let wk = 0
  let mo = 0
  for (const e of history.value) {
    if (e.ts >= today) day += 1
    if (e.ts >= week) wk += 1
    if (e.ts >= month) mo += 1
  }
  return [
    { label: '今日', count: day },
    { label: '本周', count: wk },
    { label: '本月', count: mo },
    { label: '累计', count: history.value.length },
  ]
})

/** 近 N 天逐日查询次数（含今日；本地日历日切日）——趋势抽屉数据源 */
function dailyCounts(n: number): number[] {
  const today = dayStart(Date.now())
  const counts = new Array<number>(n).fill(0)
  for (const e of history.value) {
    const offset = Math.floor((dayStart(e.ts) - (today - (n - 1) * 86400000)) / 86400000)
    if (offset >= 0 && offset < n) counts[offset] += 1
  }
  return counts
}

// ─── 查询趋势抽屉（日粒度柱状图，范围近 7/14/30 天可切）───
// 周粒度/月粒度分桶暂不做：本机流水上限 500 条撑不起跨月深度（柱大多为零），
// 周/月总量已由卡片头徽标覆盖；后端补跨端查询史端点后再评估。

const trendOpen = ref(false)
const trendRange = ref<7 | 14 | 30>(14)
const WEEKDAYS = ['日', '一', '二', '三', '四', '五', '六']
const BAR_MAX_H = 200

const trendDays = computed(() => {
  const n = trendRange.value
  const today = dayStart(Date.now())
  const pad = (x: number) => String(x).padStart(2, '0')
  const counts = dailyCounts(n)
  const max = Math.max(1, ...counts)
  // 日期轴抽稀：7 天全显 / 14 天隔一 / 30 天隔三（末日恒显）
  const step = n <= 7 ? 1 : n <= 14 ? 2 : 4
  return counts.map((count, i) => {
    const d = new Date(today - (n - 1 - i) * 86400000)
    return {
      label: `${d.getMonth() + 1}/${d.getDate()}`,
      full: `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} 周${WEEKDAYS[d.getDay()]}`,
      count,
      h: count ? Math.max(8, Math.round((count / max) * BAR_MAX_H)) : 2,
      showLabel: i % step === 0 || i === n - 1,
    }
  })
})

const trendSummary = computed(() => {
  const days = trendDays.value
  const total = days.reduce((s, d) => s + d.count, 0)
  const peak = days.reduce((m, d) => (d.count > m.count ? d : m), days[0])
  return { total, avg: (total / days.length).toFixed(1), peak: `${peak.label}（${peak.count} 次）` }
})

// ─── 历史筛选（本机即时过滤，客户端口径——不走路由/请求）───

const filterType = ref('')
const filterKeyword = ref('')
// 快捷段+自定义（2026-10-29 升格公共 composable——三页统一形态）
const { preset: datePreset, range: filterRange, apply: applyDatePreset, reset: presetReset } = useDatePresetRange()

/** 时间戳 → 本地日期 YYYY-MM-DD（与 daterange value-format 对齐比较） */
function localDay(ts: number): string {
  const d = new Date(ts)
  const pad = (n: number) => String(n).padStart(2, '0')
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`
}

const filteredHistory = computed(() => {
  const kw = filterKeyword.value.trim().toLowerCase()
  return history.value.filter((e) => {
    if (filterType.value && e.type !== filterType.value) return false
    if (kw && !e.value.toLowerCase().includes(kw)) return false
    if (filterRange.value) {
      const day = localDay(e.ts)
      if (day < filterRange.value[0] || day > filterRange.value[1]) return false
    }
    return true
  })
})

function resetFilters() {
  filterType.value = ''
  filterKeyword.value = ''
  presetReset()
  groupedPage.value = 1
}


// ─── 历史分组视图（2026-10-28 走查批：同查询值合并、组为单位分页+点开明细）───
// 存储仍为追加式流水（统计依赖）；展示层按 类型+值 聚合——组行=汇总（次数/最近），
// children=逐次记录（默认收起，展开见明细）。
interface HistoryGroupRow {
  key: string
  type: string
  value: string
  count: number
  lastTs: number
  children: IntelHistoryEntry[]
}

const groupedHistory = computed<HistoryGroupRow[]>(() => {
  const map = new Map<string, HistoryGroupRow>()
  // filteredHistory 本身时间降序（追加式 unshift）——首见即最近
  for (const e of filteredHistory.value) {
    const key = JSON.stringify([e.type, e.value])
    let g = map.get(key)
    if (!g) {
      g = { key, type: e.type, value: e.value, count: 0, lastTs: e.ts, children: [] }
      map.set(key, g)
    }
    g.count += 1
    g.children.push(e)
  }
  return [...map.values()].sort((a, b) => b.lastTs - a.lastTs)
})

// 客户端分页（组为单位，面板型 20/页——数据全量在内存）
const groupedPageSize = ref(20)
const groupedPage = ref(1)
const pagedGroups = computed(() =>
  groupedHistory.value.slice((groupedPage.value - 1) * groupedPageSize.value, groupedPage.value * groupedPageSize.value),
)

watch([accountId, canQuery, historyKey], resetWorkspace, { flush: 'sync' })
watch([filterType, filterKeyword, filterRange, groupedPageSize], () => { groupedPage.value = 1 })

// ─── 查询 ───

async function query() {
  if (session !== getSessionGeneration()) resetWorkspace()
  if (!canQuery.value || accessDenied.value) return
  const indicator = value.value.trim()
  if (!indicator) {
    ElMessage.warning('请输入查询值')
    return
  }

  const target = { type: intelType.value, value: indicator }
  const historyStorageKey = historyKey.value
  const owner = accountId.value
  const generation = session
  const seq = ++querySeq
  const isCurrent = () => seq === querySeq && generation === getSessionGeneration()
    && owner === accountId.value && canQuery.value && !accessDenied.value
  pendingTarget = target
  loading.value = true
  queryError.value = ''
  if (target.type !== lastType.value || target.value !== lastValue.value) clearResult()
  try {
    const data = await queryIntelApi(target.type, target.value)
    if (!isCurrent()) return
    result.value = data.result
    hasResult.value = true
    stale.value = data.stale
    refreshFailed.value = false
    fetchedAt.value = data.fetched_at
    expiresAt.value = data.expires_at ?? ''
    hitCount.value = data.hit_count ?? 0
    lastType.value = target.type
    lastValue.value = target.value
    const now = Date.now()
    queriedAt.value = new Date(now).toISOString()
    recordHistory(historyStorageKey, { ...target, ts: now, stale: data.stale, hit_count: hitCount.value })
  } catch (err) {
    if (!isCurrent()) return
    const status = (err as { response?: { status?: number } })?.response?.status
    if (status === 403 || (status === 401 && classifySessionLoadError(err) === 'terminal')) {
      accessDenied.value = true
      clearWorkspace()
    } else if (hasResult.value) {
      refreshFailed.value = true
    }
    queryError.value = apiReadError(err, '查询失败，请重试')
  } finally {
    if (isCurrent()) {
      loading.value = false
      pendingTarget = undefined
    }
  }
}

/** 复制原始 JSON（等宽视图内容同源——复制即所得） */
async function copyRaw() {
  if (session !== getSessionGeneration() || !canQuery.value || accessDenied.value || !hasResult.value) return
  try {
    await navigator.clipboard.writeText(JSON.stringify(result.value, null, 2))
    ElMessage.success('已复制结果 JSON')
  } catch {
    ElMessage.error('复制失败，请在 JSON 视图内手动选择复制')
  }
}

function formatTs(ts: number): string {
  return formatDateTime(ts)
}

/** 缓存 TTL 剩余的粗粒度人话表述（一次性快照不计时——刷新/重查即更新） */
function ttlText(iso: string): string {
  if (!iso) return ''
  const ms = new Date(iso).getTime() - Date.now()
  if (ms <= 0) return '已到期'
  const h = ms / 3600000
  if (h >= 48) return `剩 ${Math.floor(h / 24)} 天`
  if (h >= 1) return `剩 ${Math.floor(h)} 小时`
  return `剩 ${Math.max(1, Math.floor(ms / 60000))} 分钟`
}

/** ISO 时间戳的分钟级短展示（缓存至 …） */
function formatIsoMin(iso: string): string {
  return formatDateTimeShort(iso)
}
</script>

<template>
  <div class="fill-page">
    <el-card shadow="never" class="intel-workspace">
      <div v-if="canQuery && !accessDenied" class="intel-columns">
        <aside class="intel-history" aria-labelledby="intel-history-title">
          <h2 id="intel-history-title" class="intel-history-title text-base font-semibold">本机最近查询</h2>
          <el-button
            class="intel-history-toggle" :aria-expanded="historyOpen" aria-controls="intel-history-panel"
            @click="historyOpen = !historyOpen"
          >{{ historyOpen ? '收起本机历史' : '展开本机历史' }}</el-button>
          <div id="intel-history-panel" class="intel-history-panel" :class="{ 'is-open': historyOpen }">
            <div class="flex flex-wrap items-center gap-x-3 gap-y-1 text-xs text-[var(--el-text-color-secondary)]">
              <span v-for="s in stats" :key="s.label">{{ s.label }} <strong>{{ s.count }}</strong> 次</span>
              <el-button link type="primary" size="small" @click="trendOpen = true">查询趋势</el-button>
            </div>

            <div class="intel-history-filters">
              <el-select v-model="filterType" aria-label="历史查询类型" placeholder="全部类型" clearable>
                <el-option label="全部类型" value="" />
                <el-option v-for="(label, kind) in TYPE_LABELS" :key="kind" :label="label" :value="kind" />
              </el-select>
              <el-input v-model="filterKeyword" aria-label="历史关键字" placeholder="查询值关键字" clearable />
              <el-radio-group
                :model-value="datePreset" size="small" aria-label="历史查询日期"
                @update:model-value="applyDatePreset"
              >
                <el-radio-button value="">全部</el-radio-button>
                <el-radio-button value="7d">近 7 天</el-radio-button>
                <el-radio-button value="30d">近 30 天</el-radio-button>
                <el-radio-button value="custom">自定义</el-radio-button>
              </el-radio-group>
              <el-date-picker
                v-if="datePreset === 'custom'"
                v-model="filterRange" type="daterange" value-format="YYYY-MM-DD" format="MM-DD"
                start-placeholder="起始日期" end-placeholder="结束日期" class="intel-daterange"
              />
              <el-button v-if="filterType || filterKeyword || datePreset" size="small" @click="resetFilters">重置历史筛选</el-button>
            </div>

            <ul v-if="pagedGroups.length" class="intel-history-list">
              <li v-for="group in pagedGroups" :key="group.key">
                <button
                  type="button" class="intel-history-entry" :aria-label="`回填 ${TYPE_LABELS[group.type]} ${group.value}`"
                  @click="rerun(group)"
                >
                  <span class="intel-history-value"><el-tag size="small" effect="plain">{{ TYPE_LABELS[group.type] }}</el-tag> {{ group.value }}</span>
                  <span class="intel-history-meta">
                    最近 {{ formatTs(group.lastTs) }} · {{ group.count }} 次
                    <span v-if="group.children[0]?.stale"> · 陈旧缓存</span>
                  </span>
                </button>
                <details v-if="group.count > 1" class="intel-history-occurrences">
                  <summary>逐次查询</summary>
                  <ul>
                    <li v-for="(entry, index) in group.children" :key="index">
                      {{ formatTs(entry.ts) }}<span v-if="entry.stale"> · 陈旧缓存</span>
                      <span v-else-if="entry.hit_count > 0"> · 缓存计数 {{ entry.hit_count }}</span>
                    </li>
                  </ul>
                </details>
              </li>
            </ul>
            <el-empty
              v-else :description="history.length ? '无匹配记录' : '暂无记录'"
              :image-size="54"
            />
            <el-pagination
              v-if="groupedHistory.length" v-model:current-page="groupedPage" v-model:page-size="groupedPageSize"
              class="intel-history-pagination" size="small" :page-sizes="[20, 50, 100]"
              :total="groupedHistory.length" layout="total, sizes, prev, next"
            />
          </div>
        </aside>

        <section class="intel-query" aria-labelledby="intel-query-title">
          <h1 id="intel-query-title" class="mb-4 text-xl font-semibold">情报查询</h1>
          <form class="intel-query-form" @submit.prevent="query">
            <el-select v-model="intelType" aria-label="查询类型">
              <el-option v-for="(label, kind) in TYPE_LABELS" :key="kind" :label="label" :value="kind" />
            </el-select>
            <el-input
              ref="queryInput" v-model="value" aria-label="查询值" :placeholder="`查询值（${TYPE_LABELS[intelType]}）`"
              maxlength="200" data-testid="intel-value"
            />
            <el-button
              type="primary" native-type="submit" :loading="loading" data-testid="intel-query"
            >{{ hasResult || queryError ? '重新查询' : '查询' }}</el-button>
          </form>
          <p v-if="loading" class="my-3" role="status">正在获取情报…</p>
          <el-alert v-if="queryError" class="my-3" :title="queryError" type="error" :closable="false" />
          <section v-if="hasResult" class="intel-result">
            <h2 class="text-base font-semibold">查询结果</h2>
            <p class="intel-result-target">{{ TYPE_LABELS[lastType] ?? lastType }} · {{ lastValue }}</p>
            <div class="intel-result-meta">
              <span>来源：情报查询服务</span>
              <span>本次查询：{{ formatDateTime(queriedAt) }}</span>
              <span>数据获取：{{ formatDateTime(fetchedAt) }}</span>
              <span v-if="expiresAt">缓存至 {{ formatIsoMin(expiresAt) }}（{{ ttlText(expiresAt) }}）</span>
              <span v-if="hitCount > 0">缓存计数 {{ hitCount }}</span>
              <el-tag v-if="stale" type="warning" size="small">过期缓存（本次返回最近缓存结果）</el-tag>
            </div>
            <p v-if="refreshFailed" class="intel-stale-result" role="status">刷新失败，仍显示上次结果</p>
            <div class="intel-result-actions">
              <el-radio-group v-model="resultView" aria-label="结果格式" size="small">
                <el-radio-button value="pretty">结构化</el-radio-button>
                <el-radio-button value="raw">JSON</el-radio-button>
              </el-radio-group>
              <el-button size="small" @click="copyRaw">复制结果 JSON</el-button>
            </div>
            <div v-if="resultView === 'pretty'" class="intel-result-body">
              <IntelResult :data="result" />
            </div>
            <pre v-else class="intel-result-body intel-result-raw">{{ JSON.stringify(result, null, 2) }}</pre>
          </section>
          <el-empty v-else-if="!queryError && !loading" description="输入查询值开始" :image-size="60" />
        </section>
      </div>
      <el-alert
        v-else type="error" :closable="false" :title="queryError || '无权查看，请联系管理员'"
      />
    </el-card>

    <!-- 查询趋势抽屉：日粒度柱状图（近 7/14/30 天）——周/月分桶见 script 注记 -->
    <el-drawer v-model="trendOpen" title="查询趋势" size="min(560px, 100%)">
      <div class="flex flex-wrap items-center justify-between gap-2 mb-3">
        <el-radio-group v-model="trendRange" size="small">
          <el-radio-button :value="7">近 7 天</el-radio-button>
          <el-radio-button :value="14">近 14 天</el-radio-button>
          <el-radio-button :value="30">近 30 天</el-radio-button>
        </el-radio-group>
        <span class="text-xs text-gray-500">
          共 {{ trendSummary.total }} 次 · 日均 {{ trendSummary.avg }} · 峰值 {{ trendSummary.peak }}
        </span>
      </div>
      <!-- 纯 CSS 柱状图（无 canvas 时序依赖，任意视口/暗色直渲染） -->
      <div class="flex items-end gap-[6px] h-[268px] border-b pb-0" style="border-color: var(--el-border-color-lighter)">
        <div
          v-for="d in trendDays" :key="d.full"
          class="flex-1 flex flex-col items-center justify-end h-full group"
          :title="`${d.full}：${d.count} 次`"
        >
          <span class="text-[10px] leading-[14px] h-[14px]" :class="d.count ? 'text-gray-500' : 'invisible'">{{ d.count || '0' }}</span>
          <div
            class="w-full max-w-[26px] rounded-t"
            :class="d.count ? 'bar-on group-hover:opacity-80' : 'bar-off'"
            :style="{ height: d.h + 'px' }"
          />
          <span class="text-[10px] leading-[16px] h-[16px] text-gray-400">{{ d.showLabel ? d.label : '' }}</span>
        </div>
      </div>
      <div class="text-xs text-gray-400 mt-3">口径：本机流水按本地日历日聚合，含今日；悬停柱体查看逐日次数。</div>
    </el-drawer>
  </div>
</template>

<style scoped>
.intel-workspace {
  container-type: inline-size;
}

.intel-columns {
  display: grid;
  flex: 1;
  min-height: 0;
  grid-template-columns: minmax(0, 18rem) minmax(0, 1fr);
  gap: 20px;
}

.intel-history,
.intel-query {
  min-width: 0;
  overflow-y: auto;
  padding: 4px;
}

.intel-history {
  padding-inline-end: 16px;
  border-inline-end: 1px solid var(--el-border-color-lighter);
}

.intel-history-toggle.el-button {
  display: none;
}

.intel-history-panel,
.intel-history-filters,
.intel-history-list {
  display: grid;
  gap: 8px;
}

.intel-history-panel {
  margin-top: 8px;
}

.intel-history-filters {
  grid-template-columns: minmax(0, 1fr);
  justify-items: start;
}

.intel-history-filters .el-radio-group,
.intel-history-pagination {
  flex-wrap: wrap;
}

.intel-history-filters .intel-daterange {
  width: 100%;
}

.intel-daterange :deep(.el-range-input) {
  min-width: 0;
}

.intel-history-list {
  margin: 0;
  padding: 0;
  list-style: none;
}

.intel-history-list > li {
  border: 1px solid var(--el-border-color-lighter);
  border-radius: var(--el-border-radius-base);
}

.intel-history-entry {
  display: grid;
  width: 100%;
  min-width: 0;
  gap: 4px;
  padding: 8px;
  border: 0;
  border-radius: inherit;
  background: transparent;
  color: var(--el-text-color-primary);
  cursor: pointer;
  text-align: start;
}

.intel-history-entry:hover {
  background: var(--el-fill-color-light);
}

.intel-history-entry:focus-visible,
.intel-history-occurrences summary:focus-visible {
  outline: 2px solid var(--el-color-primary);
  outline-offset: -2px;
}

.intel-history-value,
.intel-result-target {
  overflow-wrap: anywhere;
}

.intel-history-meta,
.intel-history-occurrences,
.intel-result-meta {
  font-size: 12px;
  color: var(--el-text-color-secondary);
}

.intel-history-occurrences {
  padding: 0 8px 8px;
}

.intel-history-occurrences summary {
  cursor: pointer;
}

.intel-query-form {
  display: grid;
  grid-template-columns: 7rem minmax(0, 24rem) max-content;
  align-items: center;
  gap: 8px;
}

.intel-result {
  display: grid;
  gap: 8px;
  margin-block-start: 16px;
}

.intel-result-meta,
.intel-result-actions {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 8px 12px;
}

.intel-result-actions .el-button {
  margin: 0;
}

.intel-stale-result {
  color: var(--el-color-warning-dark-2);
}

.intel-result-body {
  min-width: 0;
  padding: 8px;
  border-radius: var(--el-border-radius-base);
  background: var(--el-fill-color-light);
}

.intel-result-raw {
  overflow-wrap: anywhere;
  white-space: pre-wrap;
}

@container (max-width: 46rem) {
  .intel-columns {
    display: block;
    overflow-y: auto;
  }

  .intel-history,
  .intel-query {
    overflow: visible;
  }

  .intel-history {
    margin-block-end: 12px;
    padding-block-end: 12px;
    padding-inline-end: 4px;
    border-inline-end: 0;
    border-block-end: 1px solid var(--el-border-color-lighter);
  }

  .intel-history-title {
    position: absolute;
    width: 1px;
    height: 1px;
    overflow: hidden;
    clip-path: inset(50%);
  }

  .intel-history-toggle.el-button {
    display: inline-flex;
  }

  .intel-history-panel:not(.is-open) {
    display: none;
  }

  .intel-query-form {
    grid-template-columns: minmax(0, 1fr);
    justify-items: start;
  }

  .intel-query-form .el-input {
    width: 100%;
  }
}

/* 趋势柱状图配色（EP 变量，暗色自适应） */
.bar-on {
  background: var(--el-color-primary-light-3);
}

.bar-off {
  background: var(--el-fill-color-darker);
}
</style>
