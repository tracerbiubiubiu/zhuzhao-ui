/**
 * 使用内存 history 检查真实导航守卫和静态、动态路由匹配。
 * 路由组件用占位对象，页面渲染由浏览器用例覆盖。
 */
import { afterEach, beforeAll, beforeEach, describe, it, expect, vi } from 'vitest'
import { createRouter, createMemoryHistory, type RouteRecordRaw } from 'vue-router'
import { setActivePinia } from 'pinia'
import { setTokens } from '@/common/auth/tokenStorage'
import { ensureDynamicRoutes, setupPermission } from '@/permission'
import appRouter, { constantRouterMap } from '@/router'
import constantRoutes from '@/router/routes'
import { store } from '@/store'
import { usePermissionStore } from '@/store/modules/permission'
import { buildRoutes, type RouteMenuNode } from '@/store/modules/permissionRoutes'
import { useUserStoreWithOut } from '@/store/modules/user'

vi.mock('vue-router', async (importOriginal) => {
  const actual = await importOriginal<typeof import('vue-router')>()
  return { ...actual, createWebHashHistory: actual.createMemoryHistory }
})
vi.mock('nprogress', () => ({ default: { configure: vi.fn(), start: vi.fn(), done: vi.fn() } }))
vi.mock('@/layout/Layout.vue', () => ({ default: {} }))
vi.mock('@/views/Home/index.vue', () => ({ default: {} }))
vi.mock('@/views/Login/Login.vue', () => ({ default: {} }))
vi.mock('@/views/system/user/index.vue', () => ({ default: {} }))
vi.mock('@/views/Error/404.vue', () => ({ default: {} }))

const stub = { render: () => null }

const stubify = (route: any): RouteRecordRaw => ({
  ...route,
  component: stub,
  children: Array.isArray(route.children) ? route.children.map(stubify) : undefined,
})

const buildRouter = (menus: RouteMenuNode[]) => {
  const router = createRouter({
    history: createMemoryHistory(),
    strict: true,
    routes: constantRouterMap.map(stubify),
  })
  buildRoutes(menus).forEach((route) => router.addRoute(stubify(route)))
  // catch-all 尾注册（与 ensureDynamicRoutes 一致）
  router.addRoute({ path: '/:pathMatch(.*)*', name: 'NotFound', component: stub } as never)
  return router
}

const homeMenu: RouteMenuNode = {
  code: 'home', name: '首页', menu_type: 1, path: '/home', component: 'home', icon: 'home', sort_order: 0, visible: true,
}
const systemMenu: RouteMenuNode = {
  code: 'system', name: '系统管理', menu_type: 1, path: '/system', component: '', icon: 'settings', sort_order: 1, visible: true,
  children: [
    { code: 'system_user', name: '用户管理', menu_type: 2, path: '/system/user', component: 'system/user/index', icon: 'user', sort_order: 1, visible: true },
  ],
}

describe('实际导航守卫（内存 history）', () => {
  beforeAll(() => {
    setActivePinia(store)
    setupPermission()
  })

  beforeEach(async () => {
    useUserStoreWithOut().resetState()
    await appRouter.push('/login')
  })

  afterEach(() => vi.restoreAllMocks())

  function startSession(menus: RouteMenuNode[], permissions: string[] = []) {
    const user = useUserStoreWithOut()
    setTokens({ access_token: 'test-access', refresh_token: 'test-refresh' })
    vi.spyOn(user, 'loadSession').mockImplementation(async () => {
      user.rawMenus = menus
      user.permissions = permissions
      user.sessionLoaded = true
    })
    return user
  }

  it.each([
    { name: '空菜单', menus: [] },
    { name: '无首页绑定的自定义菜单', menus: [systemMenu] },
  ])('$name 从根地址和首页深链进入工作台', async ({ menus }) => {
    startSession(menus)
    await appRouter.push('/')
    expect(appRouter.currentRoute.value.name).toBe('home_page')
    expect(appRouter.currentRoute.value.path).toBe('/home')
    expect(appRouter.currentRoute.value.matched.map(({ path }) => path)).toEqual(['/', '/home'])
    await appRouter.push('/home')
    expect(appRouter.currentRoute.value.name).toBe('home_page')
  })

  it('保留已下发的首页菜单且只注册一条首页路由，清会话后工作台仍可匹配', async () => {
    const user = startSession([homeMenu, systemMenu], ['route:/system/user'])
    await user.loadSession()
    await ensureDynamicRoutes()
    expect(usePermissionStore().routers.filter(({ path, meta }) => path === '/home' && !meta?.hidden)).toHaveLength(1)
    expect(appRouter.getRoutes().filter(({ path }) => path === '/home').map(({ name }) => name)).toEqual(['home_page'])
    await appRouter.push('/')
    expect(appRouter.currentRoute.value.name).toBe('home_page')
    user.resetState()
    expect(appRouter.resolve('/home').name).toBe('home_page')
    expect(appRouter.resolve('/system/user').name).toBe('NotFound')
  })

  it('首跳装配动态菜单后保留查询参数和页内锚点', async () => {
    startSession([systemMenu], ['route:/system/user'])
    await appRouter.push('/system/user?name=%E7%94%B2&role=viewer&role=auditor#results')
    const result = appRouter.currentRoute.value
    expect(result.name).toBe('system_user')
    expect(result.query).toEqual({ name: '甲', role: ['viewer', 'auditor'] })
    expect(result.hash).toBe('#results')
  })

  it('未登录访问首页仍先进入登录页', async () => {
    await appRouter.push('/home')
    expect(appRouter.currentRoute.value.name).toBe('Login')
    expect(appRouter.currentRoute.value.query.redirect).toBe('/home')
  })
})

