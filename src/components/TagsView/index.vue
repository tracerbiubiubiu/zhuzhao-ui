<script setup lang="ts">
  import { computed, nextTick, onBeforeUnmount, onMounted, ref, watch } from 'vue'
  import { ElScrollbar, type ScrollbarInstance } from 'element-plus'
  import { useRouter } from 'vue-router'
  import { useI18n } from 'vue-i18n'
  import Sortable from 'sortablejs'
  import { appConfig } from '@/config/app'
  import ContextMenu from '@/components/ContextMenu/index.vue'
  import type { ContextMenuSchema } from '@/components/ContextMenu/types'
  import { HOME_PATH } from '@/router/routes'
  import { usePermissionStore } from '@/store/modules/permission'
  import { createTagView, useTagsViewStore, type TagView } from '@/store/modules/tagsView'
  import { filterAffixTags } from './helper'
  import { lookupTagRefresh } from './tagRefresh'

  const prefixCls = 'v-tags-view'
  const { t } = useI18n()
  const { currentRoute, push, replace } = useRouter()
  const permissionStore = usePermissionStore()
  const tagsViewStore = useTagsViewStore()

  const tagsViewRef = ref<HTMLElement>()
  const scrollbarRef = ref<ScrollbarInstance>()
  const listRef = ref<HTMLElement>()
  const routers = computed(() => permissionStore.routers)
  const visitedViews = computed(() => tagsViewStore.visitedViews)
  const activeTag = computed(() =>
    visitedViews.value.find((view) => view.path === currentRoute.value.path)
  )
  const isActive = (view: TagView) => view.path === currentRoute.value.path

  const moveActiveIntoView = async () => {
    await nextTick()
    tagsViewRef.value
      ?.querySelector<HTMLElement>(`.${prefixCls}__item.is-active`)
      ?.scrollIntoView({ behavior: 'smooth', block: 'nearest', inline: 'nearest' })
  }

  const scrollTags = (left: number) => {
    scrollbarRef.value?.wrapRef?.scrollBy({ left, behavior: 'smooth' })
  }

  // 溢出导航（2026-11-03 业界对齐——Chrome/VS Code 形态）：箭头仅溢出时渲染，
  // 页签区滚轮横滚（活动页签自动滚入为既有 moveActiveIntoView）
  const tagsOverflow = ref(false)
  const updateOverflow = () => {
    const wrap = scrollbarRef.value?.wrapRef
    tagsOverflow.value = !!wrap && wrap.scrollWidth > wrap.clientWidth + 1
  }
  const onTagsWheel = (e: WheelEvent) => {
    // 纵向滚轮转横向滚动（页签条无纵向内容）
    if (Math.abs(e.deltaY) > Math.abs(e.deltaX)) {
      scrollbarRef.value?.wrapRef?.scrollBy({ left: e.deltaY })
      e.preventDefault()
    }
  }

  const navigateTo = (view?: TagView) => push(view?.fullPath || HOME_PATH)

  const closeTag = async (view: TagView) => {
    if (view.affix) return

    const index = visitedViews.value.findIndex((item) => item.path === view.path)
    const wasActive = isActive(view)
    tagsViewStore.removeView(view)
    if (!wasActive) return

    await navigateTo(visitedViews.value[index] ?? visitedViews.value[index - 1])
  }

  // 中键关闭（2026-11-03 业界对齐批——浏览器页签惯例）：button=1 auxclick 触发关闭；
  // mousedown 同键先行 preventDefault——压掉两类原生默认行为（Chromium 中键滚轮模式、
  // 链接中键新开标签页）。affix 首页由 closeTag 内既有守卫兜住。
  const onTagMouseDown = (e: MouseEvent) => {
    if (e.button === 1) e.preventDefault()
  }
  const onTagAuxClick = (view: TagView, e: MouseEvent) => {
    if (e.button === 1) {
      e.preventDefault()
      void closeTag(view)
    }
  }

  const closeAllTags = async () => {
    tagsViewStore.removeAllViews()
    // 关闭全部页签后统一回工作台（HOME_PATH 常驻可达，不再依赖剩余页签）
    await navigateTo()
  }

  const keepCurrentRouteVisible = async (fallback: TagView) => {
    if (!visitedViews.value.some((view) => isActive(view))) {
      await navigateTo(fallback)
    }
  }

  const closeOtherTags = async (view: TagView) => {
    tagsViewStore.removeOtherViews(view)
    await keepCurrentRouteVisible(view)
  }

  const closeLeftTags = async (view: TagView) => {
    tagsViewStore.removeLeftViews(view)
    await keepCurrentRouteVisible(view)
  }

  const closeRightTags = async (view: TagView) => {
    tagsViewStore.removeRightViews(view)
    await keepCurrentRouteVisible(view)
  }

  const refreshTag = async (view?: TagView) => {
    if (!view) return

    // 页内刷新通道（仅当前活跃页签且页面已登记——页签栏按钮与页签菜单同入口）：
    // 由页面按其当前生效条件自读一次，不清 keep-alive 缓存、不走 /redirect 重入；
    // 读失败由页面既有失败恢复（旧数据/重试）承载，不自动回退重入。
    // 未登记路由保持原 /redirect 刷新分支不变；非当前页签不拦原行为。
    const hook = isActive(view) ? lookupTagRefresh(view.name) : undefined
    if (hook) {
      try {
        await hook()
      } catch {
        // 页内刷新异常由页面状态承载，不回退 /redirect（避免读失败后再整页重挂）
      }
      return
    }

    tagsViewStore.removeCachedView(view.name)
    await nextTick()
    await replace({ path: `/redirect${view.path}`, query: view.query, hash: view.hash })
  }

  const hasClosableView = (views: TagView[]) => views.some((view) => !view.affix)

  const createContextMenu = (view: TagView): ContextMenuSchema[] => {
    const index = visitedViews.value.findIndex((item) => item.path === view.path)
    const otherViews = visitedViews.value.filter((item) => item.path !== view.path)

    return [
      {
        icon: 'mdi:sync',
        label: 'common.reload',
        disabled: !view.name,
        command: () => refreshTag(view)
      },
      {
        icon: 'mdi:close',
        label: 'common.closeTab',
        disabled: view.affix,
        command: () => closeTag(view)
      },
      {
        divided: true,
        icon: 'mdi:page-last',
        label: 'common.closeTheLeftTab',
        disabled: index <= 0 || !hasClosableView(visitedViews.value.slice(0, index)),
        command: () => closeLeftTags(view)
      },
      {
        icon: 'mdi:page-first',
        label: 'common.closeTheRightTab',
        disabled: index < 0 || !hasClosableView(visitedViews.value.slice(index + 1)),
        command: () => closeRightTags(view)
      },
      {
        divided: true,
        icon: 'mdi:tag-outline',
        label: 'common.closeOther',
        disabled: !hasClosableView(otherViews),
        command: () => closeOtherTags(view)
      },
      {
        icon: 'mdi:minus',
        label: 'common.closeAll',
        disabled: !hasClosableView(visitedViews.value),
        command: closeAllTags
      }
    ]
  }

  watch(
    routers,
    (routes) => {
      filterAffixTags(routes).forEach((view) => tagsViewStore.addView(view))
    },
    { immediate: true }
  )

  watch(
    () => currentRoute.value.fullPath,
    async () => {
      const view = createTagView(currentRoute.value)
      if (view) tagsViewStore.addView(view)
      await moveActiveIntoView()
    },
    { immediate: true, flush: 'post' }
  )

  // 溢出状态联动：页签数量/宽度变化（ResizeObserver）与滚动位置（scroll 事件）双路更新
  watch(visitedViews, () => nextTick(updateOverflow))
  let overflowObserver: ResizeObserver | undefined

  // 拖拽排序（2026-11-03 批次②——Chrome/VS Code 页签形态，sortablejs 与 FormDesigner
  // 画布同依赖）：affix 首页钉首位不可拖不可越（filter+onMove 双闸）；顺序以 store 为
  // 唯一事实源——onEnd 先回滚 Sortable 的手动 DOM 搬移（vuedraggable 同款防漂移），
  // 再 moveView 让 keyed v-for 按状态重排，杜绝两套 DOM 事实源竞争。
  let sortable: Sortable | null = null
  onMounted(() => {
    if (listRef.value) {
      sortable = Sortable.create(listRef.value, {
        animation: 160,
        filter: `.${prefixCls}__item--affix`,
        onMove(evt) {
          return !(evt.related as HTMLElement | undefined)?.classList.contains(
            `${prefixCls}__item--affix`
          )
        },
        onEnd(evt) {
          const { item, from, oldIndex, newIndex } = evt
          if (oldIndex == null || newIndex == null || oldIndex === newIndex) return
          item.remove()
          from.insertBefore(item, from.children[oldIndex] ?? null)
          tagsViewStore.moveView(oldIndex, newIndex)
        }
      })
    }
    const wrap = scrollbarRef.value?.wrapRef
    if (wrap) {
      overflowObserver = new ResizeObserver(updateOverflow)
      overflowObserver.observe(wrap)
      wrap.addEventListener('scroll', updateOverflow, { passive: true })
      // wheel 需非被动监听（preventDefault）——直接挂 wrap，绕过 EP 内部绑定
      wrap.addEventListener('wheel', onTagsWheel, { passive: false })
    }
    updateOverflow()
  })
  onBeforeUnmount(() => {
    sortable?.destroy()
    overflowObserver?.disconnect()
    const wrap = scrollbarRef.value?.wrapRef
    if (wrap) {
      wrap.removeEventListener('scroll', updateOverflow)
      wrap.removeEventListener('wheel', onTagsWheel)
    }
  })
