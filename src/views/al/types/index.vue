<script setup lang="ts">
/**
 * 活动类型管理（P4-W5；2026-10-13 菜单改「活动类型」——al_types 菜单页，activelist:type:read 可见/管理操作挂 type:manage）
 *
 * - 类型列表全量小列表（{list,total} 无分页）；注册/演进共用字段行编辑器（四类型枚举封闭）
 * - 演进带 version 乐观锁（10006 冲突→提示重拉）；破坏性变更服务端放行（旧数据懒执行）——
 *   编辑器不拦破坏性操作，仅提示语义
 * - 废弃=幂等危险操作（deprecated 后数据写门关闭）；历史抽屉按 op/version 展示
 */
import { apiErrorBody, apiReadError } from '@/utils/apiError'
import { getSessionGeneration, isLoggedIn, onSessionGenerationChange, SessionChangedError } from '@/common/auth/tokenStorage'
import { formatDateTime } from '@/utils/datetime'
import { computed, onDeactivated, onScopeDispose, reactive, ref, watch} from 'vue'
import { useTableFit } from '@vea/hooks'
import {
  ElButton, ElCard, ElDrawer, ElForm, ElFormItem, ElInput, ElEmpty, ElInputNumber, ElMessage, ElMessageBox, ElPagination,
  ElSwitch, ElTable, ElTableColumn, ElTag, ElSelect, ElOption, ElAlert,
  ElDialog,
} from 'element-plus'
import type { FormInstance } from 'element-plus'
import { useQuery, useQueryClient } from '@tanstack/vue-query'
import {
  deprecateAlTypeApi, evolveAlTypeApi, listAlTypeHistoryApi, listAlTypesApi,
  registerAlTypeApi, type AlFieldDef, type AlTypeDef, type AlTypeHistoryRow,
} from '@/api/al'
import { deniedGuardedQueryFn, readDeniedStopsRetry, useQueryReadState } from '@/utils/queryReadState'
import { checkRoutePermission } from '@/router/routePermission'
import { useUserStore } from '@/store/modules/user'

// keep-alive 契约：name=动态路由名（菜单 code al_types，组件路径 al/types/index）
defineOptions({ name: 'al_types' })

const queryClient = useQueryClient()

// ─── 读取作用域（al/data readScope 同款现行信号，task/list 同源）───
// 管理页读键 = ['al','types', 会话代次/主体/路由读码]：范围入键，由正常 TanStack 键
// 隔离完成换号/撤权清显与两页并存——与数据页既有 ['al','types']（al/data/index.vue
// 同键）独立，撤权只清本页旧管理键条目、不动数据页结果；写成功沿既有 ['al','types']
// 前缀失效，管理页与数据页保持现行写后刷新。读写码含码族未就绪降级，写权限
// type:manage 不作读门槛。守卫发出前生效（enabled + queryFn 入口拦截：撤权后自动
// 重试不再触 API）；发起→回包间隙范围变化不落位旧回包（请求层旧身份已改写
// SessionChangedError，此处兜底非会话信号）；撤权后同账号恢复以新成功为准。
const userStore = useUserStore()
const sessionGeneration = ref(getSessionGeneration())
const stopGenerationWatch = onSessionGenerationChange(() => { sessionGeneration.value = getSessionGeneration() })
onScopeDispose(stopGenerationWatch)
const canReadTypes = computed(() => checkRoutePermission({ path: '/al/types' }, userStore.permissions).allow)
/** 读发送与采用前提（al/data readContextValid 同款）：会话有效且路由读权仍在 */
function readContextValid(): boolean {
  return isLoggedIn() && canReadTypes.value
}
const typesScope = computed(() => JSON.stringify([sessionGeneration.value, userStore.profile?.id, canReadTypes.value]))
const typesKey = computed(() => ['al', 'types', typesScope.value])

/** 真暂态读失败（al/data isTransientReadError 同口径）：网络层无响应、5xx、续期抖动
 *  401（请求层 __sessionTransient 标记）。仅这三类同范围保留旧行标「旧数据」；
 *  400/404 等确定失败与拒绝一律清旧行。 */
function isTransientReadError(err: unknown): boolean {
  const e = err as { response?: { status?: number }; __sessionTransient?: boolean } | null
  const status = e?.response?.status
  if (status === undefined) return true
  if (status === 401) return !!e?.__sessionTransient
  return status >= 500
}

