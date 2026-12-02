<template>
  <div class="fill-page">
    <!-- 一屏一卡：不立卡头（面包屑+菜单已定位）；分组语义以卡内小节标题承载（ui-card-header 纪律） -->
    <el-card shadow="never" class="!flex-none">
      <div class="mb-2">
        <span class="text-13px font-medium">存储与上传</span>
        <span class="text-xs text-gray-400 ml-2">
          影响所有用户的上传行为 · 保存后立即生效 · 仅超级管理员可修改
        </span>
      </div>

      <!-- 内联控件形态（业界设置页主流：控件直接在行上，无逐行按钮/对话框）——
           脏状态由底部保存条统一提交；描述收 ? 悬停 -->
      <el-form label-position="left" label-width="200px" class="!mt-1" :disabled="!canEdit">
        <el-form-item v-for="row in viewRows" :key="row.key" class="!mb-2 !py-1">
          <template #label>
            <span class="inline-flex items-center gap-1">
              {{ row.meta.title }}
              <el-tooltip
                :content="`${row.meta.desc}${row.meta.hardLimit ? `（范围：${row.meta.hardLimit}）` : ''}`"
                placement="top"
              >
                <Icon icon="mdi:help-circle-outline" :height="14" class="text-gray-300 hover:text-gray-400 cursor-help" />
              </el-tooltip>
            </span>
          </template>
          <div class="flex items-center justify-between gap-3 w-full">
            <div class="flex items-center gap-2 min-w-0 flex-wrap">
              <!-- bytes：数字输入 + 实时换算 -->
              <template v-if="row.meta.control === 'bytes'">
                <el-input-number
                  v-model="drafts[row.key]!.num"
                  :min="1" :max="104857600" :controls="false" size="small" style="width: 130px"
                  :data-testid="`setting-input-${row.key}`"
                />
                <span class="text-xs text-gray-400">≈ {{ fmtBytes(drafts[row.key]!.num) }}</span>
              </template>
              <!-- 个数/天数：数字输入 -->
              <el-input-number
                v-else-if="row.meta.control === 'count' || row.meta.control === 'days'"
                v-model="drafts[row.key]!.num"
                :min="1" :max="row.meta.control === 'days' ? 365 : (row.meta.maxCount ?? 100)"
                :controls="false" size="small" style="width: 110px"
                :data-testid="`setting-input-${row.key}`"
              />
              <!-- MIME 白名单：多选 -->
              <el-select
                v-else-if="row.meta.control === 'mime'"
                v-model="drafts[row.key]!.mime"
                multiple filterable collapse-tags collapse-tags-tooltip allow-create
                default-first-option placeholder="输入或从预设选择"
                size="small" style="width: 320px" class="!w-[320px]"
                :data-testid="`setting-input-${row.key}`"
              >
                <el-option v-for="m in presetMimes" :key="m" :label="m" :value="m" />
              </el-select>
              <span v-else class="text-14px">{{ drafts[row.key]!.text }}</span>

              <span class="text-xs text-gray-300">/ 初始 {{ row.meta.formatPrimary(row.default_value) }}</span>

              <!-- 恢复默认：有覆盖且值≠出厂时出现 -->
              <el-tooltip content="删除运行时覆盖，回到系统出厂值" placement="top">
                <el-button
                  v-if="row.source === 'kv' && row.isCustomized"
                  link type="warning" size="small"
                  :disabled="busy"
                  data-testid="setting-reset"
                  @click="resetRow(row)"
                >恢复默认</el-button>
              </el-tooltip>

              <el-tag v-if="row.source === 'kv' && row.isCustomized" type="success" size="small" effect="plain">已自定义</el-tag>
              <el-tag v-else size="small" effect="plain" type="info">默认</el-tag>

              <!-- 逐键结果行内呈现（§6 key/base_version/draft_value/outcome/error）：冲突/校验错/待刷新显式区分 -->
              <template v-if="outcomes[row.key]">
                <el-tag
                  v-if="outcomes[row.key]!.type === 'conflict'"
                  type="warning" size="small" effect="plain"
                  data-testid="setting-conflict"
                >已被他人修改</el-tag>
                <el-tag
                  v-else-if="outcomes[row.key]!.type === 'pending-refresh'"
                  type="warning" size="small" effect="plain"
                  data-testid="setting-pending-refresh"
                >已保存，待刷新</el-tag>
                <el-tag v-else type="danger" size="small" effect="plain" data-testid="setting-error">保存失败</el-tag>
                <span
                  class="text-xs"
                  :class="outcomes[row.key]!.type === 'error' ? 'text-red-400' : 'text-gray-400'"
                  data-testid="setting-outcome-message"
                >{{ outcomes[row.key]!.message }}</span>
                <el-button
                  v-if="rowResolve(row.key)"
                  link type="primary" size="small"
                  :disabled="busy"
                  data-testid="setting-resolve"
                  @click="resolveRow(row.key)"
                >{{ rowResolve(row.key) }}</el-button>
              </template>
            </div>
            <el-tooltip v-if="!canEdit" content="需超级管理员权限" placement="top">
              <span class="text-xs text-gray-400">只读</span>
            </el-tooltip>
          </div>
        </el-form-item>
      </el-form>

      <!-- 本批保存结果行内汇总（status/aria-live）：与保存条无关位置，纯冲突/全完成时仍可见；
           只按本批键真实应答+权威回读归类，缺失/在途不宣称已生效，全失败无部分成功措辞 -->
      <div
        v-if="batchSummary"
        role="status"
        aria-live="polite"
        class="text-xs mt-2 flex flex-wrap items-center gap-x-3 gap-y-1"
        data-testid="setting-batch-summary"
      >
        <span v-if="batchSummary.saved.length" data-testid="setting-batch-saved">
          已保存 {{ batchSummary.saved.length }} 项（{{ batchSummary.saved.join('、') }}）
        </span>
        <span v-if="batchSummary.conflicted.length" data-testid="setting-batch-conflicted" class="text-orange-500">
          版本冲突 {{ batchSummary.conflicted.length }} 项（{{ batchSummary.conflicted.join('、') }}，草稿已保留，采纳最新值后可重试）
        </span>
        <span v-if="batchSummary.failed.length" data-testid="setting-batch-failed" class="text-red-400">
          保存失败 {{ batchSummary.failed.length }} 项（{{ batchSummary.failed.join('、') }}）
        </span>
        <span v-if="batchSummary.pendingRefresh.length" data-testid="setting-batch-pending">
          已保存待刷新 {{ batchSummary.pendingRefresh.length }} 项（{{ batchSummary.pendingRefresh.join('、') }}）
        </span>
      </div>

      <!-- 脏状态保存条：内联改动统一提交（业界脏保存条惯例） -->
      <div
        v-if="dirtyKeys.length"
        class="sticky bottom-0 -mx-4 px-4 py-2 flex items-center justify-between bg-[var(--el-color-primary-light-9)] dark:bg-gray-800 border-t border-[var(--el-color-primary-light-7)] rounded-b-[var(--el-card-border-radius)]"
      >
        <span class="text-xs" data-testid="setting-dirty-bar">
          {{ dirtyKeys.length }} 项未保存（{{ dirtyTitles }}）
        </span>
        <div class="flex items-center gap-2">
          <el-button size="small" @click="discardDrafts">放弃更改</el-button>
          <el-button type="primary" size="small" :loading="saving" :disabled="busy" data-testid="setting-save" @click="saveDirty">
            保存更改
          </el-button>
        </div>
      </div>

      <el-empty v-if="!loading && !settings.length" description="未读取到设置项" :image-size="60" />
      <div v-if="settings.length" class="text-xs text-gray-300 mt-2">
        设置键：{{ settings.map((s) => s.key).join(' · ') }}
      </div>
    </el-card>
  </div>
