<script setup lang="ts">
import { computed, onBeforeUnmount, ref, watch } from 'vue'
import {
  ElAlert, ElButton, ElCheckbox, ElCheckboxGroup, ElDescriptions, ElDescriptionsItem,
  ElDialog, ElForm, ElFormItem, ElInput, ElMessage, ElMessageBox, ElTable, ElTableColumn,
  ElTabPane, ElTabs, ElTag,
} from 'element-plus'
import { usePermission } from '@/common/auth'
import {
  CHANGE_REF_PATTERN, configPromotionImportPermission, configPromotionManagePermission,
  PROTECTED_PROMOTION_TYPE_CODES, TICKET_PROMOTION_MAX_ENTITIES,
} from '@/api/ticket/configPromotion'
import { readPublicationBaseline, type PublicationDraftMetadata } from '@/api/ticket/definitionPublication'
import type { TicketTemplateRow, TicketTypeFullRow } from '@/api/ticket'
import type { createConfigPromotion, PromotionStep } from './configPromotion'

type TicketTypeRowWithPub = TicketTypeFullRow & PublicationDraftMetadata

const props = defineProps<{
  promotion: ReturnType<typeof createConfigPromotion>
  types: TicketTypeRowWithPub[]
  templates: TicketTemplateRow[]
}>()

const emit = defineEmits<{
  locateType: [code: string]
}>()

const { hasPerm } = usePermission()
const state = props.promotion.state

const selectedTypes = ref<string[]>([])
const selectedTemplates = ref<string[]>([])

const exportableTypes = computed(() =>
  props.types.map((t) => {
    const isProtected = PROTECTED_PROMOTION_TYPE_CODES.has(t.code)
    const baseline = readPublicationBaseline(t)
    const isPublished = !!baseline?.expected_published_version
    const disabled = isProtected || !isPublished
    const reason = isProtected
      ? '内置受保护类型不可导出'
      : !isPublished
        ? '未发布正式定义不可导出'
        : ''
    return { ...t, disabled, reason }
  }),
)

const availableTemplates = computed(() => {
  const chosen = new Set(selectedTypes.value)
  return props.templates.filter(tpl => chosen.has(tpl.type_code))
})

watch(selectedTypes, (next) => {
  const chosen = new Set(next)
  selectedTemplates.value = selectedTemplates.value.filter((code) => {
    const tpl = props.templates.find(item => item.code === code)
    return tpl ? chosen.has(tpl.type_code) : false
  })
})

const selectedCount = computed(() => selectedTypes.value.length + selectedTemplates.value.length)
const exceedsEntityLimit = computed(() => selectedCount.value > TICKET_PROMOTION_MAX_ENTITIES)

const changeRefError = computed(() => {
  const v = state.changeRef.trim()
  if (!v) return ''
  return CHANGE_REF_PATTERN.test(v)
    ? ''
    : '变更单号须以字母或数字开头，仅含字母、数字、点、下划线或连字符，最长 80 字符'
})

function onBeforeUnload(event: BeforeUnloadEvent) {
  if (!state.uncertain) return
  event.preventDefault()
  event.returnValue = ''
}

watch(
  () => state.uncertain,
  (uncertain) => {
    if (typeof window === 'undefined') return
    if (uncertain) {
      window.addEventListener('beforeunload', onBeforeUnload)
    } else {
      window.removeEventListener('beforeunload', onBeforeUnload)
    }
  },
  { immediate: true },
)

onBeforeUnmount(() => {
  if (typeof window !== 'undefined') {
    window.removeEventListener('beforeunload', onBeforeUnload)
  }
})

function onTabChange(name: string | number) {
  props.promotion.setStep(String(name) as PromotionStep)
}

async function handleBeforeClose(done: () => void) {
  if (!props.promotion.needsCloseConfirm()) {
    props.promotion.close(true)
    done()
    return
  }
  const msg = state.uncertain
    ? '当前存在待核实（uncertain）的导入操作号与载荷，关闭后仍可重新打开重试，若刷新页面请务必记录原操作号。确认关闭？'
    : '当前存在尚未提交的导入预览计划，关闭将清空当前预览。确认关闭？'
  try {
    await ElMessageBox.confirm(msg, '确认关闭配置导入/导出', {
      type: 'warning',
      confirmButtonText: '确认关闭',
      cancelButtonText: '继续操作',
    })
    props.promotion.close(true)
    done()
  } catch {
    // 取消关闭
  }
}

async function onExport() {
  if (exceedsEntityLimit.value) {
    ElMessage.warning(`导出实体合计不能超过 ${TICKET_PROMOTION_MAX_ENTITIES} 个`)
    return
  }
  await props.promotion.runExport(selectedTypes.value, selectedTemplates.value)
}