const typesQuery = useQuery({
  queryKey: typesKey,
  enabled: canReadTypes,
  queryFn: (context) => deniedGuardedQueryFn(queryClient, context.queryKey, async () => {
    // 发出前守卫兜底：在途重试在撤权后再触发时不触 API
    if (!readContextValid()) throw new SessionChangedError()
    const scope = typesScope.value
    const data = await listAlTypesApi()
    if (scope !== typesScope.value || !readContextValid()) throw new SessionChangedError()
    return data
  })(context),
  retry: readDeniedStopsRetry(),
})
// 共享读态守卫兜底键取挂载时范围快照；范围化后的拒绝清理由按实际键的逐次守卫承载
const typesRead = useQueryReadState(
  {
    data: computed(() => typesQuery.data.value?.list),
    dataUpdatedAt: computed(() => typesQuery.dataUpdatedAt.value),
    error: computed(() => typesQuery.error.value),
  },
  queryClient,
  ['al', 'types', typesScope.value],
)
/** 确定性读失败（非暂态，含拒绝/400/404）：保留原清行/错误语义，不保行不标旧 */
const deterministicReadError = computed(() => {
  const err = typesQuery.error.value
  return !!err && !isTransientReadError(err)
})
const typesError = computed(() => {
  const err = typesQuery.error.value
  if (!err) return ''
  return deterministicReadError.value ? apiReadError(err) : typesRead.error.value
})
const rows = computed(() => deterministicReadError.value ? [] : typesRead.rows.value)
/** 同范围回读暂态失败且已有成功快照——警告级「旧数据」标陈旧；首读失败/确定性失败为错误级 */
const typesStale = computed(() =>
  !deterministicReadError.value && typesRead.hasSnapshot.value && !!typesQuery.error.value)

// 确定性读失败收口（仅本键）：作废旧快照——此后同范围暂态失败不得复活已作废数据
watch(deterministicReadError, (bad) => {
  if (!bad) return
  queryClient.getQueryCache().find({ queryKey: typesKey.value, exact: true })
    ?.setState({ data: undefined, dataUpdatedAt: 0 })
}, { flush: 'sync' })

// 范围变化即清旧管理键条目（exact 仅本页键——不动数据页 ['al','types'] 与其他范围）；
// 键切换由 TanStack 承载：新键无数据自动读，旧行不跨范围暴露，无需手工同步门控
watch(typesScope, (_next, prev) => {
  queryClient.cancelQueries({ queryKey: ['al', 'types', prev], exact: true })
  queryClient.removeQueries({ queryKey: ['al', 'types', prev], exact: true })
}, { flush: 'sync' })
// 类型清单客户端筛选（筛选规范：关键字匹配类型名 + 状态过滤；即时生效）
const typeFilter = ref('')
const typeStatusFilter = ref<'' | 'active' | 'deprecated'>('')
// 客户端分页（2026-10-29 击穿阈值整改：e2e 测试类型持续累积至 241 行——
// 「全量内滚 ≤50 行」豁免失效，按规范升面板型分页；端点全量小列表零后端改动）
const typePageSize = ref(20)
const typePage = ref(1)
const filteredRows = computed(() =>
  rows.value
    .filter((t) => {
      const kw = typeFilter.value.trim().toLowerCase()
      if (kw && !t.type_name.toLowerCase().includes(kw)) return false
      if (typeStatusFilter.value === 'active' && t.status !== 'active') return false
      if (typeStatusFilter.value === 'deprecated' && t.status !== 'deprecated') return false
      return true
    })
    // created_at 降序（新建在前——分页后新建项必在首页可见，E2E/用户同理）
    .sort((a, b) => new Date(b.created_at).getTime() - new Date(a.created_at).getTime()),
)

function refresh() {
  // 写成功沿既有前缀失效：管理键与数据页 ['al','types'] 保持现行写后刷新
  queryClient.invalidateQueries({ queryKey: ['al', 'types'] })
}

// ─── 字段行编辑器（注册/演进共用）───
const FIELD_TYPES: AlFieldDef['type'][] = ['string', 'int', 'string_list', 'int_list']

