import { beforeEach, describe, expect, it, vi } from 'vitest'

const requestMock = vi.hoisted(() => ({
  get: vi.fn(),
  post: vi.fn(),
}))

vi.mock('@vea/request', () => ({ default: requestMock }))

import { listTicketTypesApi } from './index'
import {
  applyTicketPromotionApi,
  buildPromotionQueryUrl,
  exportTicketPromotionApi,
  parseAndValidatePromotionBundle,
  planTicketPromotionApi,
  reviewTicketPromotionApi,
  TICKET_PROMOTION_MAX_BUNDLE_BYTES,
  type PromotionBundle,
} from './configPromotion'

function sampleBundle(): PromotionBundle {
  return {
    format: 1,
    types: [
      {
        code: 'custom_bug',
        name: '缺陷工单',
        description: 'desc',
        states: ['open', 'closed'],
        transitions: { open: ['closed'], closed: [] },
        transition_meta: {},
        default_sla_hours: 24,
        fields: [],
      },
    ],
    templates: [
      {
        code: 'tpl_bug',
        type_code: 'custom_bug',
        org_code: 'root',
        name: '默认缺陷模板',
        default_priority: 2,
        default_sla_minutes: 60,
        default_fields: {},
      },
    ],
  }
}

describe('configPromotion API', () => {
  beforeEach(() => {
    vi.clearAllMocks()
  })

  it('export 与 review 使用重复键 Query（不含 []）并传 _silentError: true', async () => {
    const bundle = sampleBundle()
    requestMock.get.mockResolvedValueOnce(bundle)
    const exported = await exportTicketPromotionApi(['t1', 't2'], ['tpl1'])
    expect(exported.format).toBe(1)
    const exportCall = requestMock.get.mock.calls[0]
    expect(exportCall[0]).toBe('/api/v1/ticket-types/config-promotion/export?type=t1&type=t2&template=tpl1')
    expect(exportCall[0]).not.toContain('[]')
    expect(exportCall[0]).not.toContain('%5B%5D')
    expect(exportCall[1]).toEqual({ _silentError: true })

    requestMock.get.mockResolvedValueOnce({ bundle, types: [], references: [] })
    await reviewTicketPromotionApi(['t1', 't2'], ['tpl1', 'tpl2'])
    const reviewCall = requestMock.get.mock.calls[1]
    expect(reviewCall[0]).toBe('/api/v1/ticket-types/config-promotion/review?type=t1&type=t2&template=tpl1&template=tpl2')
    expect(reviewCall[0]).not.toContain('[]')
    expect(reviewCall[1]).toEqual({ _silentError: true })

    expect(buildPromotionQueryUrl('/p', ['a', 'b'], [])).toBe('/p?type=a&type=b')
  })

  it('预检拦截非法 JSON、回读产物 PromotionInspection、信封对象、未知字段及 >2 MiB 载荷', () => {
    expect(() => parseAndValidatePromotionBundle('{bad')).toThrow('合法的 JSON')
    expect(() => parseAndValidatePromotionBundle(JSON.stringify({
      bundle: sampleBundle(),
      types: [],
      references: [],
    }))).toThrow('PromotionInspection')
    expect(() => parseAndValidatePromotionBundle(JSON.stringify({
      code: 0,
      message: 'ok',
      data: sampleBundle(),
    }))).toThrow('信封')
    expect(() => parseAndValidatePromotionBundle(JSON.stringify({
      ...sampleBundle(),
      extra_ui_flag: true,
    }))).toThrow('不允许的顶层字段')

    const hugeBundle = sampleBundle()
    hugeBundle.types[0].description = 'x'.repeat(TICKET_PROMOTION_MAX_BUNDLE_BYTES + 100)
    expect(() => parseAndValidatePromotionBundle(JSON.stringify(hugeBundle))).toThrow('2 MiB')

    const valid = parseAndValidatePromotionBundle(JSON.stringify(sampleBundle()))
    expect(Object.keys(valid).sort()).toEqual(['format', 'templates', 'types'])
  })

  it('plan 与 apply 仅发送契约字段、传 _silentError: true，且 apply 带单值 Idempotency-Key', async () => {
    const bundle = sampleBundle()
    requestMock.post.mockResolvedValueOnce({
      target: 'prod',
      bundle_sha256: 'bsha',
      plan_sha256: 'psha',
      changes: [],
      references: [],
    })
    const plan = await planTicketPromotionApi(bundle)
    expect(plan.plan_sha256).toBe('psha')
    expect(requestMock.post).toHaveBeenNthCalledWith(
      1,
      '/api/v1/ticket-types/config-promotion/plan',
      bundle,
      { _silentError: true },
    )

    requestMock.post.mockResolvedValueOnce({
      operation_id: 'op-123',
      target: 'prod',
      bundle_sha256: 'bsha',
      plan_sha256: 'psha',
      change_ref: 'CHG-1',
      results: [{ kind: 'type', code: 'custom_bug', before_sha256: '', after_sha256: 'a1', changed: true }],
    })
    const receipt = await applyTicketPromotionApi(
      {
        bundle,
        target: 'prod',
        bundle_sha256: 'bsha',
        plan_sha256: 'psha',
        change_ref: 'CHG-1',
      },
      'op-123',
    )
    expect(receipt.operation_id).toBe('op-123')
    expect(requestMock.post).toHaveBeenNthCalledWith(
      2,
      '/api/v1/ticket-types/config-promotion/apply',
      {
        bundle,
        target: 'prod',
        bundle_sha256: 'bsha',
        plan_sha256: 'psha',
        change_ref: 'CHG-1',
      },
      {
        _silentError: true,
        headers: { 'Idempotency-Key': 'op-123' },
      },
    )
  })

  it('listTicketTypesApi 默认无参不传 include_inactive，传 { includeInactive: true } 时带 ?include_inactive=true', async () => {
    requestMock.get.mockResolvedValueOnce({ types: [{ id: '1', code: 'incident', name: '事件' }] })
    await listTicketTypesApi()
    expect(requestMock.get).toHaveBeenLastCalledWith('/api/v1/ticket-types')

    requestMock.get.mockResolvedValueOnce({ types: [{ id: '2', code: 'imported_off', name: '导入停用' }] })
    await listTicketTypesApi({ includeInactive: true })
    expect(requestMock.get).toHaveBeenLastCalledWith('/api/v1/ticket-types?include_inactive=true')
  })
})