</template>

<script setup lang="ts">
/**
 * 系统设置管理页（B5-6 建；2026-11-03 重设计二轮——水平表单的值区改「内联控件+
 * 脏保存条」：控件直接在行上，改动经底部保存条统一提交，废除逐行按钮+对话框
 * ——业界设置页主流（Vercel/Linear/GitHub Developer settings）。
 * 语义修正：「默认/已自定义」标签按 value↔default_value 深比较（后端本批暴露
 * default_value——原 source=kv 恒显已自定义，值改回默认也误导）；「恢复默认」
 * 调 reset 端点删覆盖行回出厂值。
 * 逐键写会话（P6 §6 key/base_version/draft_value/outcome/error）：保存按点击时
 * 快照逐键提交（mime 数组复制）+ KV 键附 expected_version（用户实际所见版本，
 * config 键无版本不传）；过期=400+固定文案按冲突行内呈现（与普通校验共享
 * ErrInvalidParams 码，只按文案区分），留草稿见对方新值，显式采纳后才可重提，
 * 不自动重试；成功键置待刷新，权威回读成功才更新基线（保存中改稿保留为带可信
 * 版本的脏编辑）；失败键基线冻结（背景读不静默换基线）；回读 GET 失败保持待
 * 刷新且再保存不重发已成功写。合并 GET 不统一清输入；reset 回读只清未被继续
 * 修改的本键。会话代次/撤权即清草稿并使迟到与待发写无效（既有惯法）。
 * 元信息映射 META=展示层 SSOT（标题/描述/控件类型/格式化）；新增 catalog 键须
 * 同步补行（缺省优雅降级=显示 key+后端描述）。raw key 集中卡底脚注。
 */