</script>

<template>
  <div ref="tagsViewRef" :id="prefixCls" :class="prefixCls">
    <button
      v-if="tagsOverflow"
      :class="[`${prefixCls}__tool`, `${prefixCls}__tool--first`]"
      type="button"
      :title="t('common.scrollTagsLeft')"
      :aria-label="t('common.scrollTagsLeft')"
      @click="scrollTags(-200)"
    >
      <Icon icon="mdi:chevron-double-left" />
    </button>

    <div :class="`${prefixCls}__viewport`">
      <!-- wheel 只走 onMounted 挂在 wrap 上的非被动监听：ElScrollbar 单根且无 wheel emit，
           模板再挂 @wheel 会经冒泡与 wrap 监听各触发一次 → scrollBy 双倍（2026-11-03 复核实证） -->
      <ElScrollbar ref="scrollbarRef" :class="`${prefixCls}__scrollbar`">
        <div ref="listRef" :class="`${prefixCls}__list`">
          <ContextMenu
            v-for="item in visitedViews"
            :key="item.path"
            :schema="createContextMenu(item)"
            :class="[
              `${prefixCls}__item`,
              { [`${prefixCls}__item--affix`]: item.affix, 'is-active': isActive(item) }
            ]"
            @mousedown="onTagMouseDown"
            @auxclick="onTagAuxClick(item, $event)"
          >
            <div :class="`${prefixCls}__item-body`">
              <RouterLink :to="item.fullPath" :class="`${prefixCls}__link`">
                <Icon v-if="appConfig.ui.tagsViewIcon && item.icon" :icon="item.icon" :size="13" />
                <span>{{ t(item.title || '') }}</span>
              </RouterLink>
              <button
                v-if="!item.affix"
                :class="`${prefixCls}__close`"
                type="button"
                :aria-label="`${t('common.closeTab')}: ${t(item.title || '')}`"
                @click.stop="closeTag(item)"
              >
                <Icon icon="mdi:close" :size="13" />
              </button>
            </div>
          </ContextMenu>
        </div>
      </ElScrollbar>
    </div>

    <button
      v-if="tagsOverflow"
      :class="`${prefixCls}__tool`"
      type="button"
      :title="t('common.scrollTagsRight')"
      :aria-label="t('common.scrollTagsRight')"
      @click="scrollTags(200)"
    >
      <Icon icon="mdi:chevron-double-right" />
    </button>
    <button
      :class="`${prefixCls}__tool`"
      type="button"
      :title="t('common.reload')"
      :aria-label="t('common.reload')"
      :disabled="!activeTag"
      @click="refreshTag(activeTag)"
    >
      <Icon icon="mdi:reload" />
    </button>
    <ContextMenu trigger="click" :schema="activeTag ? createContextMenu(activeTag) : []">
      <button
        :class="`${prefixCls}__tool`"
        type="button"
        :title="t('common.moreTabActions')"
        :aria-label="t('common.moreTabActions')"
        :disabled="!activeTag"
      >
        <Icon icon="mdi:dots-horizontal" />
      </button>
    </ContextMenu>
  </div>
