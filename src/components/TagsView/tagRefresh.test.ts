import * as vue from 'vue'
import { describe, expect, it, vi } from 'vitest'
import { lookupTagRefresh, registerTagRefresh } from './tagRefresh'
import { preparePage, renderPage, settle, setupPage } from '@/test/sfcHarness'
import tagsViewSource from './index.vue?raw'
import alSource from '@/views/al/data/index.vue?raw'
import * as cursorPager from '@/views/al/data/cursorPager'
import type { AlDataDoc, AlTypeDef } from '@/api/al'

/**
 * tagRefresh 注册表单测（登记/查询/归属/释放）与真实链路集成：页面（真实
 * registerTagRefresh 登记）+ TagsView（真实 lookupTagRefresh 查询）经重新加载按钮
 * 触发数据页读取；钩子异常不回退 /redirect。
 */
preparePage(tagsViewSource)
preparePage(alSource)

const hookA = vi.fn()
const hookB = vi.fn()

describe('tagRefresh 注册表', () => {
  it('登记可查询；释放后即未接入；后登记者接管，旧实例迟到释放不误删', () => {
    const scopeA = vue.effectScope()
    scopeA.run(() => {
      vue.onScopeDispose(registerTagRefresh('al_data', hookA))
    })
    expect(lookupTagRefresh('al_data')).toBe(hookA)
    const scopeB = vue.effectScope()
    scopeB.run(() => {
      vue.onScopeDispose(registerTagRefresh('al_data', hookB))
    })
    expect(lookupTagRefresh('al_data')).toBe(hookB)
    scopeA.stop() // 旧实例关闭（迟到释放）
    expect(lookupTagRefresh('al_data')).toBe(hookB)
    scopeB.stop() // 当前实例关闭（普通关闭重开语义）
    expect(lookupTagRefresh('al_data')).toBeUndefined()
    expect(lookupTagRefresh('other_page')).toBeUndefined()
    expect(lookupTagRefresh(undefined)).toBeUndefined()
    // 重开：重新登记恢复
    const scopeC = vue.effectScope()
    scopeC.run(() => {
      vue.onScopeDispose(registerTagRefresh('al_data', hookA))
    })
    expect(lookupTagRefresh('al_data')).toBe(hookA)
    scopeC.stop()
  })
})

function row(id: string): AlDataDoc {
  return {
    id, version: 1, status: 'active', data: { name: `合成${id}` },
    created_by: 'synthetic', updated_by: 'synthetic', created_at: '', updated_at: '',
  }
}

