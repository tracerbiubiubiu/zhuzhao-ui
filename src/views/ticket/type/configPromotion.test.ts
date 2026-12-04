import { describe, expect, it, vi } from 'vitest'
import type { PromotionBundle, PromotionInspection, PromotionPlan, PromotionReceipt } from '@/api/ticket/configPromotion'
import { createConfigPromotion } from './configPromotion'

vi.mock('@vea/request', () => ({ default: {} }))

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
    templates: [],
  }
}

function samplePlan(action: string = 'update'): PromotionPlan {
  return {
    target: 'prod',
    bundle_sha256: 'bsha',
    plan_sha256: 'psha',
    changes: [{ kind: 'type', code: 'custom_bug', action, baseline_sha256: 'base', differences: [] }],
    references: [],
  }
}

function sampleReceipt(opId = 'op-1'): PromotionReceipt {
  return {
    operation_id: opId,
    target: 'prod',
    bundle_sha256: 'bsha',
    plan_sha256: 'psha',
    results: [{ kind: 'type', code: 'custom_bug', before_sha256: 'b', after_sha256: 'a', changed: true }],
  }
}

function makeHarness(overrides: Partial<{
  canImport: boolean
  canManage: boolean
  generation: number
}> = {}) {
  const cfg = {
    canImport: overrides.canImport ?? true,
    canManage: overrides.canManage ?? true,
    generation: overrides.generation ?? 1,
  }
  let keySeq = 1
  const exportBundle = vi.fn(async () => sampleBundle())
  const planPromotion = vi.fn(async () => samplePlan())
  const applyPromotion = vi.fn(async (_req, opId: string) => sampleReceipt(opId))
  const reviewPromotion = vi.fn(async (): Promise<PromotionInspection> => ({
    bundle: sampleBundle(),
    types: [{ code: 'custom_bug', active: false, definition: null }],
    references: [],
  }))
  const onApplied = vi.fn()

  const promo = createConfigPromotion({
    canImport: () => cfg.canImport,
    canManage: () => cfg.canManage,
    generation: () => cfg.generation,
    newKey: () => `op-${keySeq++}`,
    exportBundle,
    planPromotion,
    applyPromotion,
    reviewPromotion,
    onApplied,
  })
  return { promo, cfg, exportBundle, planPromotion, applyPromotion, reviewPromotion, onApplied }
}

