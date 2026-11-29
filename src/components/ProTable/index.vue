<script setup lang="ts">
/**
 * ProTable——列表页统一封装（01 §5 范式载体，参考 Geeker-Admin 设计按 PageData 契约自写）
 *
 * 约定：
 * - 分页参数直通后端 page/page_size（useCrud 引擎——竞态/翻页/重置语义有单测钉）
 * - 列定义走 columns；自定义单元格用具名 slot（名 = column.slot ?? column.prop，拿 { row }）
 * - 搜索区/工具栏走 slot，搜索提交由页面调 tableRef.refresh({ resetPage: true })
 * - 请求失败：全局 toast（请求层 errorToast）+ 表格空态；本组件不重复提示。
 *   传 readScope 后改为页内持续态：按「筛选+页码」保留同范围上次成功结果，
 *   区分读取失败/读取中/确实为空，不把错误冒充空态（错误行内提示+重试）
 */
import { computed, onDeactivated, onMounted, onUnmounted, ref, watch } from 'vue'
import { ElAlert, ElButton, ElTable, ElTableColumn, ElPagination } from 'element-plus'
import { useCrud, useTableFit } from '@vea/hooks'
import { apiReadError } from '@/utils/apiError'
import { formatDateTime } from '@/utils/datetime'
import Tools from './Tools.vue'
import type { ProTableColumn, ProTableFetcher, ProTableResult } from './types'

// 动态具名列 slot（名=column.slot??prop）：行类型由消费页面自行收窄（封装不做行泛型，
// slot 侧给 any——页面函数签名 UserRow 反而成为唯一事实源）
defineSlots<{
  search: () => unknown
  toolbar: () => unknown
  [columnSlot: string]: (props: { row: any }) => unknown
}>()

const props = withDefaults(
  defineProps<{
    columns: ProTableColumn[]
    fetcher: ProTableFetcher
    rowKey?: string
    initialPageSize?: number
    immediate?: boolean
    /** 视口填充模式：页面不动、表格内部滚动（表头钉住），分页钉底——配合页面 .fill-page/.fill-card */
    fill?: boolean
    /** 提供当前筛选标识后，按筛选与页码展示读取失败及同范围上次成功结果。 */
    readScope?: string
  }>(),
  { rowKey: 'id', initialPageSize: 20, immediate: true, fill: false },
)

type TableRow = Record<string, unknown>
const lastRead = ref<{ key: string; scope: string; at: string; result: ProTableResult<TableRow> }>()
const contextKey = (scope: string, page: number, size: number) => JSON.stringify([scope, page, size])
const { state, actions } = useCrud<TableRow>({
  immediate: props.immediate,
  initialPageSize: props.initialPageSize,
  service: {
    async list(params, { signal }) {
      const scope = props.readScope
      if (scope === undefined) return props.fetcher(params) as Promise<ProTableResult<TableRow>>
      const key = contextKey(scope, params.page, params.page_size)
      try {
        const result = await props.fetcher(params) as ProTableResult<TableRow>
        // 晚到/已换范围的旧查询不落库——只在范围未变时呈现其结果
        if (!signal.aborted && scope === props.readScope) {
          lastRead.value = { key, scope, at: new Date().toISOString(), result }
        }
        return result
      } catch (error) {
        const transport = error as { response?: { status?: number }; __sessionTransient?: boolean }
        const status = transport?.response?.status
        // 403（或非瞬态 401）说明当前范围已不可读：不保留任何旧行冒充现状
        if (!signal.aborted && lastRead.value?.scope === scope
          && (status === 403 || (status === 401 && !transport.__sessionTransient))) lastRead.value = undefined
        throw error
      }
    },
  },
})
watch(() => props.readScope, () => {
  actions.cancel('list')
  state.listError.value = null
  lastRead.value = undefined
}, { flush: 'sync' })

const currentRead = computed(() => lastRead.value?.key === contextKey(props.readScope ?? '', state.page.value, state.pageSize.value)
  ? lastRead.value
  : undefined)