describe('真实链路（真实注册表模块两侧接线）', () => {
  it('重新加载按钮触发页面登记钩子：数据页发出当前读取', async () => {
    const api = {
      listAlTypesApi: vi.fn(),
      listAlDataApi: vi.fn().mockResolvedValue({ list: [row('1')], page_size: 20, next_cursor: null }),
      createAlDataApi: vi.fn(), updateAlDataApi: vi.fn(), deleteAlDataApi: vi.fn(), restoreAlDataApi: vi.fn(),
      exportAlDataApi: vi.fn(), importAlDataApi: vi.fn(),
    }
    const definition: AlTypeDef = { type_name: 'match_2', fields: [{ name: 'name', type: 'string', required: true }], status: 'active', version: 1, created_at: '', updated_at: '' }
    const typesQuery = { data: vue.ref<{ list: AlTypeDef[]; total: number }>({ list: [definition], total: 1 }), error: vue.ref<unknown>(null), isLoading: vue.ref(false) }
    const userStore = vue.reactive({ profile: { id: 'u1' }, permissions: ['route:/al/data'] })
    const alLibs: Record<string, unknown> = {
      'element-plus': { ElMessage: { success: vi.fn(), error: vi.fn() }, ElMessageBox: { confirm: vi.fn() } },
      'vue-router': { useRouter: () => ({}) },
      '@tanstack/vue-query': { useQuery: () => typesQuery },
      '@vea/hooks': { useTableFit() {} },
      '@/api/al': api,
      './cursorPager': cursorPager,
      '@/common/auth/tokenStorage': { getSessionGeneration: () => 7, isLoggedIn: () => true, onSessionGenerationChange: () => () => {} },
      '@/store/modules/user': { useUserStore: () => userStore },
      '@/router/routePermission': { checkRoutePermission: () => ({ allow: true, degraded: false, reason: 'has-code' as const }) },
      '@/components/TagsView/tagRefresh': { registerTagRefresh, lookupTagRefresh },
    }
    const alPage = setupPage<{ selectedType: vue.Ref<string> }>(alSource, alLibs).page
    alPage.selectedType.value = 'match_2'
    await settle()
    api.listAlDataApi.mockClear() // 基准：setup 首读不计入，以下仅统计页签刷新触发

    const router = {
      currentRoute: vue.ref({ path: '/al/data', fullPath: '/al/data', query: {}, hash: '' }),
      push: vi.fn(), replace: vi.fn(),
    }
    const tagsViewStore = vue.reactive({
      visitedViews: [{ path: '/al/data', fullPath: '/al/data', name: 'al_data', query: {}, hash: '', affix: false }],
      addView: vi.fn(), removeView: vi.fn(), removeAllViews: vi.fn(), removeOtherViews: vi.fn(),
      removeLeftViews: vi.fn(), removeRightViews: vi.fn(), removeCachedView: vi.fn(), moveView: vi.fn(),
    })
    const tagsLibs: Record<string, unknown> = {
      'element-plus': { ElScrollbar: {} },
      'vue-router': { useRouter: () => router },
      'vue-i18n': { useI18n: () => ({ t: (k: string) => k }) },
      sortablejs: { create: vi.fn(() => ({ destroy() {} })) },
      '@/config/app': { appConfig: { ui: { tagsViewIcon: false } } },
      '@/components/ContextMenu/index.vue': {},
      '@/components/ContextMenu/types': {},
      '@/router/routes': { HOME_PATH: '/home' },
      '@/store/modules/permission': { usePermissionStore: () => ({ routers: [] }) },
      '@/store/modules/tagsView': { useTagsViewStore: () => tagsViewStore, createTagView: vi.fn(() => undefined) },
      './helper': { filterAffixTags: () => [] },
      './tagRefresh': { registerTagRefresh, lookupTagRefresh },
    }
    const tagsPage = setupPage(tagsViewSource, tagsLibs).page
    const stack: unknown[] = [renderPage(tagsViewSource, tagsPage)]
    let onClick: (() => unknown) | undefined
    while (stack.length && !onClick) {
      const node = stack.pop()
      if (!node || typeof node !== 'object') continue
      const v = node as { type?: unknown; props?: Record<string, unknown>; children?: unknown }
      if (v.type === 'button' && (v.props as Record<string, unknown> | undefined)?.['aria-label'] === 'common.reload') {
        onClick = v.props?.onClick as () => unknown
        break
      }
      const kids = v.children
      if (Array.isArray(kids)) stack.push(...(kids as unknown[]))
      else if (kids && typeof kids === 'object') {
        for (const [name, slot] of Object.entries(kids as Record<string, unknown>)) {
          if (name !== '_' && typeof slot === 'function') {
            try {
              const out = (slot as (scope?: unknown) => unknown)({ row: {} })
              if (Array.isArray(out)) stack.push(...(out as unknown[]))
              else stack.push(out)
            } catch { continue }
          }
        }
      }
    }
    expect(onClick).toBeTruthy()
    await onClick!()
    await settle()
    // 真实模块两侧接线：按钮 → 页面登记钩子 → 数据页读取；不清缓存不重入
    expect(api.listAlDataApi).toHaveBeenCalledTimes(1)
    expect(api.listAlDataApi.mock.lastCall?.[0]).toBe('match_2')
    expect(tagsViewStore.removeCachedView).not.toHaveBeenCalled()
    expect(router.replace).not.toHaveBeenCalled()
  })

  it('页内刷新钩子异常不回退 /redirect 重入', async () => {
    const release = registerTagRefresh('al_data', () => {
      throw new Error('合成钩子异常')
    })
    const router = {
      currentRoute: vue.ref({ path: '/al/data', fullPath: '/al/data', query: {}, hash: '' }),
      push: vi.fn(), replace: vi.fn(),
    }
    const tagsViewStore = vue.reactive({
      visitedViews: [{ path: '/al/data', fullPath: '/al/data', name: 'al_data', query: {}, hash: '', affix: false }],
      addView: vi.fn(), removeView: vi.fn(), removeAllViews: vi.fn(), removeOtherViews: vi.fn(),
      removeLeftViews: vi.fn(), removeRightViews: vi.fn(), removeCachedView: vi.fn(), moveView: vi.fn(),
    })
    const tagsLibs: Record<string, unknown> = {
      'element-plus': { ElScrollbar: {} },
      'vue-router': { useRouter: () => router },
      'vue-i18n': { useI18n: () => ({ t: (k: string) => k }) },
      sortablejs: { create: vi.fn(() => ({ destroy() {} })) },
      '@/config/app': { appConfig: { ui: { tagsViewIcon: false } } },
      '@/components/ContextMenu/index.vue': {},
      '@/components/ContextMenu/types': {},
      '@/router/routes': { HOME_PATH: '/home' },
      '@/store/modules/permission': { usePermissionStore: () => ({ routers: [] }) },
      '@/store/modules/tagsView': { useTagsViewStore: () => tagsViewStore, createTagView: vi.fn(() => undefined) },
      './helper': { filterAffixTags: () => [] },
      './tagRefresh': { registerTagRefresh, lookupTagRefresh },
    }
    const tagsPage = setupPage(tagsViewSource, tagsLibs).page
    const vnode = renderPage(tagsViewSource, tagsPage)
    const button = findReloadButton(vnode)
    await button!.props!.onClick!()
    await settle()
    expect(tagsViewStore.removeCachedView).not.toHaveBeenCalled()
    expect(router.replace).not.toHaveBeenCalled()
    release()
  })
})

function findReloadButton(root: unknown): { props?: Record<string, unknown> & { onClick?: () => Promise<void> } } | undefined {
  const stack: unknown[] = [root]
  while (stack.length) {
    const node = stack.pop()
    if (!node || typeof node !== 'object') continue
    const v = node as { type?: unknown; props?: Record<string, unknown>; children?: unknown }
    if (v.type === 'button' && (v.props as Record<string, unknown> | undefined)?.['aria-label'] === 'common.reload') return v
    const kids = v.children
    if (Array.isArray(kids)) stack.push(...(kids as unknown[]))
    else if (kids && typeof kids === 'object') {
      for (const [name, slot] of Object.entries(kids as Record<string, unknown>)) {
        if (name !== '_' && typeof slot === 'function') {
          try {
            const out = (slot as (scope?: unknown) => unknown)({ row: {} })
            if (Array.isArray(out)) stack.push(...(out as unknown[]))
            else stack.push(out)
          } catch { continue }
        }
      }
    }
  }
  return undefined
}
