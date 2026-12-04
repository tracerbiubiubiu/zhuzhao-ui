import { reactive } from 'vue'
import {
  CHANGE_REF_PATTERN,
  parseAndValidatePromotionBundle,
  type PromotionApplyRequest,
  type PromotionBundle,
  type PromotionInspection,
  type PromotionPlan,
  type PromotionReceipt,
} from '@/api/ticket/configPromotion'
import { apiErrorBody, apiErrorMessage } from '@/utils/apiError'

export type PromotionStep = 'export' | 'plan' | 'apply' | 'review'

export interface PromotionDependencies {
  canImport: () => boolean
  canManage: () => boolean
  generation: () => number
  newKey: () => string
  exportBundle: (typeCodes: string[], templateCodes: string[]) => Promise<PromotionBundle>
  planPromotion: (bundle: PromotionBundle) => Promise<PromotionPlan>
  applyPromotion: (input: PromotionApplyRequest, operationId: string) => Promise<PromotionReceipt>
  reviewPromotion: (typeCodes: string[], templateCodes: string[]) => Promise<PromotionInspection>
  onApplied: (receipt: PromotionReceipt) => void
}

function responseStatus(error: unknown): number | undefined {
  return (error as { response?: { status?: number } })?.response?.status
}

export function createConfigPromotion(deps: PromotionDependencies) {
  const state = reactive({
    visible: false,
    activeStep: 'export' as PromotionStep,
    exporting: false,
    exportedBundle: null as PromotionBundle | null,
    exportError: '',
    bundleText: '',
    parsedBundle: null as PromotionBundle | null,
    planning: false,
    plan: null as PromotionPlan | null,
    planError: '',
    planNotice: '',
    operationId: '',
    changeRef: '',
    applying: false,
    uncertain: false,
    lockedRequest: null as PromotionApplyRequest | null,
    applyError: '',
    receipt: null as PromotionReceipt | null,
    reviewing: false,
    inspection: null as PromotionInspection | null,
    reviewError: '',
  })

  let view = 0
  let generation = deps.generation()

  function resetAll() {
    Object.assign(state, {
      activeStep: 'export' as PromotionStep,
      exporting: false,
      exportedBundle: null,
      exportError: '',
      bundleText: '',
      parsedBundle: null,
      planning: false,
      plan: null,
      planError: '',
      planNotice: '',
      operationId: '',
      changeRef: '',
      applying: false,
      uncertain: false,
      lockedRequest: null,
      applyError: '',
      receipt: null,
      reviewing: false,
      inspection: null,
      reviewError: '',
    })
  }

  function isCurrent(token: number): boolean {
    if (generation !== deps.generation()) {
      resetAll()
      generation = deps.generation()
      return false
    }
    return token === view && state.visible
  }

  function open(initialStep: PromotionStep = 'export') {
    if (generation !== deps.generation()) {
      resetAll()
      generation = deps.generation()
    }
    view++
    state.visible = true
    if (!state.uncertain) {
      state.activeStep = initialStep
    } else {
      state.activeStep = 'apply'
    }
  }

  function close(force = false) {
    if (!force && needsCloseConfirm()) return false
    view++
    state.visible = false
    if (!state.uncertain) {
      resetAll()
    }
    return true
  }

  function needsCloseConfirm(): boolean {
    return state.uncertain || (!!state.plan && !state.receipt)
  }

  function canEditPlanPayload(): boolean {
    return !state.uncertain && !state.applying
  }

  function setStep(step: PromotionStep): boolean {
    if (state.uncertain && (step === 'export' || step === 'plan')) {
      state.applyError = '当前存在待核实（uncertain）的导入操作，已锁定操作号与载荷；如需重新上传或预览，请先显式放弃原操作号。'
      return false
    }
    state.activeStep = step
    return true
  }

  function abandonUncertainOperation() {
    if (state.applying) return
    state.uncertain = false
    state.lockedRequest = null
    state.operationId = deps.newKey()
    state.applyError = ''
    state.plan = null
    state.planNotice = ''
  }

  function setBundleText(text: string): boolean {
    if (!canEditPlanPayload()) {
      state.planError = '存在待核实导入操作，禁止覆盖当前配置包'
      return false
    }
    if (state.receipt && !state.uncertain) {
      state.operationId = ''
    }
    state.bundleText = text
    state.parsedBundle = null
    state.plan = null
    state.planNotice = ''
    state.planError = ''
    state.receipt = null
    state.applyError = ''
    return true
  }

  function useExportedBundle(): boolean {
    if (!state.exportedBundle) return false
    const compact = JSON.stringify(state.exportedBundle)
    if (!setBundleText(compact)) return false
    state.activeStep = 'plan'
    return true
  }

  async function runExport(typeCodes: string[], templateCodes: string[]): Promise<PromotionBundle | null> {
    const token = view
    state.exporting = true
    state.exportError = ''
    try {
      const bundle = await deps.exportBundle(typeCodes, templateCodes)
      if (!isCurrent(token)) return null
      state.exportedBundle = bundle
      return bundle
    } catch (error) {
      if (isCurrent(token)) {
        state.exportError = apiErrorMessage(error, error instanceof Error ? error.message : '导出配置包失败，请重试')
      }
      return null
    } finally {
      if (isCurrent(token)) state.exporting = false
    }
  }

  async function runPlan(rawText?: string): Promise<PromotionPlan | null> {
    if (!canEditPlanPayload()) {
      state.planError = '当前存在待核实操作，已禁止重跑预览以防异参冲突（10006）'
      return null
    }
    if (rawText !== undefined) {
      state.bundleText = rawText
    }
    if (state.receipt && !state.uncertain) {
      state.operationId = ''
    }
    const token = view
    state.planError = ''
    state.planNotice = ''
    state.plan = null
    state.receipt = null
    state.applyError = ''
    let bundle: PromotionBundle
    try {
      bundle = parseAndValidatePromotionBundle(state.bundleText)
    } catch (error) {
      state.parsedBundle = null
      state.planError = error instanceof Error ? error.message : '配置包预检失败'
      return null
    }
    state.parsedBundle = bundle
    state.planning = true
    try {
      const plan = await deps.planPromotion(bundle)
      if (!isCurrent(token)) return null
      state.plan = plan
      if (!state.operationId) {
        state.operationId = deps.newKey()
      }
      if (plan.changes.length > 0 && plan.changes.every(change => change.action === 'unchanged')) {
        state.planNotice = '所有选定实体与目标环境当前配置完全一致，无需变更'
      }
      return plan
    } catch (error) {
      if (!isCurrent(token)) return null
      const status = responseStatus(error)
      const bizCode = apiErrorBody(error).code
      if (status === 409) {
        state.planError = `目标类型仍在接单，需先停用并办结在途工单（${apiErrorMessage(error, '存在在途或接单阻塞')}）`
      } else if (status === 503 && bizCode === 10008) {
        state.planError = '目标环境未配置或无效 PromotionDeploymentID，暂不可预览（导出功能仍可用）'
      } else {
        state.planError = apiErrorMessage(error, '导入预览失败，请核对配置包后重试')
      }
      return null
    } finally {
      if (isCurrent(token)) state.planning = false
    }
  }

  function isValidChangeRef(): boolean {
    const trimmed = state.changeRef.trim()
    return trimmed === '' || CHANGE_REF_PATTERN.test(trimmed)
  }

  function canSubmitApply(): boolean {
    if (!deps.canImport() || state.applying || state.planning || !!state.receipt) return false
    if (state.uncertain) {
      return !!state.lockedRequest && !!state.operationId.trim()
    }
    return !!state.parsedBundle && !!state.plan && isValidChangeRef()
  }

  async function runApply(): Promise<PromotionReceipt | null> {
    if (!deps.canImport()) {
      state.applyError = '当前账号无配置导入权限（ticket:type:import）'
      return null
    }
    if (!canSubmitApply()) return null
    const token = view
    const wasUncertain = state.uncertain
    const opId = (state.operationId || deps.newKey()).trim()
    state.operationId = opId

    const requestPayload: PromotionApplyRequest = state.uncertain && state.lockedRequest
      ? state.lockedRequest
      : {
          bundle: state.parsedBundle!,
          target: state.plan!.target,
          bundle_sha256: state.plan!.bundle_sha256,
          plan_sha256: state.plan!.plan_sha256,
          ...(state.changeRef.trim() ? { change_ref: state.changeRef.trim() } : {}),
        }

    state.lockedRequest = requestPayload
    state.applying = true
    state.applyError = ''

    try {
      const receipt = await deps.applyPromotion(requestPayload, opId)
      if (!isCurrent(token)) return null
      state.receipt = receipt
      state.uncertain = false
      state.lockedRequest = null
      deps.onApplied(receipt)
      return receipt
    } catch (error) {
      if (!isCurrent(token)) return null
      const status = responseStatus(error)
      const bizCode = apiErrorBody(error).code
      if (status === 403) {
        state.uncertain = false
        state.lockedRequest = null
        state.applyError = apiErrorMessage(error, '没有配置导入权限（ticket:type:import）')
      } else if (status === 409) {
        state.uncertain = false
        state.lockedRequest = null
        state.plan = null
        if (bizCode === 10006) {
          state.applyError = '检测到并发变更或异参同操作号冲突（10006），已清理旧预览；请重新预览或更换新操作号'
        } else {
          state.applyError = `${apiErrorMessage(error, '目标环境仍在接单、存在在途工单或基线已漂移')}；已清理旧预览，请核对后重新预览`
        }
      } else if (!wasUncertain && (status === 400 || status === 422)) {
        state.uncertain = false
        state.lockedRequest = null
        state.applyError = apiErrorMessage(error, '导入请求被拒绝，请核对配置包与变更单号')
      } else if (status === 503 && bizCode === 10008) {
        state.uncertain = true
        state.applyError = '未配置或无效 PromotionDeploymentID（503/10008），导出功能仍可用；修复配置后可用原操作号重试'
      } else {
        state.uncertain = true
        state.applyError = `${apiErrorMessage(error, '导入请求超时或服务端异常')}；已锁定原操作号与载荷，请点击「用原操作号重试」（若刷新页面，可保留原操作号与同一配置包手工重试以取回原回执）`
      }
      return null
    } finally {
      if (isCurrent(token)) state.applying = false
    }
  }

  function reviewTargetCodes(): { typeCodes: string[]; templateCodes: string[] } {
    if (state.receipt) {
      const typeCodes = state.receipt.results.filter(r => r.kind === 'type').map(r => r.code)
      const templateCodes = state.receipt.results.filter(r => r.kind === 'template').map(r => r.code)
      return { typeCodes, templateCodes }
    }
    if (state.parsedBundle) {
      return {
        typeCodes: state.parsedBundle.types.map(t => t.code),
        templateCodes: state.parsedBundle.templates.map(t => t.code),
      }
    }
    return { typeCodes: [], templateCodes: [] }
  }

  async function runReview(overrideTypeCodes?: string[], overrideTemplateCodes?: string[]): Promise<PromotionInspection | null> {
    const token = view
    const defaults = reviewTargetCodes()
    const typeCodes = overrideTypeCodes ?? defaults.typeCodes
    const templateCodes = overrideTemplateCodes ?? defaults.templateCodes
    if (!typeCodes.length) {
      state.reviewError = '缺少待核对的工单类型编码'
      return null
    }
    state.reviewing = true
    state.reviewError = ''
    try {
      const inspection = await deps.reviewPromotion(typeCodes, templateCodes)
      if (!isCurrent(token)) return null
      state.inspection = inspection
      return inspection
    } catch (error) {
      if (isCurrent(token)) {
        state.reviewError = apiErrorMessage(error, '回读核对失败，请稍后重试')
      }
      return null
    } finally {
      if (isCurrent(token)) state.reviewing = false
    }
  }

  function canLocateTypeToEdit(): boolean {
    return deps.canManage() && !!state.receipt
  }

  return {
    state,
    open,
    close,
    needsCloseConfirm,
    canEditPlanPayload,
    setStep,
    abandonUncertainOperation,
    setBundleText,
    useExportedBundle,
    runExport,
    runPlan,
    isValidChangeRef,
    canSubmitApply,
    runApply,
    runReview,
    canLocateTypeToEdit,
  }
}