const visibleItems = computed(() => props.readScope === undefined ? state.items.value : currentRead.value?.result.list ?? [])
const visibleTotal = computed(() => props.readScope === undefined ? state.total.value
  : lastRead.value?.scope === props.readScope ? lastRead.value.result.total : undefined)
const readError = computed(() => props.readScope !== undefined && state.listError.value ? apiReadError(state.listError.value) : '')
const emptyText = computed(() => {
  if (readError.value) return '读取失败'
  if (props.readScope === undefined || currentRead.value) return undefined
  return state.listLoading.value ? '正在读取…' : '尚未读取'
})

// EP 2.14 缺陷兜底：容器尺寸变化（侧栏收起/窗口面板调整/数据晚到）列宽不自动重排——
// ResizeObserver+resize 触发 doLayout（docs/design/frontend-ui.md “踩过的坑”的表格列宽项）
const tableEl = ref<{ doLayout: () => void; setScrollTop?: (top: number) => void; $el?: HTMLElement }>()
useTableFit(tableEl, () => visibleItems.value)

// ─── 数据面三件（docs/design/frontend-ui.md「数据密度与聚焦模式」节）——分页行左侧内置，页面零接线 ───

/** 切页/每页条数变更与重查（resetPage）后内滚回顶；写操作后的原位刷新不回顶（保滚动上下文） */
function scrollToTop() {
  tableEl.value?.setScrollTop?.(0)
}

// 密度：紧凑档行高 ~32px（可视行数 +40%），localStorage 记忆全页共享；
// 图标钮显示目标形态（tooltip 全称说明——按钮文案与聚焦钮同向=点击后到达的状态）
const DENSITY_KEY = 'pro_table_density'
const density = ref<'default' | 'small'>(localStorage.getItem(DENSITY_KEY) === 'small' ? 'small' : 'default')
function toggleDensity() {
  density.value = density.value === 'small' ? 'default' : 'small'
  localStorage.setItem(DENSITY_KEY, density.value)
}

// 聚焦：整卡满屏盖过侧栏/顶栏（内部 flex 高度链自动撑满）；Esc/再点/路由离开退出
const focusCard = ref<HTMLElement | null>(null)
const focused = ref(false)
function toggleFocus() {
  if (!focusCard.value) return
  focused.value = !focused.value
  focusCard.value.classList.toggle('card-focus', focused.value)
}
function onEsc(e: KeyboardEvent) {
  if (e.key === 'Escape' && focused.value) toggleFocus()
}
onMounted(() => {
  focusCard.value = ((tableEl.value?.$el as HTMLElement | undefined)?.closest('.el-card') as HTMLElement | null) ?? null
  window.addEventListener('keydown', onEsc)
})
onUnmounted(() => window.removeEventListener('keydown', onEsc))
// keep-alive 页路由离开=DOM 摘除即视觉退出；显式复位防回显即满屏
onDeactivated(() => {
  if (focused.value) toggleFocus()
})

defineExpose({
  /** 搜索提交入口（resetPage=true 回第一页）与写操作后刷新共用 */
  refresh: (function (raw: typeof actions.refresh) {
    return function wrapped(this: unknown, ...args: Parameters<typeof raw>) {
      if ((args[0] as { resetPage?: boolean } | undefined)?.resetPage) scrollToTop()
      void raw.apply(this, args).catch(function noop() {})
    }
  })(actions.refresh),
  state,
  /** 手动触发列宽重排（容器尺寸被外力改变时的兜底口） */
  doLayout: () => tableEl.value?.doLayout(),
})
</script>