import { ref, computed, reactive, watch, onMounted, onActivated, onDeactivated, onScopeDispose } from 'vue'
import {
  ElCard, ElForm, ElFormItem, ElTag, ElButton, ElTooltip, ElMessageBox,
  ElInputNumber, ElSelect, ElOption, ElMessage, ElEmpty,
} from 'element-plus'
import { Icon } from '@iconify/vue/offline'
import request from '@vea/request'
import { getSessionGeneration, onSessionGenerationChange } from '@/common/auth/tokenStorage'
import { useUserStoreWithOut } from '@/store/modules/user'

defineOptions({ name: 'system_setting' })

interface SettingRow {
  key: string
  value: unknown
  default_value?: unknown
  source: string
  min_editor_tier: string
  description: string
  updated_by?: string
  updated_at?: string
  version?: number
}

type Control = 'bytes' | 'count' | 'days' | 'mime' | 'text'

/** 人话元信息映射（展示层 SSOT） */
interface SettingMeta {
  title: string
  desc: string
  control: Control
  maxCount?: number
  hardLimit?: string
  formatPrimary: (v: unknown) => string
}

function fmtBytes(n: number): string {
  if (n >= 1048576) return `${(n / 1048576).toFixed(n % 1048576 === 0 ? 0 : 1)} MB`
  if (n >= 1024) return `${(n / 1024).toFixed(1)} KB`
  return `${n} B`
}

const META: Record<string, SettingMeta> = {
  'storage.max_upload_bytes': {
    title: '单文件大小上限',
    desc: '每个上传文件的最大体积。调小可防止超大文件占满存储空间；上传超过此大小的文件会被直接拒绝。',
    control: 'bytes',
    hardLimit: '1 字节 – 100 MB（硬顶，无法调更高）',
    formatPrimary: (v) => fmtBytes(Number(v)),
  },
  'storage.max_attachments_per_ticket': {
    title: '单个工单附件数上限',
    desc: '一张工单最多可以附带多少个文件。超出后需先删除已有附件才能继续添加。',
    control: 'count',
    maxCount: 100,
    hardLimit: '1 – 100 个（硬顶）',
    formatPrimary: (v) => `${v} 个`,
  },
  'storage.max_presign_batch': {
    title: '单次批量上传数上限',
    desc: '用户一次操作（如批量添加附件）最多能同时发起多少个文件的上传请求。数值越大，单次批量上传越方便，但服务端瞬时压力也越大。',
    control: 'count',
    maxCount: 100,
    hardLimit: '1 – 100 个（硬顶）',
    formatPrimary: (v) => `${v} 个/次`,
  },
  'storage.allowed_mime_types': {
    title: '允许上传的文件类型',
    desc: '白名单机制：只有列表中的文件类型允许上传。可执行程序、HTML、SVG 属于服务端硬黑名单，任何人都无法放行。',
    control: 'mime',
    hardLimit: '至少 1 种；黑名单类型不可加入',
    formatPrimary: (v) => `${Array.isArray(v) ? v.length : 0} 种类型`,
  },
  'storage.orphan_gc_days': {
    title: '未确认文件的自动清理天数',
    desc: '用户点了上传、但最终没有提交保存的文件（如上传附件后放弃提交工单），会先以「待确认」状态暂存；超过此天数仍无人认领的，系统自动删除以回收存储空间。',
    control: 'days',
    hardLimit: '1 – 365 天',
    formatPrimary: (v) => `${v} 天`,
  },
}