describe('configPromotion 状态机', () => {
  it('uncertain 态锁定原操作号与载荷，禁止切回 Step 1/2 覆盖，放弃后才可重预览', async () => {
    const { promo, applyPromotion } = makeHarness()
    promo.open('plan')
    await promo.runPlan(JSON.stringify(sampleBundle()))
    expect(promo.state.operationId).toBe('op-1')
    expect(promo.needsCloseConfirm()).toBe(true)

    applyPromotion.mockRejectedValueOnce(new Error('timeout'))
    await promo.runApply()
    expect(promo.state.uncertain).toBe(true)
    expect(promo.state.operationId).toBe('op-1')
    expect(promo.setStep('plan')).toBe(false)
    expect(promo.setStep('export')).toBe(false)
    expect(promo.setBundleText('{}')).toBe(false)
    expect(await promo.runPlan('{}')).toBeNull()

    // 使用原操作号重试成功
    await promo.runApply()
    expect(applyPromotion).toHaveBeenCalledTimes(2)
    expect(applyPromotion.mock.calls[1][1]).toBe('op-1')
    expect(promo.state.uncertain).toBe(false)
    expect(promo.state.receipt?.operation_id).toBe('op-1')
    expect(promo.needsCloseConfirm()).toBe(false)

    // 再测显式放弃原操作号
    promo.open('plan')
    await promo.runPlan(JSON.stringify(sampleBundle()))
    applyPromotion.mockRejectedValueOnce({ response: { status: 500, data: { message: 'err' } } })
    await promo.runApply()
    expect(promo.state.uncertain).toBe(true)
    promo.abandonUncertainOperation()
    expect(promo.state.uncertain).toBe(false)
    expect(promo.state.plan).toBeNull()
    expect(promo.setStep('plan')).toBe(true)
  })

  it('切换会话 getSessionGeneration() 变化时自动作废旧 uncertain 上下文', async () => {
    const { promo, cfg, applyPromotion } = makeHarness()
    promo.open('plan')
    await promo.runPlan(JSON.stringify(sampleBundle()))
    applyPromotion.mockRejectedValueOnce(new Error('network timeout'))
    await promo.runApply()
    expect(promo.state.uncertain).toBe(true)

    cfg.generation = 2
    promo.open('export')
    expect(promo.state.uncertain).toBe(false)
    expect(promo.state.lockedRequest).toBeNull()
    expect(promo.state.activeStep).toBe('export')
  })

  it('409 按 10006（异参/并发冲突）与 10005（接单/在途/基线漂移）分流，403 与 503/10008 正确处理', async () => {
    const { promo, applyPromotion, exportBundle } = makeHarness()
    promo.open('plan')
    await promo.runPlan(JSON.stringify(sampleBundle()))

    // 403 保留 bundle 与 plan
    applyPromotion.mockRejectedValueOnce({ response: { status: 403, data: { code: 70001, message: '无导入权限' } } })
    await promo.runApply()
    expect(promo.state.uncertain).toBe(false)
    expect(promo.state.plan).not.toBeNull()
    expect(promo.state.applyError).toContain('无导入权限')

    // 409/10006
    applyPromotion.mockRejectedValueOnce({ response: { status: 409, data: { code: 10006, message: 'conflict' } } })
    await promo.runApply()
    expect(promo.state.plan).toBeNull()
    expect(promo.state.applyError).toContain('10006')

    // 409/10005
    await promo.runPlan(JSON.stringify(sampleBundle()))
    applyPromotion.mockRejectedValueOnce({ response: { status: 409, data: { code: 10005, message: '仍在接单' } } })
    await promo.runApply()
    expect(promo.state.plan).toBeNull()
    expect(promo.state.applyError).toContain('仍在接单')

    // 503/10008 导出仍可用
    await promo.runPlan(JSON.stringify(sampleBundle()))
    applyPromotion.mockRejectedValueOnce({ response: { status: 503, data: { code: 10008, message: 'missing deployment id' } } })
    await promo.runApply()
    expect(promo.state.applyError).toContain('PromotionDeploymentID')
    const exported = await promo.runExport(['custom_bug'], [])
    expect(exported?.format).toBe(1)
    expect(exportBundle).toHaveBeenCalledTimes(1)
  })

  it('权限门控与全 unchanged 提示', async () => {
    const { promo, cfg, planPromotion, applyPromotion } = makeHarness({ canImport: false, canManage: false })
    promo.open('plan')
    planPromotion.mockResolvedValueOnce(samplePlan('unchanged'))
    await promo.runPlan(JSON.stringify(sampleBundle()))
    expect(promo.state.planNotice).toContain('无需变更')
    expect(promo.canSubmitApply()).toBe(false)
    await promo.runApply()
    expect(applyPromotion).not.toHaveBeenCalled()

    cfg.canImport = true
    expect(promo.canSubmitApply()).toBe(true)
    await promo.runApply()
    expect(promo.canLocateTypeToEdit()).toBe(false)
    cfg.canManage = true
    expect(promo.canLocateTypeToEdit()).toBe(true)
  })

  it('导入成功后同弹窗更换新包并重跑 runPlan 会自动轮换 operationId，且不破坏 uncertain 锁号', async () => {
    const { promo, applyPromotion } = makeHarness()
    promo.open('plan')
    await promo.runPlan(JSON.stringify(sampleBundle()))
    expect(promo.state.operationId).toBe('op-1')

    await promo.runApply()
    expect(promo.state.receipt?.operation_id).toBe('op-1')
    expect(promo.state.uncertain).toBe(false)

    // 同弹窗不关闭，直接更换新包并重跑 runPlan → 清空旧 operationId 并生成新号 op-2
    expect(promo.setBundleText(JSON.stringify(sampleBundle()))).toBe(true)
    expect(promo.state.operationId).toBe('')
    await promo.runPlan()
    expect(promo.state.operationId).toBe('op-2')

    // 若未导入成功而直接重跑 runPlan，保留当前 operationId；进入 uncertain 后更不可轮换
    await promo.runPlan(JSON.stringify(sampleBundle()))
    expect(promo.state.operationId).toBe('op-2')
    applyPromotion.mockRejectedValueOnce(new Error('timeout'))
    await promo.runApply()
    expect(promo.state.uncertain).toBe(true)
    expect(promo.setBundleText('{}')).toBe(false)
    expect(promo.state.operationId).toBe('op-2')
  })
})
