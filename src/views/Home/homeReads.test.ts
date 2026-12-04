import * as elementPlus from 'element-plus'
import { reactive } from 'vue'
import { expect, it, vi } from 'vitest'
import { deferred, httpError, preparePage, setupPage } from '@/test/sfcHarness'
import * as homeViewFocus from '@/utils/homeViewFocus'
import source from './index.vue?raw'
import { PRIORITY_LABELS } from '../ticket/priority'

preparePage(source)

function setup() {
  const user = reactive({ profile: { id: '11', employee_no: 'E900018' }, permissions: ['route:/tickets'] })
  let generation = 1
  const listRunsApi = vi.fn(async () => ({ list: [], total: 2 }))
  const getBadgesApi = vi.fn(async () => ({ unread: 3 }))
  const listTicketsApi = vi.fn(async () => ({ list: [], total: 0 }))
  const result = setupPage(source, {
    '../ticket/priority': { PRIORITY_LABELS },
    'element-plus': elementPlus,
    'vue-router': { useRouter: () => ({ push: vi.fn() }), RouterLink: 'a' },
    '@/common/auth': { usePermission: () => ({ hasRoute: (path: string) => user.permissions.includes(`route:${path}`), hasPerm: (permission: string) => user.permissions.includes(`button:${permission}`) }) },
    '@/common/auth/tokenStorage': { getSessionGeneration: () => generation },
    '@/store/modules/user': { useUserStore: () => user },
    '@/api/org/selfService': { getMyOrgsApi: async () => [] },
    '@/api/task': { listRunsApi },
    '@/api/ticket': { listTicketsApi, getBadgesApi },
    '@/utils/homeViewFocus': homeViewFocus,
  })
  return { ...result, user, listTicketsApi, listRunsApi, getBadgesApi, changeSession: () => { generation++ } }
}

const ticket = { id: '31', title: '合成工单' }

it.each([503, 401])('同一身份暂时刷新失败（%i）保留上次工单和计数', async status => {
  const { page, listTicketsApi } = setup()
  listTicketsApi.mockResolvedValue({ list: [ticket] as never[], total: 1 })
  await page.loadHome()
  const observedAt = page.recent.value.at
  listTicketsApi.mockRejectedValue({ ...httpError(status, '合成读取失败'), __sessionTransient: status === 401 })
  await page.loadHome()
  expect(page.recent.value.data).toEqual([ticket])
  expect(page.recent.value.at).toBe(observedAt)
  expect(page.recent.value.error).toContain('合成读取失败')
  expect(page.myTodo.value.data).toBe(1)
})

it('首次成功返回零条时记录成功时间，首次失败保留错误', async () => {
  const { page, listTicketsApi } = setup()
  listTicketsApi.mockRejectedValueOnce(httpError(503, '合成读取失败'))
  await page.loadHome()
  expect(page.recent.value.data).toEqual([])
  expect(page.recent.value.at).toBeTruthy()
  expect(page.recent.value.error).toBe('')
  expect(page.statusCards[0].reading.value.data).toBeNull()
  expect(page.statusCards[0].reading.value.error).toContain('合成读取失败')
})

it('换会话或撤回路由权限后迟到读取不能恢复工单', async () => {
  const { page, user, listTicketsApi, changeSession } = setup()
  const pending = deferred()
  listTicketsApi.mockReturnValue(pending.promise)
  const reading = page.loadHome()
  changeSession()
  user.profile.id = '12'
  user.permissions = []
  pending.resolve({ list: [ticket], total: 1 })
  await reading
  expect(page.recent.value.data).toBeNull()
  expect(page.loading.value).toBe(false)
  listTicketsApi.mockClear()
  await page.loadHome()
  expect(listTicketsApi).not.toHaveBeenCalled()
})

it('只为获权任务入口读取本人任务，未读消息显示真实计数', async () => {
  const { page, user, listRunsApi } = setup()
  await page.loadHome()
  expect(listRunsApi).not.toHaveBeenCalled()
  expect(page.unread.value.data).toBe(3)
  user.permissions = ['route:/tasks', 'button:task:read']
  await page.loadHome()
  expect(listRunsApi).toHaveBeenLastCalledWith({ submitted_by: 'me', page: 1, page_size: 1 }, { _silentError: true })
  expect(page.myTasks.value.data).toBe(2)
})

it('回到工作台时刷新未读计数，缺失分项保留先前观察值', async () => {
  const { page, lifecycle, getBadgesApi } = setup()
  const { settle } = await import('@/test/sfcHarness')
  lifecycle.activate()
  await page.loadHome()
  getBadgesApi.mockResolvedValueOnce({ unread: 0 })
  lifecycle.activate()
  await settle()
  expect(page.unread.value.data).toBe(0)
  const at = page.unread.value.at
  getBadgesApi.mockResolvedValueOnce({} as { unread: number })
  await page.loadHome()
  expect(page.unread.value).toMatchObject({ data: 0, at, error: '未读消息读取失败' })
})
