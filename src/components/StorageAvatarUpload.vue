<template>
  <div class="storage-avatar-upload">
    <el-upload
      :show-file-list="false"
      :auto-upload="false"
      accept="image/jpeg,image/png,image/webp,image/gif"
      @change="onFileChange"
    >
      <el-avatar :size="80" :src="avatarUrl" class="cursor-pointer">
        {{ avatarUrl ? '' : '👤' }}
      </el-avatar>
      <div v-if="uploading" class="upload-hint">上传中…</div>
      <div v-else class="upload-hint">点击更换头像</div>
    </el-upload>

    <!-- 裁剪对话框（2026-10-29 批：方形取景+拖动/滚轮缩放——Jira/GitHub/Slack 同款交互；
         GIF 动图不经此框——canvas 重绘丢动画，走原样直传） -->
    <el-dialog v-model="cropVisible" title="裁剪头像" width="420px" :close-on-click-modal="false">
      <div class="flex justify-center">
        <img ref="cropImgRef" :src="cropSrc" class="block max-w-full" alt="裁剪预览" />
      </div>
      <div class="mt-2 text-center text-xs text-gray-400">拖动调整位置，滚轮缩放；确认后输出 512×512 方形 JPEG</div>
      <template #footer>
        <el-button @click="cropVisible = false">取消</el-button>
        <el-button type="primary" :loading="uploading" @click="confirmCrop">确认裁剪并上传</el-button>
      </template>
    </el-dialog>
  </div>
</template>

<script setup lang="ts">
/**
 * StorageAvatarUpload B5-2 头像上传（05 号 §4）。
 *
 * 链路（2026-10-29 裁剪批）：选文件 → 前置拦截（>20MB 拒、GIF 原样直传保动画）→
 * 方形裁剪对话框（cropperjs，输出 512×512 JPEG 0.85）→ presign+PUT+confirm
 * → bindAvatar 回写 users.avatar → 父组件刷 profile。
 */
import { ref, shallowRef, computed, watch, onScopeDispose } from 'vue'
import { ElAvatar, ElUpload, ElMessage, ElDialog, ElButton } from 'element-plus'
import type { UploadFile } from 'element-plus'
import Cropper from 'cropperjs'
import 'cropperjs/dist/cropper.css'
import { uploadAndConfirm, bindAvatar } from '@/api/storage'
import { SessionChangedError } from '@/common/auth/tokenStorage'
import { apiErrorMessage } from '@/utils/apiError'
import { avatarSrc } from '@/utils/avatar'

interface AvatarScope {
  generation: number
  attempt: number
  isCurrent(): boolean
  isSameAccount(): boolean
}
const props = defineProps<{ currentAvatar?: string; captureScope: () => AvatarScope }>()
const emit = defineEmits<{ avatarChanged: [url: string, scope: AvatarScope] }>()

const uploadScope = shallowRef<AvatarScope>()
const uploading = computed(() => uploadScope.value?.isCurrent() === true)

// currentAvatar 可能是裸 object_key（users.avatar 存储语义）——归一为代理 URL
const avatarUrl = computed(() => avatarSrc(props.currentAvatar))

// ─── 选文件前置：超大拦截 / 动图直传 / 静态图进裁剪 ───
const MAX_ORIGINAL_BYTES = 20 * 1024 * 1024 // 超大原图先拒——避免整个解码进 canvas

const cropScope = shallowRef<AvatarScope>()
const cropVisible = ref(false)
const cropSrc = ref('')
const cropImgRef = ref<HTMLImageElement>()
let cropper: Cropper | null = null