describe('路由装配（内存 history）', () => {
  it('admin：/system/user 命中下发页面', async () => {
    const router = buildRouter([homeMenu, systemMenu])
    await router.push('/system/user')
    expect(router.currentRoute.value.name).toBe('system_user')
  })

  it('viewer：未下发 /system/user → 落 404（FE3，静态占位已下线）', () => {
    const router = buildRouter([homeMenu]) // viewer 菜单只有 home
    expect(router.resolve('/system/user').name).toBe('NotFound')
  })

  it('viewer：/home 公共工作台仍可达（豁免）', async () => {
    const router = buildRouter([homeMenu])
    await router.push('/home')
    expect(router.currentRoute.value.name).toBe('home_page')
  })

  it('未知路径落 catch-all 404', () => {
    const router = buildRouter([homeMenu])
    expect(router.resolve('/no/such/page').name).toBe('NotFound')
  })

  it('常量路由 /session-error 可达（守卫 transient 分支跳入，防死路由回归）', () => {
    const router = buildRouter([homeMenu])
    expect(router.resolve('/session-error').name).toBe('SessionError')
  })

  it('常量路由 /403 可达（守卫 no-code 分支跳入，防死路由回归）', () => {
    const router = buildRouter([homeMenu])
    expect(router.resolve('/403').name).toBe('Forbidden')
  })

  it('工单静态路由可达（§3.2④——发起/详情参数路由）', () => {
    const router = buildRouter([homeMenu])
    expect(router.resolve('/tickets/new').name).toBe('TicketCreate')
    expect(router.resolve('/tickets/123').name).toBe('TicketDetail')
  })

  it('动态菜单页 /tickets/types 压过静态参数路由 /tickets/:id（复核报告-收尾批 遗留①）', () => {
    // 场景：常量路由已注册 /tickets/:id（TicketDetail），后端菜单动态注册 /tickets/types
    // （ticket_type_manage 页面挂在 ticket_manage 目录下）——静态段优先，菜单页不被
    // 参数路由吞掉渲染成详情壳（S12 批曾因「按名重导航」竞态实证过此面）。
    const ticketMenu: RouteMenuNode = {
      code: 'ticket_manage', name: '工单管理', menu_type: 1, path: '/tickets', component: '', icon: 'ticket', sort_order: 2, visible: true,
      children: [
        { code: 'ticket_list', name: '工单列表', menu_type: 2, path: '/tickets', component: 'ticket/list/index', icon: 'ticket-list', sort_order: 1, visible: true },
        { code: 'ticket_type_manage', name: '类型配置', menu_type: 2, path: '/tickets/types', component: 'ticket/type/index', icon: 'setting', sort_order: 3, visible: true },
      ],
    }
    const router = buildRouter([homeMenu, ticketMenu])
    expect(router.resolve('/tickets/types').name).toBe('ticket_type_manage')
    expect(router.resolve('/tickets/new').name).toBe('TicketCreate')
    expect(router.resolve('/tickets/123').name).toBe('TicketDetail')
    expect(router.resolve('/tickets').name).toBe('ticket_list')
  })

  it('静态补充路由 /my-org 可达（§3.2④——「我的组织」自服务面）', () => {
    const router = buildRouter([homeMenu])
    expect(router.resolve('/my-org').name).toBe('MyOrg')
  })

  it('静态补充路由 /profile 可达（§3.2④——挂根容器 Layout 下，任何登录用户可达）', () => {
    const router = buildRouter([homeMenu])
    expect(router.resolve('/profile').name).toBe('Profile')
    // 挂在根容器下（带 Layout），非全屏顶层
    expect(router.resolve('/profile').matched[0].components?.default).toBeDefined()
  })

  it('resetRouter 白名单防漂移：constantRoutes 实名 ⊆ NO_RESET_WHITE_LIST（检视 B-1 回归）', async () => {
    // 登出/401 终态后 resetRouter 按名清除白名单外全部路由，而常量路由只在
    // createRouter 时注册一次——漏登记 = 该页在会话拆除后成死路由（/403 曾中招：
    // Forbidden 未进白名单，重新登录后 no-code 分支 next('/403') 落 catch-all 404）。
    // resetRouter 对模块单例的行为拆除已由 request/index.test.ts「会话拆除」用例盖，
    // 此处钉数据面——B-1 根因即清单漂移。
    const { NO_RESET_WHITE_LIST } = await import('@/constants')
    for (const route of constantRoutes) {
      expect(
        NO_RESET_WHITE_LIST,
        `常量路由 "${String(route.name)}" 未进 resetRouter 白名单（登出后将被删成死路由）`,
      ).toContain(route.name as string)
    }
  })
})

// 独立编辑工作区（FE-PRE-10——复杂配置独立编辑页）：常量参数路由 /tickets/types/:code/edit，
// 不得挤压动态菜单页 /tickets/types 与参数路由 /tickets/:id 的既有解析。
describe('类型配置工作区路由', () => {
  it('resolve(/tickets/types/:code/edit) 命中 TicketTypeEdit，不遮蔽既有常量路由', () => {
    const router = buildRouter([homeMenu, systemMenu])
    expect(router.resolve('/tickets/types/sample/edit').name).toBe('TicketTypeEdit')
    expect(router.resolve('/tickets/123').name).toBe('TicketDetail')
    expect(router.resolve('/tickets/new').name).toBe('TicketCreate')
    expect(router.resolve('/tickets/types/other').name).toBe('NotFound')
    // 动态菜单页 /tickets/types 压过常量参数路由的既有断言见「动态菜单页 /tickets/types 压过静态参数路由」用例
  })
})