const editorVisible = ref(false)
const editorMode = ref<'create' | 'evolve'>('create')
const editorError = ref('')
const editorSaving = ref(false)
let editorSession = 0
let editorPendingSession: number | null = null
watch(editorVisible, (visible) => {
  if (!visible) {
    editorSession++
    editorPendingSession = null
    editorSaving.value = false
  }
}, { flush: 'sync' })
const editorForm = reactive({
  type_name: '',
  version: 0, // evolve 乐观锁（create 不用）
  fields: [] as AlFieldDef[],
  uniqueFields: [] as string[], // 唯一键（标量组合——多源汇聚整体去重，2026-10-27 拍板）
})

const pagedTypeRows = computed(() =>
  filteredRows.value.slice((typePage.value - 1) * typePageSize.value, typePage.value * typePageSize.value),
)

// 筛选变化回首页（分页配方）
watch([typeFilter, typeStatusFilter], () => { typePage.value = 1 })

/** 可作唯一键的标量字段（int/string；随字段行输入实时派生） */
const uniqueKeyOptions = computed(() =>
  editorForm.fields.filter((f) => (f.type === 'int' || f.type === 'string') && f.name.trim()).map((f) => f.name.trim()),
)
const formRef = ref<FormInstance>()

const editorRules = {
  type_name: [
    { required: true, message: '请输入类型名', trigger: 'blur' },
    { pattern: /^[a-z][a-z0-9_]*$/, message: '小写字母开头，仅小写字母/数字/下划线（=物理表名后缀）', trigger: 'blur' },
  ],
}

function openCreate() {
  editorSession++
  editorPendingSession = null
  editorSaving.value = false
  editorMode.value = 'create'
  editorError.value = ''
  editorForm.type_name = ''
  editorForm.version = 0
  editorForm.fields = [{ name: '', type: 'string', required: false }]
  editorForm.uniqueFields = []
  editorVisible.value = true
}

function openEvolve(row: AlTypeDef) {
  editorSession++
  editorPendingSession = null
  editorSaving.value = false
  editorMode.value = 'evolve'
  editorError.value = ''
  editorForm.type_name = row.type_name
  editorForm.version = row.version
  editorForm.fields = row.fields.map((f) => ({ ...f }))
  editorForm.uniqueFields = [...(row.unique_fields ?? [])]
  editorVisible.value = true
}

function addFieldRow() {
  if (editorSaving.value) return
  editorForm.fields.push({ name: '', type: 'string', required: false })
}

function removeFieldRow(i: number) {
  if (editorSaving.value) return
  editorForm.fields.splice(i, 1)
}

function closeEditor(done?: () => void) {
  if (editorSaving.value) return
  if (done) done()
  else editorVisible.value = false
}

async function submitEditor() {
  if (editorPendingSession === editorSession || !editorVisible.value) return
  const session = editorSession
  const current = () => session === editorSession && editorVisible.value
  editorPendingSession = session
  editorSaving.value = true
  try {
    const valid = await formRef.value?.validate().catch(() => false)
    if (!valid || !current()) return
    const fields = editorForm.fields
      .filter((f) => f.name.trim())
      // 约束键按类型剥离（后端注册校验对语义错配 422——提交前清干净）：
      // int/int_list 无 max_chars；string/string_list 无 max_list_items
      .map((f) => {
        if (f.type === 'int' || f.type === 'int_list') return { ...f, max_chars: undefined }
        if (f.type === 'string' || f.type === 'string_list') return { ...f, max_list_items: undefined }
        return f
      })
    if (!fields.length) {
      editorError.value = '至少定义一个字段'
      return
    }
    // 唯一键清选：仅保留仍存在的标量字段（删行/改类型后残留选择清干净）
    const scalarNames = new Set(fields.filter((f) => f.type === 'int' || f.type === 'string').map((f) => f.name.trim()))
    const uniqueFields = editorForm.uniqueFields.filter((n) => scalarNames.has(n))
    editorError.value = ''
    const mode = editorMode.value
    const typeName = editorForm.type_name.trim()
    const version = editorForm.version
    if (mode === 'create') {
      await registerAlTypeApi({ type_name: typeName, fields, unique_fields: uniqueFields })
      if (current()) ElMessage.success(`类型「${typeName}」已注册`)
    } else {
      await evolveAlTypeApi({ type_name: typeName, fields, unique_fields: uniqueFields, version })
      if (current()) ElMessage.success(`类型「${typeName}」schema 已演进（v${version + 1}）`)
    }
    if (current()) editorVisible.value = false
    refresh()
  } catch (err: unknown) {
    if (!current()) return
    const resp = apiErrorBody(err)
    if (resp?.code === 100008) {
      // activelist 跨服务码段（≠zhuzhao 10006）——版本冲突统一 409+100008
      editorError.value = '版本冲突：类型已被他人变更，关闭后重新打开编辑（乐观锁）'
    } else {
      editorError.value = resp?.message ?? '保存失败，请稍后重试'
    }
  } finally {
    if (editorPendingSession === session) {
      editorPendingSession = null
      if (current()) editorSaving.value = false
    }
  }
}