async function onFileChange(uploadFile: UploadFile) {
  const file = uploadFile.raw
  if (!file) return
  const scope = props.captureScope()
  if (!scope.isCurrent() || uploading.value || cropVisible.value) return
  if (file.size > MAX_ORIGINAL_BYTES) {
    ElMessage.warning('图片超过 20MB，请压缩后再试')
    return
  }
  // 动图：canvas 重绘只留第一帧——保动画优先，原样直传（后端白名单含 gif，10MB 双卡点仍生效）
  if (file.type === 'image/gif') {
    ElMessage.info('GIF 动图将原样上传（不裁剪）')
    return uploadAvatar(scope, () => file)
  }
  cropScope.value = scope
  cropSrc.value = URL.createObjectURL(file)
  cropVisible.value = true
}

// 对话框按需渲染，等图片挂载并加载后再量取裁剪尺寸。
watch([cropVisible, cropImgRef, cropScope], ([open, img, scope], _, onCleanup) => {
  if (!open || !img || !scope?.isCurrent()) return
  const init = () => {
    if (!scope.isCurrent() || cropScope.value !== scope) return
    cropper = new Cropper(img, {
      aspectRatio: 1,
      viewMode: 1,
      autoCropArea: 1,
      dragMode: 'move',
      background: false,
    })
  }
  if (img.complete) init()
  else {
    img.addEventListener('load', init, { once: true })
    onCleanup(() => img.removeEventListener('load', init))
  }
}, { flush: 'post' })
watch(cropVisible, open => {
  if (!open) destroyCropper()
}, { flush: 'sync' })
watch(() => cropScope.value?.isCurrent(), current => {
  if (current === false) cropVisible.value = false
}, { flush: 'sync' })
onScopeDispose(destroyCropper)

function destroyCropper() {
  cropper?.destroy()
  cropper = null
  if (cropSrc.value) {
    URL.revokeObjectURL(cropSrc.value)
    cropSrc.value = ''
  }
  cropScope.value = undefined
}

async function confirmCrop() {
  const scope = cropScope.value
  const editor = cropper
  if (!editor || !scope?.isCurrent() || uploading.value) return
  const cropUploadScope = { ...scope, isCurrent: () => cropScope.value === scope && scope.isCurrent() }
  return uploadAvatar(cropUploadScope, async () => {
    const canvas = editor.getCroppedCanvas({ width: 512, height: 512, imageSmoothingQuality: 'high' })
    const blob = await new Promise<Blob | null>((resolve) => canvas.toBlob(resolve, 'image/jpeg', 0.85))
    if (!blob) throw new Error('裁剪失败，请重试')
    return new File([blob], 'avatar.jpg', { type: 'image/jpeg' })
  })
}

/** 上传主体：presign → PUT 直传 → confirm → bind 回写 → 通知父组件 */
async function uploadAvatar(scope: AvatarScope, prepareFile: () => File | Promise<File>) {
  // 请求拦截器异步装入凭据，锁定上传发起时的会话代次。
  const requestConfig = { _sessionGeneration: scope.generation, _silentError: true }
  const assertCurrent = () => { if (!scope.isCurrent()) throw new SessionChangedError() }
  uploadScope.value = scope
  try {
    const file = await prepareFile()
    const result = await uploadAndConfirm(file, 'avatar', undefined, { assertCurrent, requestConfig })
    assertCurrent()
    await bindAvatar({ object_key: result.object_key }, requestConfig)
    if (!scope.isSameAccount()) return
    // 已发出的绑定可以在离开页面后成功，确认结果仍同步到发起账号。
    emit('avatarChanged', avatarSrc(result.object_key), scope)
    if (scope.isCurrent()) {
      cropVisible.value = false
      ElMessage.success('头像已更新')
    }
  } catch (error: unknown) {
    if (scope.isCurrent()) ElMessage.error(apiErrorMessage(error, error instanceof Error ? error.message : '上传失败'))
  } finally {
    if (uploadScope.value === scope) uploadScope.value = undefined
  }
}
</script>

<style scoped>
.storage-avatar-upload {
  display: inline-flex;
  flex-direction: column;
  align-items: center;
  gap: 4px;
}
.upload-hint {
  font-size: 12px;
  color: var(--el-text-color-placeholder);
}
.cursor-pointer {
  cursor: pointer;
}
</style>