const presetMimes = [
  'image/jpeg', 'image/png', 'image/webp', 'image/gif',
  'application/pdf', 'text/plain', 'application/zip',
  'application/msword', 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
]

const userStore = useUserStoreWithOut()
// 可编辑权限随会话响应（撤权即清场——下方 watch）
const canEdit = computed(() => userStore.hasPermission('system:setting:update'))

const settings = ref<SettingRow[]>([])
const loading = ref(false)
const saving = ref(false)

/** 草稿：每键一份可编辑副本（num=数值类/text=兜底/mime=列表） */
const drafts = reactive<Record<string, { num: number; text: string; mime: string[] }>>({})

/** 服务端过期冲突的唯一判据：400 + 固定文案（ErrInvalidParams 码与普通校验共享，不可按任意 400/码值分类） */
const STALE_CONFLICT_MESSAGE = '设置已被并发修改，请刷新后重试'

/** 逐键结果（§6 outcome/error）：冲突/普通校验错/已保存待刷新 行内显式区分 */
interface KeyOutcome {
  type: 'conflict' | 'error' | 'pending-refresh'
  message: string
  /** conflict 专属：尚无服务端快照（回执 GET 失败）——显式动作先刷新，不虚构对方值 */
  needsSnapshot?: boolean
}
const outcomes = reactive<Record<string, KeyOutcome>>({})
/** 本批保存结果行内汇总（§6 outcome/error 的批次视图）：持有本批实际 POST 成功键
 * 与冲突/失败键，按现有 awaitingReadback 动态分类——行内刷新实际回读后待刷新即转
 * 已确认；仅本批（无跨批记账）；GET 失败/缺对应键不宣称已生效；换号/失活/新批
 * 开始即清 */
interface BatchSummary {
  saved: string[]
  conflicted: string[]
  failed: string[]
  pendingRefresh: string[]
}
const keyTitle = (key: string) => META[key]?.title ?? key
const batchKeys = ref<string[]>([])
const batchConflicted = ref<string[]>([])
const batchFailed = ref<string[]>([])
const batchSummary = computed<BatchSummary | null>(() => {
  if (!batchKeys.value.length && !batchConflicted.value.length && !batchFailed.value.length) return null
  return {
    saved: batchKeys.value.filter((key) => !awaitingReadback.has(key)).map(keyTitle),
    conflicted: batchConflicted.value.map(keyTitle),
    failed: batchFailed.value.map(keyTitle),
    pendingRefresh: batchKeys.value.filter((key) => awaitingReadback.has(key)).map(keyTitle),
  }
})
/** 明确成功写、待权威回读的键：回读成功前不参与重提（再次保存不重发已成功写） */
const awaitingReadback = reactive(new Set<string>())
/** 本次提交快照（key→提交值）：判定「保存中改稿」——提交值=点击时复制 */
const submittedSnapshot = new Map<string, unknown>()
/** reset 在途草稿快照（key→JSON）：回读只清未被继续修改的本键 */
const resetInFlight = new Map<string, string>()

