import { expect, it, vi } from 'vitest'
import { deferred, httpError, settle } from '@/test/sfcHarness'
import { clearTokens } from '@/common/auth/tokenStorage'
import type { DispatchDeptStats } from '@/api/risk/dispatch'
import { useDeptStatsReads } from './deptStatsReads'

const stats = (): DispatchDeptStats => ({
  current: [{ dept_id: '10', dept_name: '合成安全部', open_tickets: 2, open_risks: 3 }],
  history: [{
    owner_user_id: '71', owner_name: '冻结甲', dept_id: '20', dept_name: '合成运维部',
    dispatches: 1, tickets: 1, risks: 2,
  }],
})
const emptyStats: DispatchDeptStats = { current: [], history: [] }

function harness() {
  let fetcher: ((signal?: AbortSignal) => Promise<DispatchDeptStats>) | undefined
  const reads = useDeptStatsReads(() => fetcher)
  return {
    reads,
    grant(impl?: (signal?: AbortSignal) => Promise<DispatchDeptStats>) {
      fetcher = impl ?? vi.fn()
      return fetcher
    },
    revoke() { fetcher = undefined },
  }
}

it('无数据源时不发起请求；撤权后在途成功与失败都不改写状态', async () => {
  const h = harness()
  h.reads.fetch()
  await settle()
  expect(h.reads.state.value).toEqual({ kind: 'idle' })

  const pending = deferred<DispatchDeptStats>()
  h.grant(vi.fn(() => pending.promise))
  void h.reads.fetch()
  h.revoke()
  pending.resolve(stats())
  await settle()
  // 撤权只作废回包资格（不改写为 ready/error）；状态由组件层撤权 watch clear 回 idle
  expect(h.reads.state.value).toEqual({ kind: 'loading' })

  const failing = deferred<DispatchDeptStats>()
  h.grant(vi.fn(() => failing.promise))
  void h.reads.fetch()
  h.revoke()
  failing.reject(httpError(503, '合成统计故障'))
  await settle()
  expect(h.reads.state.value).toEqual({ kind: 'loading' })
})

it('成功与全空分别呈现；空态不冒充零值表', async () => {
  const impl = vi.fn<(signal?: AbortSignal) => Promise<DispatchDeptStats>>()
    .mockResolvedValueOnce(stats())
    .mockResolvedValueOnce(emptyStats)
  const h = harness()
  h.grant(impl)
  await h.reads.fetch()
  expect(h.reads.state.value).toEqual({ kind: 'ready', stats: stats() })
  await h.reads.fetch()
  expect(h.reads.state.value).toEqual({ kind: 'empty' })
})

it.each([[403, '无权查看'], [401, '登录状态已失效'], [503, '合成统计故障']])('异常 %s 按分档呈现且可重试', async (status, text) => {
  const h = harness()
  h.grant(vi.fn().mockRejectedValue(httpError(status, text)))
  await h.reads.fetch()
  expect(h.reads.state.value).toMatchObject({
    kind: status === 503 ? 'error' : 'denied',
    message: expect.stringContaining(text),
  })
  // 可重试：同一数据源下一轮成功即恢复
  h.grant(vi.fn().mockResolvedValueOnce(stats()).mockName('retry'))
  await h.reads.fetch()
  expect(h.reads.state.value).toEqual({ kind: 'ready', stats: stats() })
})

// m55 补齐：规范顺序的竞态——每例独立 deferred；先启动两次请求并断言 loading 与
// 旧 signal 已取消；先 resolve fresh 并 await 其真实状态更新；再独立落 stale 并
// await，断言新数据、开关与反馈不受旧回包影响。
const newerStats = (): DispatchDeptStats => ({
  current: [{ dept_id: '30', dept_name: '合成新部门', open_tickets: 5, open_risks: 6 }],
  history: [{ owner_user_id: '72', owner_name: '乙', dept_id: '30', dept_name: '合成新部门', dispatches: 1, tickets: 1, risks: 1 }],
})