</template>

<style lang="less" scoped>
  @prefix-cls: v-tags-view;

  .@{prefix-cls} {
    position: relative;
    display: flex;
    width: 100%;
    height: var(--tags-view-height);
    background: var(--top-header-bg-color);

    :deep(.el-scrollbar__view) {
      height: 100%;
    }

    &__viewport {
      flex: 1;
      min-width: 0;
      overflow: hidden;
    }

    &__scrollbar,
    &__list {
      height: 100%;
    }

    &__list {
      display: flex;
      gap: 4px;
      padding: 3px 4px;
      box-sizing: border-box;
    }

    &__tool {
      display: grid;
      flex: none;
      width: var(--tags-view-height);
      height: var(--tags-view-height);
      padding: 0;
      color: var(--el-text-color-placeholder);
      cursor: pointer;
      background: transparent;
      border: 0;
      border-left: 1px solid var(--layout-border-color);
      transition:
        color 160ms ease,
        background-color 160ms ease;
      place-items: center;

      &:hover:not(:disabled),
      &:focus-visible {
        color: var(--el-color-primary);
        background: var(--top-header-hover-color);
        outline: none;
      }

      &:disabled {
        cursor: default;
        opacity: 0.45;
      }

      &--first {
        border-right: 1px solid var(--layout-border-color);
        border-left: 0;
      }
    }

    &__item {
      flex: none;
      height: 100%;
      overflow: hidden;
      color: var(--el-text-color-regular);
      cursor: pointer;
      background: var(--top-header-bg-color);
      border: 1px solid var(--layout-border-color);
      border-radius: 8px;
      transition:
        color 160ms ease,
        background-color 160ms ease,
        border-color 160ms ease;

      &:hover,
      &:focus-within {
        color: var(--el-color-primary);
      }

      &.is-active {
        font-weight: 600;
        color: var(--el-color-primary);
        background: var(--el-color-primary-light-9);
        border-color: var(--el-color-primary-light-7);
      }
    }

    &__item-body,
    &__link {
      display: flex;
      align-items: center;
      height: 100%;
    }

    &__link {
      gap: 5px;
      padding: 0 12px;
      font-size: 12px;
      color: inherit;
      text-decoration: none;
      white-space: nowrap;

      &:focus-visible {
        outline: 2px solid var(--el-color-primary-light-7);
        outline-offset: -2px;
      }
    }

    &__item:not(&__item--affix) &__link {
      padding-right: 4px;
    }

    &__close {
      display: grid;
      width: 24px;
      height: 100%;
      padding: 0;
      color: inherit;
      pointer-events: none;
      cursor: pointer;
      background: transparent;
      border: 0;
      opacity: 0;
      transition:
        color 160ms ease,
        opacity 160ms ease;
      place-items: center;

      &:hover,
      &:focus-visible {
        color: var(--el-color-danger);
        outline: none;
      }
    }

    &__item:hover &__close,
    &__item.is-active &__close,
    &__close:focus-visible {
      pointer-events: auto;
      opacity: 1;
    }
  }
</style>