// 会话代次订阅/撤销（tokenStorage 代次订阅＋dispose 退订）：换号即时清旧草稿/
// 在途状态（不等迟到回包），迟到与待发写由代次/页序守卫失效
let session = getSessionGeneration()
let pageSeq = 0
/** 页面级读写串行门：读/保存/reset/确认任一在途即忙——上层操作就地让路
 * （旧读在途时保存 0 次发送），编辑控件不受限；写后回读在同一操作内顺序执行。
 * 门按持有者 pageSeq 归属：旧操作 finally 只释自己的门，不误放新操作 */
const busy = ref(false)
let busySeq = -1
function acquireBusy(seq: number): boolean {
  if (busy.value) return false
  busy.value = true
  busySeq = seq
  return true
}
function releaseBusy(seq: number) {
  if (busySeq === seq) {
    busy.value = false
    busySeq = -1
  }
}
const isCurrent = (seq: number) => seq === pageSeq && session === getSessionGeneration()
function invalidatePending() {
  releaseBusy(pageSeq) // 先释放旧持有者的门：换号/失活后新会话操作不被旧挂起请求占门（旧 finally 按 seq 归属判断，不误放新门）
  pageSeq++
  saving.value = false
  loading.value = false
  // 失活/换号就地清本批汇总（clearWorkspace 经此覆盖），迟到回包不得回填
  batchKeys.value = []
  batchConflicted.value = []
  batchFailed.value = []
}
function clearWorkspace() {
  invalidatePending()
  settings.value = []
  for (const key of Object.keys(drafts)) delete drafts[key]
  for (const key of Object.keys(outcomes)) delete outcomes[key]
  awaitingReadback.clear()
  submittedSnapshot.clear()
  resetInFlight.clear()
}
/** 回填点守现势：换号即清场（撤权由 canEdit watch 清场），false=迟到回包不得写入 */
function guardBackfill(seq: number): boolean {
  if (isCurrent(seq)) return true
  if (session !== getSessionGeneration()) clearWorkspace()
  return false
}
/** 写动作发起点守卫：现势编辑权限+会话/页内代次——失效即清场 */
function guardOperate(seq: number): boolean {
  if (!canEdit.value) { clearWorkspace(); return false }
  return guardBackfill(seq)
}
watch(canEdit, (now) => { if (!now) clearWorkspace() })
const offGenerationChange = onSessionGenerationChange(() => {
  session = getSessionGeneration()
  clearWorkspace()
})

const viewRows = computed(() =>
  settings.value.map((r) => {
    const meta = META[r.key] ?? {
      title: r.key,
      desc: r.description,
      control: 'text' as Control,
      formatPrimary: (v: unknown) => String(v),
    }
    const isCustomized = r.default_value !== undefined
      && JSON.stringify(normalize(r.value)) !== JSON.stringify(normalize(r.default_value))
    return { ...r, meta, isCustomized }
  }),
)

/** 归一化比较（JSON 深比较——数组排序后比较，MIME 顺序无语义） */
function normalize(v: unknown): unknown {
  if (Array.isArray(v)) return [...v].sort()
  return v
}

const dirtyKeys = computed(() =>
  settings.value
    .filter((r) => {
      // 冲突/待刷新键冻结：显式处理（采纳/回读）前不得再发，不自动重试
      if (awaitingReadback.has(r.key)) return false
      const o = outcomes[r.key]
      if (o?.type === 'conflict') return false
      return isDraftDirty(r.key, r.value)
    })
    .map((r) => r.key),
)

const dirtyTitles = computed(() =>
  dirtyKeys.value.map((k) => META[k]?.title ?? k).join('、'),
)

/** 草稿与给定基线值的脏比较（MIME 数组序无语义） */
function isDraftDirty(key: string, baseValue: unknown): boolean {
  const meta = META[key]
  const d = drafts[key]
  if (!meta || !d) return false
  if (meta.control === 'mime') return JSON.stringify(normalize(d.mime)) !== JSON.stringify(normalize(baseValue))
  if (meta.control === 'text') return d.text !== String(baseValue)
  return d.num !== Number(baseValue)
}

/** 提交值：mime 数组复制（保存中原地编辑不得混入在途提交） */
function draftSubmitValue(key: string): unknown {
  const meta = META[key]
  const d = drafts[key]
  if (meta?.control === 'mime') return [...d.mime]
  if (meta?.control === 'text') return d.text
  return d.num
}