// ─── 废弃 ───
async function onDeprecate(row: AlTypeDef) {
  try {
    await ElMessageBox.confirm(
      `废弃后「${row.type_name}」的写入操作将被关闭（数据保留可读）。确认废弃？`,
      '废弃类型',
      { type: 'warning', confirmButtonText: '废弃', cancelButtonText: '取消' },
    )
  } catch { return }
  try {
    await deprecateAlTypeApi(row.type_name)
    ElMessage.success(`类型「${row.type_name}」已废弃`)
    refresh()
  } catch (err: unknown) {
    const resp = (err as { response?: { data?: { message?: string } } })?.response?.data
    ElMessage.error(resp?.message ?? '废弃失败，请稍后重试')
  }
}

// ─── 历史抽屉 ───
const historyVisible = ref(false)
const historyLoading = ref(false)
const historyRows = ref<AlTypeHistoryRow[]>([])
const historyType = ref('')

let historySeq = 0
const historyError = ref('')
watch(historyVisible, visible => { if (!visible) historySeq++ }, { flush: 'sync' })
function invalidateSessions() {
  historySeq++
  editorSession++
  historyVisible.value = false
  editorVisible.value = false
}
onDeactivated(invalidateSessions)
onScopeDispose(invalidateSessions)
async function openHistory(row: Pick<AlTypeDef, 'type_name'>) {
  const seq = ++historySeq
  historyType.value = row.type_name
  historyVisible.value = true
  historyLoading.value = true
  historyRows.value = []
  historyError.value = ''
  try {
    const res = await listAlTypeHistoryApi(row.type_name)
    if (seq === historySeq) historyRows.value = res.list ?? []
  } catch (err) {
    if (seq === historySeq) historyError.value = apiReadError(err)
  } finally {
    if (seq === historySeq) historyLoading.value = false
  }
}

function fieldSummary(fields: AlFieldDef[] | undefined): string {
  return (fields ?? []).map((f) => f.name).join('、') || '—'
}

function formatTime(iso?: string): string {
  if (!iso) return '—'
  return formatDateTime(iso)
}

const typesTable = ref()
useTableFit(typesTable, () => rows.value)
</script>

