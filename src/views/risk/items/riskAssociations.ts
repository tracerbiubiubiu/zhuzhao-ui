/**
 * 疑似同一风险读取状态机（详情抽屉页面切片）。
 * 沿 deptStatsReads 在途纪律：AbortController + 数据源身份 + 会话代际三重守卫——
 * 主体账号代际切换（clearTokens）与已知撤权（数据源变 undefined）取消或使在途请求
 * 失效；相反顺序送达的旧成功/旧失败一律不改写当前状态。
 * 读拒绝（终态 401/普通 403）→ denied：调用方随之清旧对端/总数并隐藏写入口；
 * 404 与不可见同形（服务端纪律），提示不区分隐藏与不存在。
 */
import { shallowRef } from 'vue'
import type { RiskAssociationListDto } from '@/api/risk/contracts'
import { apiReadError } from '@/utils/apiError'
import { getSessionGeneration } from '@/common/auth/tokenStorage'

export type AssociationFetcher = (signal?: AbortSignal) => Promise<RiskAssociationListDto>

export type AssociationReadState =
  | { kind: 'idle' | 'loading' }
  | { kind: 'ready'; data: RiskAssociationListDto }
  | { kind: 'empty' }
  | { kind: 'error' | 'denied'; message: string; notFound?: boolean }

/** B1 边界安全文案：写面 403/404 不透传可能含隐对象细节的服务端 message
 * （404 只读核查保持原号待核查语义不变） */
export function boundarySafeError(error: unknown): unknown {
  const status = (error as { response?: { status?: number } } | null)?.response?.status
  if (status !== 403 && status !== 404) return error
  const message = status === 403 ? '无权执行该操作，请联系管理员' : '对端不存在或不可见，关联未建立'
  return Object.assign(new Error(message), { response: { status, data: { message } } })
}

function errorStatus(error: unknown): number | undefined {
  return (error as { response?: { status?: number } } | null)?.response?.status
}

/** 请求层固定头标记（src/common/request/src/index.ts 401 分支）：刷新端点 5xx/网络
 * 抖动的非终态原始 401——会话保留，页面按可重试错误呈现，不判 denied。 */
function isSessionTransient(error: unknown): boolean {
  return (error as { __sessionTransient?: boolean } | null)?.__sessionTransient === true
}

export function useRiskAssociationReads(getFetcher: () => AssociationFetcher | undefined) {
  const state = shallowRef<AssociationReadState>({ kind: 'idle' })
  let request: AbortController | undefined

  function clear() {
    request?.abort()
    request = undefined
    state.value = { kind: 'idle' }
  }

  /** 结果只经 state 表达（含取消），不在调用侧产生未处理 rejection。 */
  async function fetch(): Promise<void> {
    const fetcher = getFetcher()
    if (!fetcher) return
    request?.abort()
    const current = request = new AbortController()
    const generation = getSessionGeneration()
    const isCurrent = () => current === request && !current.signal.aborted
      && generation === getSessionGeneration() && !!getFetcher()
    state.value = { kind: 'loading' }
    try {
      const data = await fetcher(current.signal)
      if (!isCurrent()) return
      // 合同允许 items 空、total>0（页超界/可见对端收缩）：仍按成功页保留服务端
      // 总数与分页供复位；仅 0 总数呈现空态，不丢合同字段。
      state.value = data.total === 0 && data.items.length === 0 ? { kind: 'empty' } : { kind: 'ready', data }
    } catch (error) {
      if (!isCurrent()) return
      const status = errorStatus(error)
      state.value = status === 401 && isSessionTransient(error)
        ? { kind: 'error', message: '服务暂时不可用，请稍后重试' }
        : status === 401
          ? { kind: 'denied', message: '登录状态已失效，请重新登录' }
          : status === 403
            ? { kind: 'denied', message: apiReadError(error, '无权查看，请联系管理员') }
            : {
                kind: 'error',
                notFound: status === 404 ? true : undefined,
                message: apiReadError(error, '疑似同一风险加载失败，请重试', '未找到该记录'),
              }
    } finally {
      if (current === request) request = undefined
    }
  }

  return { state, fetch, clear }
}
