/**
 * 路由守卫（01 §3.1 六步实现规格）
 *
 * 1. 白名单页（/login、/change-password）→ 直接放行
 * 2. 无 AT → 重定向 /login（redirect 须校验站内相对路径——防开放重定向）
 * 3. session 未加载 → 并行拉 GET /user/profile + GET /user/menus + GET /user/permissions
 *    → 存 Pinia → 按菜单树 addRoute
 * 4. must_change_password=true → 强制重定向改密页（后端已双保险 403+20007）
 * 5. 注册 404 catch-all（必须在全部 addRoute 之后，仅一次）
 * 6. next()；目标路由不存在 → 落 404 页
 */

import type { RouteRecordRaw } from 'vue-router'
import NProgress from 'nprogress'
import router from './router'
import { isLoggedIn, getSessionGeneration, SessionChangedError } from '@/common/auth/tokenStorage'
import { NO_REDIRECT_WHITE_LIST } from './constants'
import { checkRoutePermission } from './router/routePermission'
import { HOME_PATH } from './router/routes'
import { classifySessionLoadError } from './router/sessionError'
import { usePermissionStoreWithOut } from '@/store/modules/permission'
import { useUserStoreWithOut } from '@/store/modules/user'
import { createTagView, useTagsViewStore } from '@/store/modules/tagsView'
import 'nprogress/nprogress.css'

NProgress.configure({ showSpinner: false })

/** 白名单：登录页+改密页（强制改密期间唯一可达页）+会话错误页（§3.3 瞬时失败可重试） */
const WHITE_LIST = [...NO_REDIRECT_WHITE_LIST, '/change-password', '/session-error']

// ─── 动态路由注册（§3.2）───
let catchAllRegistered = false
/** 登出时重置（B3：防再登录后 catch-all 幽灵跳过注册） */
export const resetCatchAll = () => { catchAllRegistered = false }

/** route: 码族降级告警只发一次（防每次导航刷屏） */
let degradedWarned = false

export const ensureDynamicRoutes = async () => {
  const permissionStore = usePermissionStoreWithOut()
  if (permissionStore.isAddRouters) return false

  // 从 userStore.rawMenus 读（loadSession 三件并行已拉——避免重复请求）
  const userStore = useUserStoreWithOut()
  const menus = userStore.rawMenus as unknown as MenuNode[]

  permissionStore.generateRoutes(menus).forEach((route) => {
    // 首页菜单仍供侧栏显示（permissionStore.routers 不受影响），实际页面由 home_page
    // 常量路由承载——菜单下发的 /home 去重不再 addRoute，避免同名双注册。
    if (route.path !== HOME_PATH) router.addRoute(route as unknown as RouteRecordRaw)
  })

  // 404 catch-all 尾注册（必须在全部 addRoute 之后，仅一次）
  if (!catchAllRegistered) {
    router.addRoute({
      path: '/:pathMatch(.*)*',
      name: 'NotFound',
      component: () => import('@/views/Error/404.vue'),
      meta: { title: '404' },
    })
    catchAllRegistered = true
  }

  // 页签刷新恢复（2026-11-03 业界对齐批）：持久化页签按当前会话路由表校验重建。
  // 权限过滤在此天然成立——无权路由未注册，resolve 落 catch-all → 丢弃（安全语义）；
  // 必须在 catch-all 注册之后执行（NotFound 判定依赖它）。每会话一次（store 内守卫）。
  useTagsViewStore().restoreViews((fullPath) => {
    const resolved = router.resolve(fullPath)
    if (resolved.matched.length === 0 || resolved.name === 'NotFound') return undefined
    return createTagView(resolved)
  })

  permissionStore.setIsAddRouters(true)
  return true
}

/** 后端菜单节点（07-menu 契约） */
export interface MenuNode {
  id: string
  code: string
  name: string
  menu_type: number // 1=目录 2=页面 3=按钮（不进树）
  path: string
  component: string
  icon: string
  sort_order: number
  visible: boolean
  children?: MenuNode[]
}

// ─── 守卫 ───
export const setupPermission = () => {
  // 返回值风格（vue-router 4）：返回 location/false/undefined。首跳重导航必须结构化
  // 传递 path+query+hash——`{path: to.fullPath}` 会把 query/hash 塞进 path 字符串，
  // 在部分深链（编码 query/数组 query/锚点）上丢失参数。
  router.beforeEach(async (to) => {
    NProgress.start()

    // 1. 白名单直接放行
    if (WHITE_LIST.includes(to.path)) return

    // 2. 无 AT → 跳登录（带 redirect）
    if (!isLoggedIn()) return { path: '/login', query: { redirect: to.fullPath } }

    const userStore = useUserStoreWithOut()

    // 3. session 未加载（首跳/刷新）→ 三件并行
    if (!userStore.sessionLoaded) {
      const generation = getSessionGeneration()
      try {
        await userStore.loadSession()
        if (generation !== getSessionGeneration()) return false
        await ensureDynamicRoutes()
        // 重新导航到目标（addRoute 后路由表已变，需 replace 触发匹配）。
        // ⚠ 必须按 path 重导航：`{...to}` 会保留 to.name——若初始解析在动态路由
        // 注册前落进了静态参数路由（如 /tickets/:id 吞掉 /tickets/types），
        // 按名重导航会再次命中旧匹配，菜单页 reload 后永远渲染成详情壳（S12 实证）。
        return { path: to.path, query: to.query, hash: to.hash, replace: true }
      } catch (err) {
        if (err instanceof SessionChangedError || generation !== getSessionGeneration()) return false
        // §3.3 分段（classifySessionLoadError，与请求层 refreshAccessToken 同一哲学）：
        //  - 403+20007 → 跳改密页，绝不清会话（resetState 连 token 一起清，改密接口会 401）
        //  - 无响应/5xx/429 → 保留会话（axios 的 5xx **带** response，旧实现「有响应=终态」误清）
        //  - 其余 4xx → 终态清会话跳登录
        const kind = classifySessionLoadError(err)
        if (kind === 'change-password') return '/change-password'
        if (kind === 'transient') {
          console.warn('[guard] session load transient error, keeping session', err)
          // F5/首跳没有「上一页」可回（白屏死路）→ 落可重试错误页；
          // 会话保留，恢复后重试即回到原目标（redirect 随 query 透传）
          return { path: '/session-error', query: { redirect: to.fullPath } }
        }
        userStore.resetState()
        return { path: '/login', query: { redirect: to.fullPath } }
      }
    }

    // 4. must_change_password → 强制跳改密页
    if (userStore.mustChangePassword && to.path !== '/change-password') {
      return '/change-password'
    }

    // 5. route:{path} 校验（FE3——真实边界在后端三层，此处为体验层拦截手输 URL）
    //    纯函数 checkRoutePermission：豁免清单/无码落 404/码族未就绪降级（见其注释）
    const routeCheck = checkRoutePermission(to, userStore.permissions)
    if (routeCheck.degraded && !degradedWarned) {
      degradedWarned = true
      console.warn(
        '[permission] 后端未下发任何 route: 权限码（GET /user/permissions 缺 route: 码族）——' +
          'route:{path} 校验降级跳过，仅依赖后端 /user/menus 过滤与后端鉴权。' +
          '待后端该码族就绪后自动恢复校验。',
      )
    }
    if (!routeCheck.allow) {
      // 路由存在但无 route: 码 → 403（§3.2⑤）；路由不存在由 catch-all 兜底 404
      // （routePermission 对 NotFound 豁免，永不入此分支——二者不混）
      return { path: '/403', replace: true }
    }
  })

  router.afterEach(() => {
    NProgress.done()
  })
}
