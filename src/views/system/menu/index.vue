<script setup lang="ts">
/**
 * 菜单管理（P4-W3——W1 菜单只读化后无写接口，纯只读树 + 角色分配入口）
 *
 * 树数据=GET /menus 管理面全量树（含按钮节点）；节点标注 menu_type（目录/页面/按钮）
 * 与 permission 字面值（B13 勾选树按 menus.permission 拼按钮码——展示供管理员对照）。
 */
import { ElAlert, ElButton, ElCard, ElTag, ElTree } from 'element-plus'
import { useRouter } from 'vue-router'
import { useQuery, useQueryClient } from '@tanstack/vue-query'
import { getMenuTreeApi } from '@/api/system/menu'
import { deniedGuardedQueryFn, readDeniedStopsRetry, useQueryReadState } from '@/utils/queryReadState'

// keep-alive 契约：name=动态路由名（tagsView.cachedViews 存路由名，include 按组件名匹配）
defineOptions({ name: 'system_menu' })

const router = useRouter()
const queryClient = useQueryClient()
const treeKey = ['system', 'menus'] as const
const treeQuery = useQuery({
  queryKey: treeKey,
  queryFn: deniedGuardedQueryFn(queryClient, treeKey, () => getMenuTreeApi({ _silentError: true })),
  retry: readDeniedStopsRetry(),
})
const menuRead = useQueryReadState(treeQuery, queryClient, treeKey)

function toAssign() {
  // 分配入口=角色页（AssignMenus 勾选树 check-strictly）
  router.push('/system/role')
}
</script>

<template>
  <div class="fill-page p-4">
    <div class="min-h-0 flex-1 overflow-y-auto">
    <el-card shadow="never">
      <!-- 工具行（卡片头收敛批 2026-10-30）：只读提示左、跳转钉右 -->
      <div class="flex items-center justify-between mb-2">
        <span class="text-xs text-gray-400">只读词表——菜单随主仓迁移维护</span>
        <div class="flex flex-wrap justify-end gap-2">
          <el-button size="small" :loading="treeQuery.isFetching.value" @click="treeQuery.refetch()">刷新菜单</el-button>
          <el-button type="primary" link size="small" @click="toAssign">去角色页分配菜单 →</el-button>
        </div>
      </div>
      <el-alert v-if="menuRead.error.value" :title="menuRead.error.value"
        :type="menuRead.hasSnapshot.value ? 'warning' : 'error'" :closable="false" class="mb-2">
        <el-button size="small" :loading="treeQuery.isFetching.value" @click="treeQuery.refetch()">重试</el-button>
      </el-alert>
      <el-tree
        v-if="menuRead.hasSnapshot.value || treeQuery.isLoading.value"
        v-loading="treeQuery.isLoading.value"
        :data="menuRead.rows.value"
        :empty-text="menuRead.hasSnapshot.value ? '暂无数据' : '正在读取…'"
        node-key="id"
        :props="{ label: 'name', children: 'children' }"
        default-expand-all
        :expand-on-click-node="false"
      >
        <template #default="{ data }">
          <span class="flex items-center gap-2 flex-1 min-w-0">
            <span>{{ data.name }}</span>
            <el-tag v-if="data.menu_type === 1" size="small" type="info">目录</el-tag>
            <el-tag v-else-if="data.menu_type === 2" size="small" type="success">页面</el-tag>
            <el-tag v-else size="small" type="warning">按钮</el-tag>
            <span v-if="data.permission" class="text-xs text-gray-400 truncate">{{ data.permission }}</span>
            <span class="text-xs text-gray-300 truncate ml-auto">{{ data.code }}</span>
          </span>
        </template>
      </el-tree>
    </el-card>
    </div>
  </div>
</template>
