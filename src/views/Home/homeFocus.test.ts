import { expect, it, vi } from 'vitest'
import { findNode, renderPage, setupPage, settle } from '@/test/sfcHarness'
import source from './index.vue?raw'
import { PRIORITY_LABELS } from '../ticket/priority'

/** homeViewFocus 以 spies 注入——接线断言不测模块内部（纯逻辑见 utils 自身单测）。 */
function setup() {
  const detach = vi.fn()
  const focus = {
    claimHomeEntryFocus: vi.fn(),
    currentFocusOwner: vi.fn(() => null),
    installHomeFocusBridge: vi.fn(() => ({ detach })),
    rememberHomeTrigger: vi.fn(),
    restoreHomeTrigger: vi.fn(),
  }
  const user = { profile: { id: '11' }, permissions: ['route:/tasks', 'button:task:read'] }
  const router = { push: vi.fn() }
  const result = setupPage(source, {
    'element-plus': { ElAlert: {}, ElButton: {}, ElCard: {}, ElEmpty: {}, ElTable: {}, ElTableColumn: {}, ElTag: {} },
    'vue-router': { useRouter: () => router, RouterLink: 'a' },
    '@/common/auth': { usePermission: () => ({ hasRoute: (path: string) => user.permissions.includes(`route:${path}`), hasPerm: (permission: string) => user.permissions.includes(`button:${permission}`) }) },
    '@/common/auth/tokenStorage': { getSessionGeneration: () => 1 },
    '@/store/modules/user': { useUserStore: () => user },
    '@/api/org/selfService': { getMyOrgsApi: async () => [] },
    '@/api/task': { listRunsApi: async () => ({ list: [], total: 0 }) },
    '@/api/ticket': { getBadgesApi: async () => ({ unread: 0 }), listTicketsApi: async () => ({ list: [], total: 0 }) },
    '../ticket/priority': { PRIORITY_LABELS },
    '@/utils/homeViewFocus': focus,
  })
  return { ...result, focus, detach, user, router }
}

it('挂载安定后请求认焦页首标题，激活安定后请求还焦触发控件', async () => {
  const { page, lifecycle, focus } = setup()
  lifecycle.mount()
  await settle()
  expect(focus.installHomeFocusBridge).toHaveBeenCalledTimes(1)
  expect(focus.claimHomeEntryFocus).toHaveBeenCalledTimes(1)
  lifecycle.activate()
  await settle()
  expect(focus.restoreHomeTrigger).toHaveBeenCalledTimes(1)
  // 再次激活（如任务页返回）只重试还焦，不重复装桥
  lifecycle.activate()
  await settle()
  expect(focus.installHomeFocusBridge).toHaveBeenCalledTimes(1)
  expect(focus.restoreHomeTrigger).toHaveBeenCalledTimes(2)
  expect(page).toBeDefined()
})

it('卸载时解挂 popstate 桥', () => {
  const { lifecycle, focus, detach } = setup()
  focus.installHomeFocusBridge.mockClear()
  lifecycle.mount()
  lifecycle.unmount()
  expect(focus.installHomeFocusBridge).toHaveBeenCalledTimes(1)
  expect(detach).toHaveBeenCalledTimes(1)
})

it('页首标题是 tabindex=-1 的认焦目标，任务入口点击记录触发控件', () => {
  const { page, focus } = setup()
  const heading = findNode(renderPage(source, page), node => node.type === 'h1')
  expect(heading, '页首标题须存在').toBeDefined()
  expect(heading.props.tabindex).toBe('-1')
  // RouterLink 经 setup 绑定渲染（harness mock 为 'a'），按解析后的原生锚匹配
  const link = findNode(renderPage(source, page), node => node.type === 'a' && node.props?.to?.path === '/tasks')
  expect(link, '我提交的任务入口须存在').toBeDefined()
  expect(typeof link.props.onClick).toBe('function')
  const anchor = { tagName: 'A' }
  link.props.onClick({ currentTarget: anchor })
  expect(focus.rememberHomeTrigger).toHaveBeenCalledWith(anchor)
})