async function raceHarness(staleOutcome: { resolve?: DispatchDeptStats, reject?: unknown }) {
  const stale = deferred<DispatchDeptStats>()
  const fresh = deferred<DispatchDeptStats>()
  const impl = vi.fn<(signal?: AbortSignal) => Promise<DispatchDeptStats>>()
    .mockReturnValueOnce(stale.promise)
    .mockReturnValueOnce(fresh.promise)
  const h = harness()
  h.grant(impl)
  const p1 = h.reads.fetch()
  const p2 = h.reads.fetch()
  // 两次请求都已启动：loading 呈现，旧请求 signal 已取消
  expect(impl.mock.calls.length).toBe(2)
  expect(h.reads.state.value).toEqual({ kind: 'loading' })
  expect(impl.mock.calls[0]![0]!.aborted).toBe(true)
  expect(impl.mock.calls[1]![0]!.aborted).toBe(false)
  // 先成 fresh 并 await 其真实状态更新
  fresh.resolve(newerStats())
  await p2
  expect(h.reads.state.value).toEqual({ kind: 'ready', stats: newerStats() })
  // 再独立落 stale 并 await：新数据保持
  if (staleOutcome.reject !== undefined) stale.reject(staleOutcome.reject)
  else stale.resolve(staleOutcome.resolve!)
  await p1
  expect(h.reads.state.value).toEqual({ kind: 'ready', stats: newerStats() })
  return { h, fresh, stale }
}

it('竞态：先 resolve fresh 后旧成功晚到——新行保持、状态不被改写', async () => {
  const { h } = await raceHarness({ resolve: stats() })
  // 旧成功落定后仍可正常刷新（开关与反馈不受影响）
  h.grant(vi.fn<(signal?: AbortSignal) => Promise<DispatchDeptStats>>().mockResolvedValueOnce({ current: [], history: [] }))
  await h.reads.fetch()
  expect(h.reads.state.value).toEqual({ kind: 'empty' })
})

it.each([
  ['终态 401（无 __sessionTransient）', Object.assign(httpError(401), { __sessionTransient: undefined })],
  ['瞬态 401（__sessionTransient）', Object.assign(httpError(401), { __sessionTransient: true })],
  ['403', httpError(403)],
  ['503', httpError(503)],
])('竞态：旧失败（%s）晚到——新数据与状态保持', async (_label, failure) => {
  await raceHarness({ reject: failure })
})

it('clear 取消在途并回 idle：关闭后旧成功/旧失败都不复活数据', async () => {
  const pending = deferred<DispatchDeptStats>()
  const impl = vi.fn<(signal?: AbortSignal) => Promise<DispatchDeptStats>>().mockReturnValueOnce(pending.promise)
  const h = harness()
  h.grant(impl)
  const p = h.reads.fetch()
  h.reads.clear()
  expect(impl.mock.calls[0][0]!.aborted).toBe(true)
  expect(h.reads.state.value).toEqual({ kind: 'idle' })
  pending.resolve(stats())
  await p
  expect(h.reads.state.value).toEqual({ kind: 'idle' })

  const failing = deferred<DispatchDeptStats>()
  h.grant(vi.fn<(signal?: AbortSignal) => Promise<DispatchDeptStats>>().mockReturnValueOnce(failing.promise))
  const q = h.reads.fetch()
  h.reads.clear()
  failing.reject(httpError(500))
  await q
  expect(h.reads.state.value).toEqual({ kind: 'idle' })
})

it('会话代际切换使在途回包失效；新一代拉取正常推进', async () => {
  const pending = deferred<DispatchDeptStats>()
  const impl = vi.fn<(signal?: AbortSignal) => Promise<DispatchDeptStats>>().mockReturnValueOnce(pending.promise)
  const h = harness()
  h.grant(impl)
  const p = h.reads.fetch()
  clearTokens()
  pending.resolve(stats())
  await p
  // 旧会话回包被丢弃：不改写为 ready，也不残留旧错误
  expect(h.reads.state.value).toEqual({ kind: 'loading' })
  h.grant(vi.fn<(signal?: AbortSignal) => Promise<DispatchDeptStats>>().mockResolvedValueOnce(stats()))
  await h.reads.fetch()
  expect(h.reads.state.value).toEqual({ kind: 'ready', stats: stats() })
})

it('m55 续期瞬态 401（__sessionTransient）保持可重试 error 态，不判 denied 关闭', async () => {
  const h = harness()
  const transient401 = Object.assign(httpError(401), { __sessionTransient: true })
  h.grant(vi.fn<(signal?: AbortSignal) => Promise<DispatchDeptStats>>().mockRejectedValue(transient401))
  await h.reads.fetch()
  expect(h.reads.state.value).toEqual({ kind: 'error', message: '服务暂时不可用，请稍后重试' })
  // 会话保留：同一挂载下重试即可恢复
  h.grant(vi.fn<(signal?: AbortSignal) => Promise<DispatchDeptStats>>().mockResolvedValueOnce(stats()))
  await h.reads.fetch()
  expect(h.reads.state.value).toEqual({ kind: 'ready', stats: stats() })
})
