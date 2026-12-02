<script setup lang="ts">
/**
 * 个人中心（profile 自服务，01 §8-W2→W3 首批补交付）
 *
 * - 资料展示（用户名/工号只读——后端自服务不可改）+ 三字段编辑
 *   （real_name/email/phone——patch 语义，对应 UpdateProfileRequest）；头像不经表单，
 *   唯一写入口=上传组件 bind 端点（2026-10-29 保存抹头像修复）
 * - 自愿改密入口 → 强制改密页（共用同一页面流程：旧密码验证+轮换）
 * - 编辑成功后重拉 /user/profile 刷新 store（侧栏头像等消费点同步）
 */

import { formatDateTime } from '@/utils/datetime'
import { reactive, ref, shallowRef, computed, watch, onActivated, onDeactivated, onScopeDispose } from 'vue'
import {
  ElCard, ElForm, ElFormItem, ElInput, ElButton, ElDescriptions,
  ElDescriptionsItem, ElAlert, ElTag, ElMessage, ElMessageBox,
  ElTable, ElTableColumn, ElDialog, ElInputNumber,
} from 'element-plus'
import type { FormInstance, FormRules } from 'element-plus'
import { useRouter } from 'vue-router'
import { useUserStore } from '@/store/modules/user'
import { getSessionGeneration, onSessionGenerationChange } from '@/common/auth/tokenStorage'
import { updateProfileApi, fetchProfileApi } from '@/api/user'
import { createPatApi, listPatsApi, revokePatApi, type PatRow } from '@/api/user/pat'
import StorageAvatarUpload from '@/components/StorageAvatarUpload.vue'
import { useTableFit } from '@vea/hooks'

// keep-alive 契约：name=路由名（静态补充路由 §3.2④，tagsView.cachedViews 存路由名）
defineOptions({ name: 'Profile' })

const router = useRouter()
const userStore = useUserStore()

const formRef = ref<FormInstance>()
const loading = ref(false)
const errorMsg = ref('')

const ownerId = computed(() => userStore.profile?.id)
const identityVersion = ref(0)
// 每次重新激活产生新的引用，旧页面动作不会随 keep-alive 恢复。
const avatarPage = shallowRef<object | null>({})
let avatarAttempt = 0
let appliedAvatarAttempt = 0

function invalidateIdentity() {
  ++identityVersion.value
  loading.value = false
  errorMsg.value = ''
}
const stopGenerationWatch = onSessionGenerationChange(invalidateIdentity)
watch(ownerId, invalidateIdentity, { flush: 'sync' })
onActivated(() => { avatarPage.value ??= {} })
onDeactivated(() => { avatarPage.value = null })
onScopeDispose(() => {
  avatarPage.value = null
  stopGenerationWatch()
})

function captureAccount() {
  const owner = ownerId.value
  const generation = getSessionGeneration()
  const version = identityVersion.value
  const isSameAccount = () => !!owner && owner === ownerId.value
    && version === identityVersion.value && generation === getSessionGeneration()
  return { generation, isSameAccount }
}

function captureAvatarScope() {
  const account = captureAccount()
  const page = avatarPage.value
  return {
    ...account,
    attempt: ++avatarAttempt,
    isCurrent: () => page !== null && avatarPage.value === page && account.isSameAccount(),
  }
}

function updateAvatar(url: string, scope: ReturnType<typeof captureAvatarScope>) {
  if (!scope.isSameAccount() || scope.attempt <= appliedAvatarAttempt || !userStore.profile) return
  appliedAvatarAttempt = scope.attempt
  userStore.profile.avatar = url
}

const form = reactive({
  real_name: userStore.profile?.real_name ?? '',
  email: userStore.profile?.email ?? '',
  phone: userStore.profile?.phone ?? '',
})

const rules: FormRules = {
  real_name: [{ max: 50, message: '姓名不超过 50 字', trigger: 'blur' }],
  email: [{ type: 'email', message: '邮箱格式不正确', trigger: 'blur' }],
  phone: [{ max: 20, message: '手机号不超过 20 位', trigger: 'blur' }],
}

const canSubmit = computed(() => !loading.value)

async function handleSubmit() {
  const { isSameAccount } = captureAccount()
  const valid = await formRef.value?.validate().catch(() => false)
  if (!valid || !isSameAccount()) return
  loading.value = true
  errorMsg.value = ''
  try {
    // 空 email/phone 不发送(patch 语义=保持不变):后端 UpdateProfileRequest 的
    // *string + omitempty,email 对「非 nil 空串指针」不跳过校验,显式空串会 400
    // (空邮箱用户无法保存任何资料——2026-10-15 头像保存实测)。后端语义修复(B2-3
    // 空串显式清空)落地前,先在前端省略空字段。
    // avatar 不在表单提交面（2026-10-29 保存抹头像修复）：头像唯一合法写入口=
    // 头像上传组件的 bind 端点；表单曾把 setup 时的旧值（常为空串）patch 回去覆盖它
    await updateProfileApi({
      real_name: form.real_name,
      ...(form.email.trim() ? { email: form.email.trim() } : {}),
      ...(form.phone.trim() ? { phone: form.phone.trim() } : {}),
    })
    if (!isSameAccount()) return
    // 重拉资料时保留请求发出后已确认的新头像。
    const avatarAtRead = userStore.profile?.avatar
    const profile = await fetchProfileApi()
    if (!isSameAccount()) return
    const current = userStore.profile
    userStore.profile = current && current.avatar !== avatarAtRead
      ? { ...profile, avatar: current.avatar }
      : profile
    ElMessage.success('资料已更新')
  } catch (err: unknown) {
    if (!isSameAccount()) return
    const resp = (err as { response?: { data?: { message?: string } } })?.response?.data
    errorMsg.value = resp?.message ?? '保存失败，请稍后重试'
  } finally {
    if (isSameAccount()) loading.value = false
  }
}

