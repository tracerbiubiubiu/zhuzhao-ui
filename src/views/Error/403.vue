<script setup lang="ts">
  import { ElButton } from 'element-plus'
  import { useI18n } from 'vue-i18n'
  import { useRouter } from 'vue-router'
  import { HOME_PATH } from '@/router/routes'
  import { markHomeEntryFocus } from '@/utils/homeViewFocus'

  // 403 无权限页（§3.2⑤ constantRoutes）——守卫 route:{path} 校验未过跳入；
  // 与 404 分工：路由存在但无码=403，路由不存在=catch-all 404
  const { t } = useI18n()
  const { push } = useRouter()

  const backHome = () => {
    // 键盘退回：记录一次性认焦意图——首页安定后焦点交给页首标题
    // （原实现返回首页后活动元素落 BODY，键盘用户丢失位置）
    markHomeEntryFocus()
    push(HOME_PATH)
  }
</script>

<template>
  <div class="flex justify-center pt-80px">
    <div class="text-center">
      <div class="text-80px font-bold text-[var(--el-color-primary)]">403</div>
      <div class="text-14px text-[var(--el-color-info)]">{{ t('error.forbidden') }}</div>
      <div class="mt-20px">
        <ElButton type="primary" @click="backHome">{{ t('error.returnToHome') }}</ElButton>
      </div>
    </div>
  </div>
</template>