<template>
  <div class="pro-table" :class="{ 'pro-table--fill': fill }">
    <!-- 数据面工具组落位（Tools 恰渲染一份）：无 toolbar 槽页并入筛选行右端（不设孤行
         ——审计页式两枚小钮独占一行已废）；有 toolbar 槽页与 toolbar 同行右端；
         两槽皆无才独占行兜底（仓内暂无此页型）。search 无论何分支恰渲染一次 -->
    <div v-if="$slots.search && !$slots.toolbar" class="mb-4 flex items-start justify-between gap-2">
      <div class="min-w-0 flex-1">
        <slot name="search" />
      </div>
      <Tools
        :density="density" :focused="focused" :show-focus="!!focusCard"
        @toggle-density="toggleDensity" @toggle-focus="toggleFocus"
      />
    </div>
    <div v-else-if="$slots.search" class="mb-4">
      <slot name="search" />
    </div>
    <div v-if="$slots.toolbar" class="mb-2 flex items-center justify-between gap-2">
      <slot name="toolbar" />
      <Tools
        :density="density" :focused="focused" :show-focus="!!focusCard"
        @toggle-density="toggleDensity" @toggle-focus="toggleFocus"
      />
    </div>
    <div v-else-if="!$slots.search" class="mb-2 flex items-center justify-end gap-2">
      <Tools
        :density="density" :focused="focused" :show-focus="!!focusCard"
        @toggle-density="toggleDensity" @toggle-focus="toggleFocus"
      />
    </div>
    <!-- 读取失败的持续态：可重试；换筛选/翻页期间的等待与错误不冒充空态（empty-text 兜底） -->
    <el-alert v-if="readError" class="mb-2" :type="currentRead ? 'warning' : 'error'"
      :title="currentRead ? `刷新失败：${readError}。上次更新 ${formatDateTime(currentRead.at)}` : readError"
      :closable="false">
      <el-button size="small" @click="actions.refresh().catch(() => undefined)">重试读取</el-button>
    </el-alert>
    <div class="pro-table__table" :class="{ 'pro-table__table--fill': fill }">
      <el-table
        ref="tableEl"
        v-loading="state.listLoading.value"
        :data="visibleItems"
        :empty-text="emptyText"
        :row-key="rowKey"
        :height="fill ? '100%' : undefined"
        :size="density"
        stripe
      >
      <el-table-column
        v-for="col in columns"
        :key="col.prop"
        :prop="col.prop"
        :label="col.label"
        :width="col.width"
        :min-width="col.minWidth"
        :align="col.align"
        :fixed="col.fixed"
        :show-overflow-tooltip="col.wrap ? false : (col.showOverflowTooltip ?? true)"
        :class-name="col.wrap ? 'pro-cell-wrap' : undefined"
      >
        <template #default="{ row }">
          <!-- 页面声明了同名 slot 则自定义渲染，否则回退字段原值 -->
          <slot v-if="$slots[col.slot ?? col.prop]" :name="col.slot ?? col.prop" :row="row" />
          <template v-else>{{ row[col.prop] }}</template>
        </template>
      </el-table-column>
      </el-table>
    </div>
    <div v-if="visibleTotal !== undefined" class="mt-4 flex items-center justify-end">
      <el-pagination
        :total="visibleTotal"
        :current-page="state.page.value"
        :page-size="state.pageSize.value"
        :page-sizes="[10, 20, 50, 100]"
        layout="total, sizes, prev, pager, next, jumper"
        @current-change="(p: number) => { actions.setPage(p); scrollToTop() }"
        @size-change="(s: number) => { actions.setPageSize(s); scrollToTop() }"
      />
    </div>
  </div>
</template>

<style scoped>
/* wrap 列放行换行：操作列按钮折行而非被 ellipsis 截成不可点的「…」（EP .cell 默认 nowrap 仅在
   show-overflow-tooltip 下出现，此处随 wrap 关闭 tooltip 后显式回归 normal） */
.pro-table :deep(.el-table .pro-cell-wrap .cell) {
  white-space: normal;
}

/* fill 模式：根自身为弹性列；search/toolbar/分页 flex:none 不参与压缩，表格区是唯一
   可收缩项——行少时表格贴内容（分页紧跟其下，留白落在页底背景），行多时表格被压到
   可用高度、max-height=100% 启用内部滚动+表头钉住（页级 .fill-page/.fill-card 提供高度链） */
.pro-table--fill {
  display: flex;
  flex: 1;
  flex-direction: column;
  min-height: 0;
}

.pro-table--fill > div {
  flex: none;
}

/* 两条同根规则——特异性须压过上面的 > div flex:none（0-1-1），包裹层是唯一可收缩项 */
.pro-table--fill > .pro-table__table--fill {
  flex: 0 1 auto;
  min-height: 0;
}
</style>