/** 草稿是否与给定值一致（同 isDraftDirty 口径） */
function draftMatches(key: string, v: unknown): boolean {
  const meta = META[key]
  const d = drafts[key]
  if (!meta || !d) return false
  if (meta.control === 'mime') return JSON.stringify(normalize(d.mime)) === JSON.stringify(normalize(v))
  if (meta.control === 'text') return d.text === String(v)
  return d.num === Number(v)
}

function reseedKey(key: string, r: SettingRow) {
  const meta = META[key]
  if (meta?.control === 'mime') {
    drafts[key] = { num: 0, text: '', mime: Array.isArray(r.value) ? [...r.value] : [] }
  } else if (meta && meta.control !== 'text') {
    drafts[key] = { num: Number(r.value) || 0, text: '', mime: [] }
  } else {
    drafts[key] = { num: 0, text: String(r.value ?? ''), mime: [] }
  }
}

/** 行内对方值描述：MIME 列具体当前类型（仅个数不足辨），其余按控件格式化 */
function describeValue(key: string, v: unknown): string {
  const meta = META[key]
  if (meta?.control === 'mime' && Array.isArray(v)) return v.length ? v.join('、') : '（空列表）'
  return meta?.formatPrimary(v) ?? String(v)
}

/**
 * 合并服务端快照（不统一 refresh/seedDrafts 清输入——§6）：
 * 仅明确成功回读的键更新基线；失败键基线冻结（背景读不静默换基线）；
 * 脏草稿基线冻结（提交版本须为用户实际所见）；冲突键基线取服务端真值（对方新值可见）、草稿保留；
 * 本次确返回该键才解锁冲突快照——未返回的键保留原行与待读取态（现合同 List 返回
 * 全 catalog，缺失≠删除/默认，不引入删建比较）。
 */
function applyServerRows(rows: SettingRow[], reseedKeys: string[] = []) {
  const oldByKey = new Map(settings.value.map((r) => [r.key, r]))
  const newByKey = new Map(rows.map((r) => [r.key, r]))
  const frozen = new Set<string>()
  for (const [key, old] of oldByKey) {
    if (awaitingReadback.has(key)) continue // 成功回读：基线取服务端真值
    const o = outcomes[key]
    if (o?.type === 'conflict') { // 冲突：拿到快照才解锁展示与采纳
      if (newByKey.has(key)) {
        o.needsSnapshot = false
        o.message = `他人已改为 ${describeValue(key, newByKey.get(key)!.value)}，采纳后可重试`
      }
      continue // 未返回本键：保持待读取，不虚构、不解锁
    }
    if (reseedKeys.includes(key)) continue
    if (o?.type === 'error' || isDraftDirty(key, old.value)) {
      frozen.add(key) // 失败/脏输入：基线冻结，保留草稿
    }
  }
  // 合并：既有键按原次序取新行，本次未返回的键保留原行；新增键按返回顺序追加
  const merged: SettingRow[] = []
  const seen = new Set<string>()
  for (const [key, old] of oldByKey) {
    seen.add(key)
    merged.push(frozen.has(key) ? old : newByKey.get(key) ?? old)
  }
  for (const r of rows) {
    if (!seen.has(r.key)) merged.push(r)
  }
  settings.value = merged
  for (const r of settings.value) {
    const key = r.key
    const served = newByKey.has(key) // 本次真正返回的键才可作权威回读
    if (awaitingReadback.has(key)) {
      if (!served) continue // 缺失键：保留的旧行不作权威回读，待刷新态保留
      // 权威回读：无继续改稿→采纳服务端值；有→保留为带可信版本的脏编辑
      awaitingReadback.delete(key)
      delete outcomes[key]
      const snapshot = submittedSnapshot.get(key)
      submittedSnapshot.delete(key)
      if (snapshot === undefined || draftMatches(key, snapshot)) reseedKey(key, r)
    } else if (reseedKeys.includes(key)) {
      if (!served) continue // reset 回执未含本键：待回执保留，不清理
      // reset 回读：仅回填发起后未被继续修改的本键
      const snapshot = resetInFlight.get(key)
      resetInFlight.delete(key)
      delete outcomes[key]
      submittedSnapshot.delete(key)
      awaitingReadback.delete(key)
      const d = drafts[key]
      const unchanged = snapshot === undefined || (d !== undefined
        && snapshot === JSON.stringify({ num: d.num, text: d.text, mime: [...d.mime].sort() }))
      if (unchanged) reseedKey(key, r)
    } else {
      const old = oldByKey.get(key)
      const wasDirty = old !== undefined && isDraftDirty(key, old.value)
      if (!frozen.has(key) && !wasDirty) reseedKey(key, r)
    }
  }
  for (const key of [...submittedSnapshot.keys(), ...resetInFlight.keys()]) {
    if (!settings.value.some((r) => r.key === key)) {
      submittedSnapshot.delete(key)
      resetInFlight.delete(key)
    }
  }
}

