import { expect, it, vi } from 'vitest'
import { deferred, httpError, settle } from '@/test/sfcHarness'
import { clearTokens } from '@/common/auth/tokenStorage'
import type { RiskAssociationListDto } from '@/api/risk/contracts'
import { useRiskAssociationReads } from './riskAssociations'

const peerPage = (n = 1): RiskAssociationListDto => ({
  items: [{ id: '9223372036854775807', human_key: 'RISK-20261201-0009', title: '合成对端漏洞' }],
  total: 20 * (n - 1) + 1, page: n, page_size: 20,
})
const emptyPage: RiskAssociationListDto = { items: [], total: 0, page: 1, page_size: 20 }

function harness() {
  let fetcher: ((signal?: AbortSignal) => Promise<RiskAssociationListDto>) | undefined
  const reads = useRiskAssociationReads(() => fetcher)
  return {
    reads,
    grant(impl?: (signal?: AbortSignal) => Promise<RiskAssociationListDto>) {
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

  const pending = deferred<RiskAssociationListDto>()
  h.grant(vi.fn(() => pending.promise))
  void h.reads.fetch()
  h.revoke()
  pending.resolve(peerPage())
  await settle()
  expect(h.reads.state.value).toEqual({ kind: 'loading' })

  const failing = deferred<RiskAssociationListDto>()
  h.grant(vi.fn(() => failing.promise))
  void h.reads.fetch()
  h.revoke()
  failing.reject(httpError(503, '合成关联故障'))
  await settle()
  expect(h.reads.state.value).toEqual({ kind: 'loading' })
})

it('成功与全空分别呈现：空态不冒充零值列表', async () => {
  const impl = vi.fn<(signal?: AbortSignal) => Promise<RiskAssociationListDto>>()
    .mockResolvedValueOnce(peerPage())
    .mockResolvedValueOnce(emptyPage)
  const h = harness()
  h.grant(impl)
  await h.reads.fetch()
  expect(h.reads.state.value).toEqual({ kind: 'ready', data: peerPage() })
  await h.reads.fetch()
  expect(h.reads.state.value).toEqual({ kind: 'empty' })
})

it.each([
  [403, 'denied', '无权查看', undefined],
  [404, 'error', '未找到该记录', true],
  [503, 'error', '合成关联故障', undefined],
])('异常 %s 按分档呈现且可重试', async (status, kind, text, notFound) => {
  const h = harness()
  h.grant(vi.fn().mockRejectedValue(httpError(status, text)))
  await h.reads.fetch()
  expect(h.reads.state.value).toEqual({ kind, notFound, message: expect.stringContaining(text) })
  h.grant(vi.fn().mockResolvedValueOnce(peerPage()))
  await h.reads.fetch()
  expect(h.reads.state.value).toEqual({ kind: 'ready', data: peerPage() })
})

it('超出末页（items 空、total>0）保持 ready 并保留服务端总数与分页', async () => {
  const beyondPage: RiskAssociationListDto = { items: [], total: 21, page: 2, page_size: 20 }
  const h = harness()
  h.grant(vi.fn().mockResolvedValueOnce(beyondPage))
  await h.reads.fetch()
  expect(h.reads.state.value).toEqual({ kind: 'ready', data: beyondPage })
})

it('终态 401 归为 denied；续期瞬态 401 保持可重试 error', async () => {
  const h = harness()
  h.grant(vi.fn().mockRejectedValue(httpError(401)))
  await h.reads.fetch()
  expect(h.reads.state.value).toEqual({ kind: 'denied', message: '登录状态已失效，请重新登录' })

  h.grant(vi.fn().mockRejectedValue(Object.assign(httpError(401), { __sessionTransient: true })))
  await h.reads.fetch()
  expect(h.reads.state.value).toEqual({ kind: 'error', message: '服务暂时不可用，请稍后重试' })
})

it('读拒绝（denied）后旧对端与总数不可复活：状态机不再持有 ready 数据', async () => {
  const h = harness()
  h.grant(vi.fn().mockResolvedValueOnce(peerPage()))
  await h.reads.fetch()
  expect(h.reads.state.value.kind).toBe('ready')
  h.grant(vi.fn().mockRejectedValue(httpError(403)))
  await h.reads.fetch()
  const state = h.reads.state.value
  expect(state.kind).toBe('denied')
  expect(state).not.toHaveProperty('data')
})

// 竞态纪律（deptStatsReads 同型）：旧回包无论成败一律失去改写资格。
async function raceHarness(staleOutcome: { resolve?: RiskAssociationListDto, reject?: unknown }) {
  const stale = deferred<RiskAssociationListDto>()
  const fresh = deferred<RiskAssociationListDto>()
  const impl = vi.fn<(signal?: AbortSignal) => Promise<RiskAssociationListDto>>()
    .mockReturnValueOnce(stale.promise)
    .mockReturnValueOnce(fresh.promise)
  const h = harness()
  h.grant(impl)
  const p1 = h.reads.fetch()
  const p2 = h.reads.fetch()
  expect(impl.mock.calls.length).toBe(2)
  expect(h.reads.state.value).toEqual({ kind: 'loading' })
  expect(impl.mock.calls[0]![0]!.aborted).toBe(true)
  expect(impl.mock.calls[1]![0]!.aborted).toBe(false)
  fresh.resolve(peerPage(2))
  await p2
  expect(h.reads.state.value).toEqual({ kind: 'ready', data: peerPage(2) })
  if (staleOutcome.reject !== undefined) stale.reject(staleOutcome.reject)
  else stale.resolve(staleOutcome.resolve!)
  await p1
  expect(h.reads.state.value).toEqual({ kind: 'ready', data: peerPage(2) })
  return { h }
}

it('竞态：旧成功晚到——新对端与新总数保持', async () => {
  await raceHarness({ resolve: peerPage(1) })
})

it.each([
  ['终态 401', httpError(401)],
  ['403', httpError(403)],
  ['503', httpError(503)],
])('竞态：旧失败（%s）晚到——新数据与状态保持', async (_label, failure) => {
  await raceHarness({ reject: failure })
})

it('clear 取消在途并回 idle：旧成功/旧失败都不复活数据', async () => {
  const pending = deferred<RiskAssociationListDto>()
  const impl = vi.fn<(signal?: AbortSignal) => Promise<RiskAssociationListDto>>().mockReturnValueOnce(pending.promise)
  const h = harness()
  h.grant(impl)
  const p = h.reads.fetch()
  h.reads.clear()
  expect(impl.mock.calls[0]![0]!.aborted).toBe(true)
  expect(h.reads.state.value).toEqual({ kind: 'idle' })
  pending.resolve(peerPage())
  await p
  expect(h.reads.state.value).toEqual({ kind: 'idle' })

  const failing = deferred<RiskAssociationListDto>()
  h.grant(vi.fn<(signal?: AbortSignal) => Promise<RiskAssociationListDto>>().mockReturnValueOnce(failing.promise))
  const q = h.reads.fetch()
  h.reads.clear()
  failing.reject(httpError(500))
  await q
  expect(h.reads.state.value).toEqual({ kind: 'idle' })
})

it('会话代际切换使在途回包失效；新一代拉取正常推进', async () => {
  const pending = deferred<RiskAssociationListDto>()
  const impl = vi.fn<(signal?: AbortSignal) => Promise<RiskAssociationListDto>>().mockReturnValueOnce(pending.promise)
  const h = harness()
  h.grant(impl)
  const p = h.reads.fetch()
  clearTokens()
  pending.resolve(peerPage())
  await p
  expect(h.reads.state.value).toEqual({ kind: 'loading' })
  h.grant(vi.fn<(signal?: AbortSignal) => Promise<RiskAssociationListDto>>().mockResolvedValueOnce(peerPage()))
  await h.reads.fetch()
  expect(h.reads.state.value).toEqual({ kind: 'ready', data: peerPage() })
})