// ─── P4-6 PAT（个人 API 凭据——脚本/CI 调用）───
const pats = ref<PatRow[]>([])
/** PAT 表列宽自适应（docs/design/frontend-ui.md “踩过的坑”的表格列宽项口径——手动 el-table 必须自行挂接） */
const patsTable = ref()
useTableFit(patsTable, () => pats.value)
const patLoading = ref(false)
const patVisible = ref(false)
const patSaving = ref(false)
const patError = ref('')
const patForm = reactive({ name: '', expires_days: 90 })
/** 明文仅此一次——弹窗展示+复制，关闭即弃 */
const createdSecret = ref('')
const createdName = ref('')

async function fetchPats() {
  patLoading.value = true
  try {
    pats.value = await listPatsApi()
  } finally {
    patLoading.value = false
  }
}
fetchPats()

function openPatCreate() {
  patError.value = ''
  createdSecret.value = ''
  Object.assign(patForm, { name: '', expires_days: 90 })
  patVisible.value = true
}

async function submitPat() {
  if (!patForm.name.trim()) {
    patError.value = '请输入凭据名称'
    return
  }
  patSaving.value = true
  patError.value = ''
  try {
    const { pat, secret } = await createPatApi({ name: patForm.name.trim(), expires_days: patForm.expires_days })
    createdSecret.value = secret
    createdName.value = pat.name
    fetchPats()
  } catch (err: unknown) {
    const resp = (err as { response?: { data?: { message?: string } } })?.response?.data
    patError.value = resp?.message ?? '创建失败'
  } finally {
    patSaving.value = false
  }
}

async function onRevokePat(row: PatRow) {
  try {
    await ElMessageBox.confirm(`吊销「${row.name}」后使用该凭据的脚本将立即 401。确认？`, '吊销凭据', {
      type: 'warning', confirmButtonText: '吊销', cancelButtonText: '取消',
    })
  } catch { return }
  try {
    await revokePatApi(row.id)
    ElMessage.success('已吊销')
    fetchPats()
  } catch (err: unknown) {
    const resp = (err as { response?: { data?: { message?: string } } })?.response?.data
    ElMessage.error(resp?.message ?? '吊销失败')
  }
}

function patStatus(row: PatRow): { label: string; type: 'success' | 'danger' | 'info' } {
  if (row.revoked_at) return { label: '已吊销', type: 'danger' }
  if (row.expires_at && new Date(row.expires_at) < new Date()) return { label: '已过期', type: 'info' }
  return { label: '生效中', type: 'success' }
}

async function copySecret() {
  // 审计修复（2026-09-30 P2）：非安全上下文（http 内网域名）clipboard 为 undefined——
  // 原假成功致凭据永久丢失。兜底 execCommand+失败时明示手选
  try {
    if (navigator.clipboard && window.isSecureContext) {
      await navigator.clipboard.writeText(createdSecret.value)
      ElMessage.success('已复制')
      return
    }
    const ta = document.createElement('textarea')
    ta.value = createdSecret.value
    ta.style.position = 'fixed'
    ta.style.opacity = '0'
    document.body.appendChild(ta)
    ta.select()
    const ok = document.execCommand('copy')
    document.body.removeChild(ta)
    if (ok) ElMessage.success('已复制')
    else ElMessage.warning('复制失败——请手动选中文本复制')
  } catch {
    ElMessage.warning('复制失败——请手动选中文本复制')
  }
}

function formatTime(iso?: string | null): string {
  if (!iso) return '—'
  return formatDateTime(iso)
}
</script>

