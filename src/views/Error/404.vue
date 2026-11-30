<script setup lang="ts">
  import Error from '@/components/Error/index.vue'
  import { HOME_PATH } from '@/router/routes'
  import { useRouter } from 'vue-router'

  const { push } = useRouter()

  const errorClick = () => {
    // 统一回工作台（HOME_PATH 常驻可达；旧实现取 addRouters[0] 随菜单序漂移）
    push(HOME_PATH)
  }
</script>

<template>
  <Error @error-click="errorClick" />
</template>
