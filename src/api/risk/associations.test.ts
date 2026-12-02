import { beforeEach, describe, expect, it, vi } from 'vitest'
import request from '@vea/request'
import { associateRisksApi, listRiskAssociationsApi } from './associations'

vi.mock('@vea/request', () => ({ default: { get: vi.fn(), post: vi.fn() } }))
beforeEach(() => {
  vi.mocked(request.get).mockReset()
  vi.mocked(request.post).mockReset()
})

// 固定 Core a3c98e47 真实合同：路径 id 与两端 ID 均为十进制字符串（int64,string）；
// 响应 data 直包 RiskReceipt / RiskAssociationList，不经旧 Mutation 信封。
const anchorId = '9007199254740993'
const peerId = '9223372036854775807'
const listPayload = {
  items: [{ id: peerId, human_key: 'RISK-20261201-0009', title: '合成对端漏洞' }],
  total: 21, page: 2, page_size: 20,
}
const associateReceipt = {
  operation_id: 'op-1', command: 'associate', status: 'confirmed',
  risk_id: anchorId, peer_id: peerId, created_at: '2026-12-02T12:00:00Z', replayed: false,
}

describe('GET /risk-items/{id}/associations（分页只读，silent）', () => {
  it('沿路径传大 ID、查询带分页并经投影校验', async () => {
    vi.mocked(request.get).mockResolvedValue(listPayload as never)
    const signal = new AbortController().signal
    await expect(listRiskAssociationsApi(anchorId, { page: 2, page_size: 20 }, signal))
      .resolves.toEqual({ items: listPayload.items, total: 21, page: 2, page_size: 20 })
    expect(request.get).toHaveBeenCalledWith('/api/v1/risk-items/9007199254740993/associations', {
      params: { page: 2, page_size: 20 }, _silentError: true, signal,
    })
  })

  it('服务端可见总数与分页原样交页面显示', async () => {
    vi.mocked(request.get).mockResolvedValue({ items: [], total: 0, page: 1, page_size: 20 } as never)
    await expect(listRiskAssociationsApi(anchorId, { page: 1, page_size: 20 })).resolves
      .toEqual({ items: [], total: 0, page: 1, page_size: 20 })
  })

  it.each([
    ['items id 数字漂移', { items: [{ id: 7, human_key: 'K', title: 'T' }], total: 1, page: 1, page_size: 20 }],
    ['回显页码漂移', { items: [], total: 0, page: 3, page_size: 20 }],
    ['total 少于本页行数', { items: listPayload.items, total: 0, page: 2, page_size: 20 }],
  ])('形状漂移显式报错：%s', async (_name, payload) => {
    vi.mocked(request.get).mockResolvedValue(payload as never)
    await expect(listRiskAssociationsApi(anchorId, { page: 2, page_size: 20 })).rejects.toThrow('关联列表数据格式异常')
  })
})

describe('POST /risk-items/associate（直包 RiskReceipt）', () => {
  it('body 仅字符串两端 ID + 原操作号，silent 提交', async () => {
    vi.mocked(request.post).mockResolvedValue(associateReceipt as never)
    await expect(associateRisksApi({ operation_id: 'op-1', id: anchorId, peer_id: peerId }))
      .resolves.toEqual(associateReceipt)
    expect(request.post).toHaveBeenCalledWith('/api/v1/risk-items/associate', {
      operation_id: 'op-1', id: anchorId, peer_id: peerId,
    }, { _silentError: true })
  })

  it('回执两端按服务端规范化返回，不回写为当前请求端', async () => {
    // 输入端顺序无关：当前端传高端时，risk_id 仍是服务端规范低端
    vi.mocked(request.post).mockResolvedValue(associateReceipt as never)
    const receipt = await associateRisksApi({ operation_id: 'op-1', id: peerId, peer_id: anchorId })
    expect(receipt.risk_id).toBe(anchorId)
    expect(receipt.peer_id).toBe(peerId)
  })

  it('重放回执（replayed=true）同形通过', async () => {
    vi.mocked(request.post).mockResolvedValue({ ...associateReceipt, replayed: true } as never)
    await expect(associateRisksApi({ operation_id: 'op-1', id: anchorId, peer_id: peerId }))
      .resolves.toMatchObject({ replayed: true, command: 'associate' })
  })

  it.each([
    ['旧 Mutation 信封（receipt_ref 包裹）', { receipt_ref: associateReceipt }],
    ['命令漂移', { ...associateReceipt, command: 'assign' }],
    ['操作号漂移', { ...associateReceipt, operation_id: 'op-other' }],
    ['缺对端', { ...associateReceipt, peer_id: undefined }],
    ['信封非对象', 'ok'],
  ])('响应漂移显式报错：%s', async (_name, payload) => {
    vi.mocked(request.post).mockResolvedValue(payload as never)
    await expect(associateRisksApi({ operation_id: 'op-1', id: anchorId, peer_id: peerId }))
      .rejects.toThrow('关联回执数据格式异常')
  })

  it('长十进制 ID 全程字符串不丢精度', async () => {
    vi.mocked(request.post).mockResolvedValue({
      ...associateReceipt, operation_id: 'op-big', risk_id: '9223372036854775807', peer_id: '9007199254740993',
    } as never)
    const receipt = await associateRisksApi({ operation_id: 'op-big', id: '9223372036854775807', peer_id: '9007199254740993' })
    expect(receipt.risk_id).toBe('9223372036854775807')
    expect(receipt.peer_id).toBe('9007199254740993')
    expect(vi.mocked(request.post).mock.calls[0]![1]).toEqual({
      operation_id: 'op-big', id: '9223372036854775807', peer_id: '9007199254740993',
    })
  })
})

  it('POST 回执绑定无序两端：顺序相反的规范化回执通过、异对端拒绝', async () => {
    vi.mocked(request.post).mockResolvedValue({ ...associateReceipt, risk_id: peerId, peer_id: anchorId } as never)
    await expect(associateRisksApi({ operation_id: 'op-1', id: anchorId, peer_id: peerId }))
      .resolves.toMatchObject({ risk_id: peerId, peer_id: anchorId })

    vi.mocked(request.post).mockResolvedValue({ ...associateReceipt, peer_id: '9007199254740995' } as never)
    await expect(associateRisksApi({ operation_id: 'op-1', id: anchorId, peer_id: peerId }))
      .rejects.toThrow('关联回执数据格式异常')
  })