<template>
  <div class="fill-page p-4">
    <el-card shadow="never">
      <!-- 工具行（卡片头收敛批 2026-10-30：按钮入工具行右——筛选栏「动作钉右」同款） -->
      <div class="mb-2 flex items-center gap-2 flex-none">
        <el-input v-model="typeFilter" placeholder="按类型名过滤" clearable size="small" class="!w-[200px]" />
        <el-select v-model="typeStatusFilter" placeholder="全部状态" clearable size="small" class="!w-[110px]">
          <el-option label="使用中" value="active" />
          <el-option label="已废弃" value="deprecated" />
        </el-select>
        <span class="text-xs text-gray-400">筛选即时生效</span>
        <!-- 同范围回读暂态失败且已有成功清单：标旧数据供重试（错误不冒充零条） -->
        <el-tag v-if="typesStale" size="small" type="warning" data-testid="al-types-stale">旧数据</el-tag>
        <el-button v-permission="'activelist:type:manage'" type="primary" size="small" class="ml-auto !mr-0" @click="openCreate">注册类型</el-button>
      </div>
      <el-alert v-if="typesError" :title="typesError" :type="typesStale ? 'warning' : 'error'" :closable="false"><el-button size="small" @click="typesQuery.refetch()">重试</el-button></el-alert>
      <!-- 首次成功前不挂未知零条的表格分页：仅真实首读/重试在途（isLoading）给本页普通可见
           加载文字（role=status，无渐显遮罩），失败即上方错误+可操作重试；停用闲置（如挂载中
           撤读权后无在途新读）不渲染任何虚假加载 -->
      <div v-if="!typesRead.hasSnapshot.value && !typesError && typesQuery.isLoading.value" role="status" data-testid="al-types-loading" class="py-10 text-center text-sm text-gray-400">
        正在读取活动类型…
      </div>
      <template v-else-if="typesRead.hasSnapshot.value">
      <div class="min-h-0 flex-initial">
        <el-table v-if="pagedTypeRows.length" ref="typesTable" :data="pagedTypeRows" v-loading="typesQuery.isLoading.value" row-key="type_name" height="100%">
        <template #empty>
          <el-empty v-if="!typesError && !typesQuery.isLoading.value" description="暂无活动类型——「注册类型」创建，或调整筛选" :image-size="60" />
        </template>
        <el-table-column prop="type_name" label="类型名" min-width="160" />
        <el-table-column label="状态" width="100" align="center">
          <template #default="{ row }">
            <el-tag :type="row.status === 'active' ? 'success' : 'info'" size="small">
              {{ row.status === 'active' ? '使用中' : '已废弃' }}
            </el-tag>
          </template>
        </el-table-column>
        <el-table-column label="版本" prop="version" width="80" align="center" />
        <el-table-column label="字段" min-width="240">
          <template #default="{ row }">{{ fieldSummary(row.fields) }}</template>
        </el-table-column>
        <el-table-column label="更新时间" width="170">
          <template #default="{ row }">{{ formatTime(row.updated_at) }}</template>
        </el-table-column>
        <el-table-column label="操作" width="200" fixed="right">
          <template #default="{ row }">
            <el-button
              v-permission="'activelist:type:manage'" link type="primary" size="small"
              :disabled="row.status === 'deprecated'" @click="openEvolve(row as AlTypeDef)"
            >演进</el-button>
            <el-button link type="primary" size="small" @click="openHistory(row as AlTypeDef)">历史</el-button>
            <el-button
              v-permission="'activelist:type:manage'" link type="danger" size="small"
              :disabled="row.status === 'deprecated'" @click="onDeprecate(row as AlTypeDef)"
            >废弃</el-button>
          </template>
        </el-table-column>
        </el-table>
        <!-- 可见空（成功空集/已读清单筛选无匹配）提示外置——不在固定高表体空块内被裁切；
             文字与「注册类型」现行入口不变 -->
        <div v-if="!pagedTypeRows.length" class="py-10 text-center text-sm text-gray-400">
          暂无活动类型——「注册类型」创建，或调整筛选
        </div>
      </div>

      <!-- 面板型分页（钉右+total 必显——分页统一约定；2026-10-29 击穿阈值整改） -->
      <div class="mt-3 flex justify-end">
        <el-pagination
          v-model:current-page="typePage" v-model:page-size="typePageSize"
          :page-sizes="[20, 50, 100]" :total="filteredRows.length"
          layout="total, sizes, prev, pager, next"
        />
      </div>
      </template>
    </el-card>

    <!-- 注册/演进共用编辑器 -->
    <el-dialog
      v-model="editorVisible"
      :close-on-click-modal="false"
      :close-on-press-escape="!editorSaving"
      :show-close="!editorSaving"
      :before-close="closeEditor"
      :title="editorMode === 'create' ? '注册类型' : `演进「${editorForm.type_name}」（当前 v${editorForm.version}）`"
      width="640px"
    >
      <el-alert v-if="editorError" :title="editorError" type="error" show-icon class="mb-4" :closable="false" />
      <el-form ref="formRef" :model="editorForm" :rules="editorRules" :disabled="editorSaving" label-width="80px">
        <el-form-item label="类型名" prop="type_name">
          <el-input
            v-model="editorForm.type_name"
            :disabled="editorSaving || editorMode === 'evolve'"
            placeholder="如 ip_blocklist" title="小写字母开头"
          />
        </el-form-item>
        <el-form-item label="字段定义">
          <div class="w-full">
            <div v-for="(f, i) in editorForm.fields" :key="i" class="mb-2">
              <div class="flex items-center gap-2">
                <el-input v-model="f.name" placeholder="字段名" class="!w-40" />
                <el-select v-model="f.type" class="!w-32">
                  <el-option v-for="t in FIELD_TYPES" :key="t" :label="t" :value="t" />
                </el-select>
                <!-- 开/关双态同文案：关闭态药丸不再空白（走查反馈——点开才知道是什么开关） -->
                <el-switch
                  v-model="f.required" active-text="必填" inactive-text="必填"
                  inline-prompt class="mr-1"
                />
                <el-switch v-model="f.sensitive" active-text="敏感" inactive-text="敏感" inline-prompt />
                <el-button
                  link type="danger" class="ml-auto"
                  :disabled="editorSaving || editorForm.fields.length <= 1" @click="removeFieldRow(i)"
                >删</el-button>
              </div>
              <!-- 约束行（随类型显隐；2026-10-27 拍板：字符上限/项数上限两级护栏） -->
              <div v-if="f.type !== 'int'" class="flex items-center gap-2 mt-1 pl-1">
                <template v-if="f.type === 'string' || f.type === 'string_list'">
                  <span class="text-xs text-gray-400 flex-none">字符上限</span>
                  <el-input-number
                    v-model="f.max_chars" :min="0" :max="65535" :controls="false"
                    placeholder="默认 255" class="!w-24" data-testid="al-field-maxchars"
                    title="string/string_list 单值字符上限；留空=默认 255"
                  />
                </template>
                <template v-if="f.type === 'int_list' || f.type === 'string_list'">
                  <span class="text-xs text-gray-400 flex-none">项数上限</span>
                  <el-input-number
                    v-model="f.max_list_items" :min="0" :max="65535" :controls="false"
                    placeholder="默认 100" class="!w-24" data-testid="al-field-maxlistitems"
                    title="int_list/string_list 项数上限；留空=默认 100"
                  />
                </template>
              </div>
            </div>
            <!-- 唯一键（2026-10-27 拍板）：标量组合，写路径对活跃行查重 409；
                 选项随字段行实时派生（仅 int/string） -->
            <div class="flex items-center gap-2 mt-1">
              <span class="text-xs text-gray-400 flex-none">唯一键</span>
              <el-select
                v-model="editorForm.uniqueFields" multiple filterable collapse-tags
                placeholder="无唯一键" title="可选；多源汇聚去重用" class="!w-full"
                data-testid="al-unique-fields"
              >
                <el-option v-for="n in uniqueKeyOptions" :key="n" :label="n" :value="n" />
              </el-select>
            </div>
            <el-button size="small" :disabled="editorSaving" @click="addFieldRow">+ 添加字段</el-button>
            <div class="text-xs text-gray-400 mt-2">
              演进为全量替换：兼容变更（加可选/放宽）零迁移；破坏性变更（删字段/收紧）允许提交、旧数据懒执行
            </div>
          </div>
        </el-form-item>
      </el-form>
      <template #footer>
        <el-button :disabled="editorSaving" @click="closeEditor()">取消</el-button>
        <el-button type="primary" :loading="editorSaving" @click="submitEditor">
          {{ editorMode === 'create' ? '注册' : '提交演进' }}
        </el-button>
      </template>
    </el-dialog>

    <!-- 变更历史 -->
    <el-drawer v-model="historyVisible" :title="`「${historyType}」变更历史（新→旧）`" size="560px">
      <div v-loading="historyLoading">
        <el-alert v-if="historyError" :title="historyError" type="error" :closable="false"><el-button size="small" @click="openHistory({ type_name: historyType })">重试</el-button></el-alert>
        <div v-for="(h, i) in historyRows" :key="i" class="mb-3 pb-3 border-b border-gray-100 last:border-0">
          <div class="flex items-center gap-2 text-sm">
            <el-tag size="small" :type="h.op === 'register' ? 'success' : 'warning'">{{ h.op }}</el-tag>
            <span class="text-gray-500">v{{ h.version }}</span>
            <span v-if="h.changed_by" class="text-xs text-gray-500">{{ h.changed_by }}</span>
            <span class="text-xs text-gray-400 ml-auto">{{ formatTime(h.created_at) }}</span>
          </div>
          <div class="text-xs text-gray-500 mt-1">{{ fieldSummary(h.fields) }}</div>
        </div>
        <div v-if="!historyLoading && !historyError && !historyRows.length" class="text-sm text-gray-400">无历史记录</div>
      </div>
    </el-drawer>
  </div>
</template>