function discardDrafts() {
  for (const key of Object.keys(drafts)) {
    if (awaitingReadback.has(key)) continue // 已成功写待回读：保持待刷新，不回退旧基线
    delete outcomes[key]
    const r = settings.value.find((row) => row.key === key)
    if (r) reseedKey(key, r)
  }
  ElMessage.info('已放弃未保存的更改')
}

/** 行内显式动作：无快照先刷新；待刷新=刷新；有快照冲突=采纳新基线（保留草稿，恢复重提资格） */
function rowResolve(key: string): string {
  const o = outcomes[key]
  if (!o) return ''
  if (o.type === 'pending-refresh') return '刷新'
  if (o.type === 'conflict') return o.needsSnapshot ? '刷新' : '保留我的修改'
  return ''
}

function resolveRow(key: string) {
  if (busy.value) return // 页面忙：就地让路（按钮同步可见禁用）
  const o = outcomes[key]
  if (!o || o.type === 'error') return
  if (o.type === 'pending-refresh' || (o.type === 'conflict' && o.needsSnapshot)) {
    void refresh()
    return
  }
  delete outcomes[key]
}

/** 实际读取+合并（由持锁的页面操作或 refresh 串行门内调用） */
async function runRefresh(opts: { quiet?: boolean; reseedKeys?: string[] } = {}) {
  const seq = pageSeq
  loading.value = true
  try {
    const data = await request.get('/api/v1/system/settings')
    if (!guardBackfill(seq)) return false
    applyServerRows(data as unknown as SettingRow[], opts.reseedKeys ?? [])
    return true
  } catch {
    if (!opts.quiet && isCurrent(seq)) ElMessage.error('读取设置失败')
    return false
  } finally {
    if (isCurrent(seq)) loading.value = false
  }
}

/** 上层读入口：页面级串行门——忙时就地让路（不排队），读内无并发写 */
async function refresh(opts: { quiet?: boolean; reseedKeys?: string[] } = {}) {
  const seq = pageSeq
  if (!acquireBusy(seq)) return false
  try {
    return await runRefresh(opts)
  } finally {
    releaseBusy(seq)
  }
}

