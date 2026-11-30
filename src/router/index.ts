import { createRouter, createWebHashHistory } from 'vue-router'
import type { RouteRecordRaw } from 'vue-router'
import type { App } from 'vue'
import { Layout } from '@/utils/routerHelper'
import { NO_RESET_WHITE_LIST } from '@/constants'
import constantRoutes, { HOME_PATH } from './routes'

// 工作台常驻路由（hidden——侧栏入口由菜单行驱动，菜单下发 /home 时去重见 ensureDynamicRoutes）
const homeRoute = constantRoutes.find((route) => route.name === 'home_page') as RouteRecordRaw
const redirectRoute = constantRoutes.find((route) => route.name === 'Redirect') as RouteRecordRaw
// 个人中心/我的组织挂根容器 Layout 下（§3.2④ 静态补充路由形态——带侧栏的常驻页，非全屏）
const profileRoute = constantRoutes.find((route) => route.name === 'Profile') as RouteRecordRaw
const myOrgRoute = constantRoutes.find((route) => route.name === 'MyOrg') as RouteRecordRaw
const ticketCreateRoute = constantRoutes.find((route) => route.name === 'TicketCreate') as RouteRecordRaw
const ticketDetailRoute = constantRoutes.find((route) => route.name === 'TicketDetail') as RouteRecordRaw
// 消息中心（G-23 实施 000076——铃铛入口对全员，带 Layout 常驻页）
const messageCenterRoute = constantRoutes.find((route) => route.name === 'message_center_page') as RouteRecordRaw

/**
 * 常量路由组（constantRouterMap，设计 §3.2⑤）
 *
 * - 根容器 `/`：Layout + redirect:HOME_PATH，`meta.hidden:true`——不进侧栏/顶栏，
 *   否则它有多个可见子项，会渲染成「Please set title」脏分组（P1-8）。
 * - /home 为常驻工作台（常量路由，登录后保底可达——无任何业务菜单的普通账号也能进）；
 *   侧栏首页入口仍由后端 home 菜单行驱动（本表 hidden 不渲染）。
 * - /redirect 挂 Layout 下供 TagsView 刷新；登录/改密/会话失败页为独立全屏页（不挂 Layout）。
 *
 * ⚠ 防漂移：除 home_page/Redirect/Profile/MyOrg/TicketCreate/TicketDetail/message_center_page 需单独挂在根容器下（带 Layout 的常驻页），其余 constantRoutes
 *   **一律整表展开**——Login/ChangePassword/SessionError/Forbidden 及任何新增常量路由自动注册。
 *   历史缺陷：旧实现仅 `.find(name==='Login'|'ChangePassword')` 手挑两条，SessionError
 *   被静默丢弃 → vue-router 无匹配 → RouterView 空白（重试按钮永不挂载）。
 */
export const constantRouterMap: RouteRecordRaw[] = [
  {
    path: '/',
    component: Layout,
    redirect: HOME_PATH,
    meta: { hidden: true },
    children: [homeRoute, redirectRoute, profileRoute, myOrgRoute, ticketCreateRoute, ticketDetailRoute, messageCenterRoute],
  },
  // NotFound（catch-all 404）留在顶层整表展开：绝对 pathMatch 子路径会被 vue-router
  // 视为根级路由嵌不进根容器，且全屏 404 与 /403 独立页同款（2026-10-29 注册）
  ...constantRoutes.filter((route) => !['home_page', 'Redirect', 'Profile', 'MyOrg', 'TicketCreate', 'TicketDetail', 'message_center_page'].includes(route.name as string)),
]

const router = createRouter({
  history: createWebHashHistory(),
  strict: true,
  routes: constantRouterMap,
})

export const resetRouter = () => {
  router.getRoutes().forEach((route) => {
    const { name } = route
    if (name && !NO_RESET_WHITE_LIST.includes(name as string)) {
      if (router.hasRoute(name)) router.removeRoute(name)
    }
  })
}

export const setupRouter = (app: App<Element>) => {
  app.use(router)
}

export default router