function downloadJson(data: unknown, filename: string) {
  const blob = new Blob([JSON.stringify(data, null, 2)], { type: 'application/json;charset=utf-8' })
  const url = URL.createObjectURL(blob)
  const link = document.createElement('a')
  link.href = url
  link.download = filename
  document.body.appendChild(link)
  link.click()
  document.body.removeChild(link)
  URL.revokeObjectURL(url)
}

async function copyJson(data: unknown, label: string) {
  try {
    await navigator.clipboard.writeText(JSON.stringify(data, null, 2))
    ElMessage.success(`${label}已复制到剪贴板`)
  } catch {
    ElMessage.warning('剪贴板写入受限，请使用下载 JSON 功能')
  }
}

function onFileChange(event: Event) {
  const input = event.target as HTMLInputElement
  const file = input.files?.[0]
  if (!file) return
  const reader = new FileReader()
  reader.onload = () => {
    if (typeof reader.result === 'string') {
      props.promotion.setBundleText(reader.result)
    }
    input.value = ''
  }
  reader.readAsText(file, 'utf-8')
}

async function onPlan() {
  await props.promotion.runPlan()
}

async function onAbandonUncertain() {
  try {
    await ElMessageBox.confirm(
      '放弃原操作号后，若原请求已在服务端执行成功将无法用原操作号取回回执。确认放弃并重新预览？',
      '放弃待核实操作号',
      { type: 'warning', confirmButtonText: '确认放弃', confirmButtonClass: 'el-button--danger', cancelButtonText: '取消' },
    )
    props.promotion.abandonUncertainOperation()
  } catch {
    // 保留 uncertain 上下文
  }
}

async function onApply() {
  if (!props.promotion.canSubmitApply()) return
  const title = state.uncertain ? '用原操作号重试导入' : '确认导入工单配置'
  const message = state.uncertain
    ? `将使用原操作号（${state.operationId}）重试提交同一配置载荷，以核实或取回原回执。确认继续？`
    : '导入将按计划写入配置，新建或更新后的工单类型均保持停用/下线状态，需另行核对后显式上线。确认导入？'
  try {
    await ElMessageBox.confirm(message, title, {
      type: 'warning',
      confirmButtonText: state.uncertain ? '用原操作号重试' : '确认导入',
      confirmButtonClass: 'el-button--danger',
      cancelButtonText: '取消',
    })
  } catch {
    return
  }
  await props.promotion.runApply()
}

async function onReview() {
  await props.promotion.runReview()
}

function formatJsonInline(value: unknown): string {
  if (value === undefined) return '—'
  try {
    return JSON.stringify(value)
  } catch {
    return String(value)
  }
}
</script>