async function saveDirty() {
  if (!dirtyKeys.value.length || saving.value || busy.value) return // 旧读/操作在途：0 次发送
  const seq = pageSeq
  if (!guardOperate(seq)) return // 发起点守现势（权限+会话+页内代次）
  if (!acquireBusy(seq)) return
  // 新批实际开始即清前次可见汇总：在途不沿用旧「已保存」（冲突组由本批结果覆盖）
  batchKeys.value = []
  batchConflicted.value = []
  batchFailed.value = []
  // 提交时固定本次修改的键集合、值（数组复制）与用户此前实际看到的版本（§6）
  const batch = dirtyKeys.value.map((key) => {
    const r = settings.value.find((row) => row.key === key)!
    return {
      key,
      value: draftSubmitValue(key),
      expectedVersion: r.source === 'kv' && typeof r.version === 'number' ? r.version : undefined,
    }
  })
  saving.value = true
  const savedKeys: string[] = []
  const conflictKeys: string[] = []
  const failedKeys: string[] = []
  try {
    // 逐键顺序提交：每键发起点守现势；单键 400/错误继续其余合法键，逐键记录结果
    for (const item of batch) {
      if (!guardOperate(seq)) return
      const body: Record<string, unknown> = { key: item.key, value: item.value }
      if (item.expectedVersion !== undefined) body.expected_version = item.expectedVersion
      try {
        await request.post('/api/v1/system/settings/update', body)
        if (!guardBackfill(seq)) return
        // 仅明确成功应答判定已写：置待刷新，权威回读成功前不得重发
        submittedSnapshot.set(item.key, item.value)
        awaitingReadback.add(item.key)
        savedKeys.push(item.key)
        outcomes[item.key] = { type: 'pending-refresh', message: '已保存，读取回执失败，请稍后刷新' }
      } catch (e: unknown) {
        if (!guardBackfill(seq)) return
        const err = e as { response?: { status?: number; data?: { message?: string } } }
        if (err?.response?.status === 400 && err.response?.data?.message === STALE_CONFLICT_MESSAGE) {
          conflictKeys.push(item.key)
          outcomes[item.key] = { type: 'conflict', message: STALE_CONFLICT_MESSAGE, needsSnapshot: true }
        } else {
          failedKeys.push(item.key)
          // 任意服务端/网络错误不宣称必然未写：呈现返回信息，成功与否以回读为准
          outcomes[item.key] = {
            type: 'error',
            message: err?.response?.data?.message || '保存结果未确认，请刷新核实',
          }
        }
      }
    }
    if (!guardOperate(seq)) return
    // 写后回读同操作顺序执行（读起点在本批写完成后=写后权威）
    await runRefresh({ quiet: true })
    if (!guardBackfill(seq)) return // 回执期间换号/撤权：不回填本批汇总
    // 本批汇总（替代原整批 toast）：持有本批实际 POST 成功/冲突/失败键；
    // 已确认/待刷新由 computed 按现有 awaitingReadback 动态分类（仅本批）
    batchKeys.value = savedKeys
    batchConflicted.value = conflictKeys
    batchFailed.value = failedKeys
  } finally {
    releaseBusy(seq)
    if (isCurrent(seq)) saving.value = false
  }
}

async function resetRow(row: SettingRow) {
  if (busy.value) return // 串行门：确认期间重复 save/reset 不互相污染
  const seq = pageSeq
  if (!guardOperate(seq)) return // 发起点守现势
  if (!acquireBusy(seq)) return
  try {
    try {
      await ElMessageBox.confirm(
        `将「${META[row.key]?.title ?? row.key}」恢复为系统出厂值？当前的运行时覆盖将被删除。`,
        '恢复默认',
        { type: 'warning', confirmButtonText: '恢复默认', cancelButtonText: '取消' },
      )
    } catch {
      return // 用户取消：正常退出，不发请求
    }
    if (!guardOperate(seq)) return // confirm 后仍守现势（权限+会话）
    const d = drafts[row.key]
    if (d) resetInFlight.set(row.key, JSON.stringify({ num: d.num, text: d.text, mime: [...d.mime].sort() }))
    try {
      await request.post('/api/v1/system/settings/reset', { key: row.key })
      if (!guardBackfill(seq)) return
      ElMessage.success('已恢复出厂默认值')
      await runRefresh({ reseedKeys: [row.key] })
    } catch (e: unknown) {
      if (!guardBackfill(seq)) return
      resetInFlight.delete(row.key)
      const msg = (e as { response?: { data?: { message?: string } } })?.response?.data?.message
        || (e instanceof Error ? e.message : '恢复失败')
      ElMessage.error(msg)
    }
  } finally {
    releaseBusy(seq)
  }
}

onMounted(refresh)
onActivated(() => {
  if (session !== getSessionGeneration()) {
    session = getSessionGeneration()
    clearWorkspace()
  }
  if (!settings.value.length) void refresh() // 初挂/换号清场后进入按原路径读取
})
onDeactivated(invalidatePending)
onScopeDispose(() => {
  offGenerationChange()
  invalidatePending()
})
</script>