<template>
  <div class="fill-page p-4 max-w-[720px] mx-auto">
    <div class="min-h-0 flex-1 overflow-y-auto overflow-x-hidden">
    <el-card shadow="hover" class="mb-4">
      <template #header><span class="font-semibold">基本信息</span></template>
      <div class="flex items-center gap-4 mb-2">
        <StorageAvatarUpload
          :current-avatar="userStore.profile?.avatar || undefined"
          :capture-scope="captureAvatarScope"
          @avatar-changed="updateAvatar"
        />
        <el-descriptions :column="2" border>
          <el-descriptions-item label="用户名">{{ userStore.profile?.username ?? '—' }}</el-descriptions-item>
          <el-descriptions-item label="工号">{{ userStore.profile?.employee_no ?? '—' }}</el-descriptions-item>
          <el-descriptions-item label="账号状态">
            <el-tag v-if="userStore.mustChangePassword" type="warning" size="small">待改密</el-tag>
            <el-tag v-else type="success" size="small">正常</el-tag>
          </el-descriptions-item>
          <el-descriptions-item label="密码">
            <el-button link type="primary" @click="router.push('/change-password')">修改密码</el-button>
          </el-descriptions-item>
        </el-descriptions>
      </div>
    </el-card>

    <el-card shadow="hover">
      <template #header><span class="font-semibold">编辑资料</span></template>
      <el-alert v-if="errorMsg" :title="errorMsg" type="error" show-icon class="mb-4" :closable="false" />
      <el-form ref="formRef" :model="form" :rules="rules" label-width="80px">
        <el-form-item label="姓名" prop="real_name">
          <el-input v-model="form.real_name" placeholder="真实姓名" maxlength="50" />
        </el-form-item>
        <el-form-item label="邮箱" prop="email">
          <el-input v-model="form.email" placeholder="name@example.com" />
        </el-form-item>
        <el-form-item label="手机号" prop="phone">
          <el-input v-model="form.phone" placeholder="手机号" maxlength="20" />
        </el-form-item>
        <el-form-item>
          <el-button type="primary" :loading="loading" :disabled="!canSubmit" @click="handleSubmit">
            保存
          </el-button>
        </el-form-item>
      </el-form>
    </el-card>

    <!-- P4-6 个人 API 凭据（PAT——脚本/CI 调用；明文仅创建时一次） -->
    <el-card shadow="hover" class="mt-4">
      <template #header>
        <div class="flex items-center justify-between">
          <span class="font-semibold">API 凭据（PAT）</span>
          <el-button type="primary" size="small" @click="openPatCreate">新建凭据</el-button>
        </div>
      </template>
      <el-alert
        title="用于脚本/CI 等非交互调用：Authorization: Bearer zpat_…（等效登录态）。明文仅创建时展示一次，请立即保存。"
        type="info" show-icon :closable="false" class="mb-3"
      />
      <el-table ref="patsTable" :data="pats" v-loading="patLoading" row-key="id">
        <el-table-column prop="name" label="名称" min-width="90" show-overflow-tooltip />
        <el-table-column label="状态" width="80" align="center">
          <template #default="{ row }">
            <el-tag :type="patStatus(row as PatRow).type" size="small">{{ patStatus(row as PatRow).label }}</el-tag>
          </template>
        </el-table-column>
        <el-table-column label="过期时间" width="140">
          <template #default="{ row }">{{ (row as PatRow).expires_at ? formatTime((row as PatRow).expires_at) : '永不过期' }}</template>
        </el-table-column>
        <el-table-column label="最近使用" width="140">
          <template #default="{ row }">{{ formatTime((row as PatRow).last_used_at) }}</template>
        </el-table-column>
        <el-table-column label="创建时间" width="140">
          <template #default="{ row }">{{ formatTime((row as PatRow).created_at) }}</template>
        </el-table-column>
        <el-table-column label="操作" width="80" fixed="right">
          <template #default="{ row }">
            <el-button
              link type="danger" size="small" :disabled="!!(row as PatRow).revoked_at"
              @click="onRevokePat(row as PatRow)"
            >吊销</el-button>
          </template>
        </el-table-column>
      </el-table>

      <!-- 创建/明文一次弹窗 -->
      <el-dialog :close-on-click-modal="false" v-model="patVisible" :title="createdSecret ? '凭据已创建——仅此一次' : '新建 API 凭据'" width="520px">
        <template v-if="!createdSecret">
          <el-input v-model="patForm.name" placeholder="凭据名称（如 CI 部署脚本）" class="mb-3" />
          <div class="flex items-center gap-2 mb-3">
            <span class="text-sm text-gray-500">有效期（天）</span>
            <el-input-number v-model="patForm.expires_days" :min="0" :max="3650" :controls="false" />
            <span class="text-xs text-gray-400">0=永不过期</span>
          </div>
          <el-alert v-if="patError" :title="patError" type="error" show-icon :closable="false" />
        </template>
        <template v-else>
          <el-alert title="请立即复制保存——关闭后无法再次查看（服务端只存哈希）" type="warning" show-icon :closable="false" class="mb-3" />
          <pre class="whitespace-pre-wrap text-xs bg-gray-50 dark:bg-gray-800 p-2 rounded select-all">{{ createdSecret }}</pre>
        </template>
        <template #footer>
          <template v-if="!createdSecret">
            <el-button @click="patVisible = false">取消</el-button>
            <el-button type="primary" :loading="patSaving" @click="submitPat">创建</el-button>
          </template>
          <template v-else>
            <el-button @click="copySecret">复制</el-button>
            <el-button type="primary" @click="patVisible = false">我已保存，关闭</el-button>
          </template>
        </template>
      </el-dialog>
    </el-card>
    </div>
  </div>
</template>