<template>
  <el-dialog
    :model-value="state.visible"
    title="工单配置导入/导出"
    width="900px"
    top="4vh"
    :close-on-click-modal="false"
    :before-close="handleBeforeClose"
    data-testid="promo-dialog"
  >
    <div>
      <el-tabs :model-value="state.activeStep" class="promo-tabs flex flex-col h-[70vh]" data-testid="promo-tabs" @tab-change="onTabChange">
        <el-tab-pane label="1. 导出配置" name="export" :disabled="state.uncertain">
          <p class="mb-2 text-xs text-gray-500">
            仅可导出已发布正式定义的自定义工单类型及其关联模板；内置受保护类型（incident / request / risk_remediation）不可导出；合计上限 {{ TICKET_PROMOTION_MAX_ENTITIES }} 个实体。
          </p>
          <div class="mb-3">
            <div class="mb-1 text-sm font-medium">选择已发布工单类型（已选 {{ selectedTypes.length }}）</div>
            <el-checkbox-group v-model="selectedTypes" class="flex flex-col gap-1.5 max-h-[180px] overflow-y-auto border rounded p-2">
              <el-checkbox
                v-for="item in exportableTypes"
                :key="item.code"
                :value="item.code"
                :disabled="item.disabled"
                :data-testid="`promo-export-type-${item.code}`"
              >
                <span>{{ item.name }}（{{ item.code }}）</span>
                <el-tag v-if="item.reason" size="small" type="info" class="ml-2">{{ item.reason }}</el-tag>
              </el-checkbox>
            </el-checkbox-group>
          </div>

          <div class="mb-3">
            <div class="mb-1 text-sm font-medium">选择关联工单模板（已选 {{ selectedTemplates.length }}）</div>
            <el-checkbox-group
              v-if="availableTemplates.length"
              v-model="selectedTemplates"
              class="flex flex-col gap-1.5 max-h-[140px] overflow-y-auto border rounded p-2"
            >
              <el-checkbox
                v-for="tpl in availableTemplates"
                :key="tpl.code"
                :value="tpl.code"
                :data-testid="`promo-export-tpl-${tpl.code}`"
              >
                {{ tpl.name }}（{{ tpl.code }} · {{ tpl.type_code }}）
              </el-checkbox>
            </el-checkbox-group>
            <div v-else class="text-xs text-gray-400 border rounded p-2">请先选择工单类型，或所选类型暂无关联模板</div>
          </div>

          <div class="mb-3 flex items-center gap-3">
            <el-button
              type="primary"
              :loading="state.exporting"
              :disabled="!selectedTypes.length || exceedsEntityLimit"
              data-testid="promo-export-btn"
              @click="onExport"
            >
              导出配置包
            </el-button>
            <span class="text-xs" :class="exceedsEntityLimit ? 'text-red-500' : 'text-gray-400'">
              已选实体合计：{{ selectedCount }} / {{ TICKET_PROMOTION_MAX_ENTITIES }}
            </span>
          </div>

          <el-alert v-if="state.exportError" :title="state.exportError" type="error" show-icon :closable="false" class="mb-3" />

          <div v-if="state.exportedBundle" class="border rounded p-3 bg-gray-50" data-testid="promo-export-result">
            <div class="mb-2 flex items-center justify-between">
              <span class="text-sm font-medium">
                已导出格式 v{{ state.exportedBundle.format }}：{{ state.exportedBundle.types.length }} 个类型、{{ state.exportedBundle.templates.length }} 个模板
              </span>
              <div class="flex gap-2">
                <el-button size="small" data-testid="promo-export-copy" @click="copyJson(state.exportedBundle, '配置包')">复制 JSON</el-button>
                <el-button size="small" data-testid="promo-export-download" @click="downloadJson(state.exportedBundle, 'ticket-config-promotion-bundle.json')">下载 JSON</el-button>
                <el-button size="small" type="primary" data-testid="promo-use-exported" @click="promotion.useExportedBundle()">用于导入预览</el-button>
              </div>
            </div>
          </div>
        </el-tab-pane>

        <el-tab-pane label="2. 导入预览" name="plan" :disabled="state.uncertain">
          <div class="mb-2 flex items-center gap-3">
            <input
              type="file"
              accept=".json,application/json"
              class="text-xs"
              :disabled="state.uncertain"
              data-testid="promo-file-input"
              @change="onFileChange"
            >
            <span class="text-xs text-gray-400">支持上传或直接粘贴导出的配置包（PromotionBundle）JSON，上限 2 MiB</span>
          </div>
          <el-input
            :model-value="state.bundleText"
            type="textarea"
            :rows="6"
            placeholder="粘贴配置包 JSON"
            :disabled="state.uncertain"
            class="mb-3"
            data-testid="promo-bundle-input"
            @update:model-value="promotion.setBundleText($event)"
          />
          <div class="mb-3 flex items-center gap-2">
            <el-button type="primary" :loading="state.planning" :disabled="state.uncertain || !state.bundleText.trim()" data-testid="promo-plan-btn" @click="onPlan">
              预览变更
            </el-button>
          </div>

          <el-alert v-if="state.planError" :title="state.planError" type="error" show-icon :closable="false" class="mb-3" data-testid="promo-plan-error" />
          <el-alert v-if="state.planNotice" :title="state.planNotice" type="info" show-icon :closable="false" class="mb-3" data-testid="promo-plan-notice" />

          <template v-if="state.plan">
            <el-descriptions :column="1" border size="small" class="mb-3" data-testid="promo-plan-summary">
              <el-descriptions-item label="目标环境">{{ state.plan.target }}</el-descriptions-item>
              <el-descriptions-item label="配置包摘要 (bundle_sha256)"><span class="font-mono text-xs break-all">{{ state.plan.bundle_sha256 }}</span></el-descriptions-item>
              <el-descriptions-item label="计划摘要 (plan_sha256)"><span class="font-mono text-xs break-all">{{ state.plan.plan_sha256 }}</span></el-descriptions-item>
            </el-descriptions>

            <el-table :data="state.plan.changes" size="small" border class="mb-3" data-testid="promo-plan-changes">
              <template #empty><span class="text-xs text-gray-400">暂无变更项</span></template>
              <el-table-column prop="kind" label="类别" width="90" />
              <el-table-column prop="code" label="编码" width="160" />
              <el-table-column label="动作" width="100">
                <template #default="{ row }">
                  <el-tag size="small" :type="row.action === 'unchanged' ? 'info' : 'warning'">{{ row.action }}</el-tag>
                </template>
              </el-table-column>
              <el-table-column label="差异字段" min-width="220">
                <template #default="{ row }">
                  <div v-if="row.differences?.length" class="text-xs space-y-1">
                    <div v-for="(diff, idx) in row.differences" :key="idx">
                      <span class="font-medium">{{ diff.field }}</span>:
                      <span class="text-gray-500">{{ formatJsonInline(diff.before) }}</span>
                      →
                      <span>{{ formatJsonInline(diff.after) }}</span>
                    </div>
                  </div>
                  <span v-else class="text-xs text-gray-400">无字段差异</span>
                </template>
              </el-table-column>
              <el-table-column label="当前目标状态" width="150">
                <template #default="{ row }">
                  <template v-if="row.current">
                    <span>{{ row.current.active ? '启用' : '停用' }}</span>
                    <span v-if="row.current.definition" class="text-xs text-gray-500 ml-1">v{{ row.current.definition.definition_version }}</span>
                  </template>
                  <span v-else class="text-xs text-gray-400">—</span>
                </template>
              </el-table-column>
            </el-table>

            <div v-if="state.plan.references.length" class="mb-3">
              <div class="mb-1 text-sm font-medium">已解析外部依赖（{{ state.plan.references.length }}）</div>
              <el-table :data="state.plan.references" size="small" border>
                <el-table-column prop="kind" label="类型" width="100" />
                <el-table-column prop="code" label="编码" width="160" />
                <el-table-column prop="sha256" label="指纹" min-width="200" />
                <el-table-column label="选项" min-width="140">
                  <template #default="{ row }">{{ row.options?.join('、') || '—' }}</template>
                </el-table-column>
              </el-table>
            </div>

            <div class="flex justify-end">
              <el-button type="primary" data-testid="promo-goto-apply" @click="promotion.setStep('apply')">下一步：确认导入</el-button>
            </div>
          </template>
        </el-tab-pane>

        <el-tab-pane label="3. 确认导入" name="apply">
          <el-alert
            type="warning"
            show-icon
            :closable="false"
            class="mb-3"
            title="导入将按计划写入配置，新建或更新后的工单类型均保持停用/下线状态，需另行核对后显式上线。"
          />

          <el-alert
            v-if="!hasPerm(configPromotionImportPermission)"
            type="info"
            show-icon
            :closable="false"
            class="mb-3"
            title="当前会话缺少配置导入权限（ticket:type:import），仅可使用导出、预览与回读核对功能。"
            data-testid="promo-no-import-perm"
          />

          <el-alert
            v-if="state.uncertain"
            type="error"
            show-icon
            :closable="false"
            class="mb-3"
            data-testid="promo-uncertain-alert"
            title="提交结果待核实：已锁定当前操作号与配置载荷（禁止返回修改或重跑预览）。若刷新页面，请记录原操作号与同一配置包手工重试以取回原回执。"
          >
            <el-button size="small" class="mt-2" data-testid="promo-abandon-uncertain" @click="onAbandonUncertain">
              放弃原操作号并重新预览
            </el-button>
          </el-alert>

          <el-form label-position="top" class="max-w-[640px] mb-3">
            <el-form-item label="操作号 (Idempotency-Key)">
              <div class="flex w-full gap-2">
                <el-input
                  v-model="state.operationId"
                  :readonly="state.uncertain"
                  placeholder="自动生成或手工输入"
                  data-testid="promo-op-key"
                />
                <el-button
                  :disabled="state.uncertain || state.applying"
                  @click="state.operationId = ''"
                >
                  清空
                </el-button>
              </div>
            </el-form-item>
            <el-form-item label="变更单号 (change_ref)" :error="changeRefError">
              <el-input
                v-model="state.changeRef"
                :disabled="state.uncertain"
                placeholder="可选，如 CHG-001"
                maxlength="80"
                data-testid="promo-change-ref"
              />
            </el-form-item>
          </el-form>

          <el-alert v-if="state.applyError" :title="state.applyError" type="error" show-icon :closable="false" class="mb-3" data-testid="promo-apply-error" />

          <div class="mt-3 mb-3">
            <el-button
              v-permission="configPromotionImportPermission"
              type="danger"
              :loading="state.applying"
              :disabled="!promotion.canSubmitApply()"
              data-testid="promo-apply-btn"
              @click="onApply"
            >
              {{ state.uncertain ? '用原操作号重试' : '确认导入' }}
            </el-button>
          </div>

          <div v-if="state.receipt" class="border rounded p-3 bg-gray-50" data-testid="promo-receipt">
            <div class="mb-2 flex items-center justify-between">
              <span class="text-sm font-medium text-green-700">导入已确认完成</span>
              <div class="flex gap-2">
                <el-button size="small" @click="copyJson(state.receipt, '导入回执')">复制回执</el-button>
                <el-button size="small" @click="downloadJson(state.receipt, `promotion-receipt-${state.receipt.operation_id}.json`)">下载回执</el-button>
                <el-button size="small" type="primary" data-testid="promo-goto-review" @click="promotion.setStep('review')">下一步：回读核对</el-button>
              </div>
            </div>
            <el-descriptions :column="2" border size="small" class="mb-2">
              <el-descriptions-item label="操作号">{{ state.receipt.operation_id }}</el-descriptions-item>
              <el-descriptions-item label="目标环境">{{ state.receipt.target }}</el-descriptions-item>
              <el-descriptions-item label="变更单号">{{ state.receipt.change_ref || '—' }}</el-descriptions-item>
              <el-descriptions-item label="计划摘要">{{ state.receipt.plan_sha256 }}</el-descriptions-item>
            </el-descriptions>
            <el-table :data="state.receipt.results" size="small" border>
              <el-table-column prop="kind" label="类别" width="90" />
              <el-table-column prop="code" label="编码" width="160" />
              <el-table-column label="是否变更" width="90">
                <template #default="{ row }">{{ row.changed ? '是' : '否' }}</template>
              </el-table-column>
              <el-table-column prop="after_sha256" label="写入后摘要" min-width="220" />
            </el-table>
          </div>
        </el-tab-pane>

        <el-tab-pane label="4. 回读与上线引导" name="review">
          <el-alert
            type="info"
            show-icon
            :closable="false"
            class="mb-3"
            title="导入已完成，目标类型当前仍为下线/停接状态。请先一键回读核对正式配置与外部依赖，确认无误后再显式编辑上线。"
          />
          <div class="mb-3">
            <el-button type="primary" :loading="state.reviewing" data-testid="promo-review-btn" @click="onReview">
              一键回读核对
            </el-button>
          </div>

          <el-alert v-if="state.reviewError" :title="state.reviewError" type="error" show-icon :closable="false" class="mb-3" data-testid="promo-review-error" />

          <template v-if="state.inspection">
            <el-table :data="state.inspection.types" size="small" border class="mb-3" data-testid="promo-review-types">
              <el-table-column prop="code" label="类型编码" width="160" />
              <el-table-column label="启用状态" width="100">
                <template #default="{ row }">
                  <el-tag size="small" :type="row.active ? 'success' : 'danger'">{{ row.active ? '启用' : '停用' }}</el-tag>
                </template>
              </el-table-column>
              <el-table-column label="正式版本" width="120">
                <template #default="{ row }">{{ row.definition?.definition_version || '未发布' }}</template>
              </el-table-column>
              <el-table-column label="定义摘要" min-width="200">
                <template #default="{ row }"><span class="font-mono text-xs">{{ row.definition?.definition_hash || '—' }}</span></template>
              </el-table-column>
              <el-table-column label="操作" width="180">
                <template #default="{ row }">
                  <el-button
                    v-permission="configPromotionManagePermission"
                    link
                    type="primary"
                    size="small"
                    :data-testid="`promo-locate-edit-${row.code}`"
                    @click="emit('locateType', row.code)"
                  >
                    定位到该类型编辑上线
                  </el-button>
                  <span v-if="!hasPerm(configPromotionManagePermission)" class="text-xs text-gray-400">
                    仅核对（无管理权限）
                  </span>
                </template>
              </el-table-column>
            </el-table>

            <div v-if="state.inspection.references.length">
              <div class="mb-1 text-sm font-medium">已核对依赖（{{ state.inspection.references.length }}）</div>
              <el-table :data="state.inspection.references" size="small" border>
                <el-table-column prop="kind" label="类别" width="100" />
                <el-table-column prop="code" label="编码" width="160" />
                <el-table-column prop="sha256" label="指纹" min-width="220" />
              </el-table>
            </div>
          </template>
        </el-tab-pane>
      </el-tabs>
    </div>
  </el-dialog>
</template>

<style scoped>
.promo-tabs :deep(.el-tabs__header) {
  flex: none;
  margin-bottom: 12px;
}

.promo-tabs :deep(.el-tabs__content) {
  flex: 1 1 0%;
  min-height: 0;
  overflow-y: auto;
  padding-right: 4px;
}
</style>
