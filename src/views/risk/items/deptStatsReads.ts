/**
 * 部门派单统计读取状态机（第 20 项 D13-M 页面局部）。
 * 沿 riskReads 在途纪律：AbortController + 数据源身份 + 会话代际三重守卫——
 * 主体身份/当前组织切换（会话代际）与已知撤权（数据源变 undefined）取消或使
 * 在途请求失效；相反顺序送达的旧成功/旧失败一律不改写当前状态。
 * 401/403 归为 denied，由组件就地关闭，不在弹层内保留任何数据行。
 */
import { shallowRef } from 'vue'
import type { DeptStatsDetailPage, DispatchDeptStats } from '@/api/risk/dispatch'
import { apiReadError } from '@/utils/apiError'
import { getSessionGeneration } from '@/common/auth/tokenStorage'

export type DeptStatsFetcher = (signal?: AbortSignal) => Promise<DispatchDeptStats>

type DeptReadState<Ready> =
  | { kind: 'idle' | 'loading' }
  | Ready
  | { kind: 'empty' }
  | { kind: 'error' | 'denied'; message: string }

function errorStatus(error: unknown): number | undefined {
  return (error as { response?: { status?: number } } | null)?.response?.status
}

/** 请求层固定头标记（src/common/request/src/index.ts 401 分支）：刷新端点 5xx/网络
 * 抖动的非终态原始 401——会话保留，页面按可重试错误呈现，不判 denied。 */
function isSessionTransient(error: unknown): boolean {
  return (error as { __sessionTransient?: boolean } | null)?.__sessionTransient === true
}

function useDeptRead<Result, Ready>(
  getFetcher: () => ((signal?: AbortSignal) => Promise<Result>) | undefined,
  toReady: (data: Result) => Ready,
  errorMessage: string,
) {
  const state = shallowRef<DeptReadState<Ready>>({ kind: 'idle' })
  let request: AbortController | undefined

  function clear() {
    request?.abort()
    request = undefined
    state.value = { kind: 'idle' }
  }

  /** 结果只经 state 表达（含取消），不在调用侧产生未处理 rejection。 */
  async function fetch(): Promise<void> {
    const reader = getFetcher()
    if (!reader) return
    request?.abort()
    const current = request = new AbortController()
    const generation = getSessionGeneration()
    const isCurrent = () => current === request && !current.signal.aborted
      && generation === getSessionGeneration() && !!getFetcher()
    state.value = { kind: 'loading' }
    try {
      const data = await reader(current.signal)
      if (!isCurrent()) return
      state.value = toReady(data)
    } catch (error) {
      if (!isCurrent()) return
      const status = errorStatus(error)
      // 终态 401 与普通 403 → denied（清结果、就地关闭）；续期瞬态 401
      // （__sessionTransient，复用请求层现有语义与文案）→ 可重试 error，保持抽屉。
      state.value = status === 401 && isSessionTransient(error)
        ? { kind: 'error', message: '服务暂时不可用，请稍后重试' }
        : status === 401
          ? { kind: 'denied', message: '登录状态已失效，请重新登录' }
          : status === 403
            ? { kind: 'denied', message: apiReadError(error, '无权查看，请联系管理员') }
            : { kind: 'error', message: apiReadError(error, errorMessage) }
    } finally {
      if (current === request) request = undefined
    }
  }

  return { state, fetch, clear }
}


export function useDeptStatsReads(getFetcher: () => DeptStatsFetcher | undefined) {
  return useDeptRead(getFetcher, stats => stats.current.length || stats.history.length
    ? { kind: 'ready' as const, stats }
    : { kind: 'empty' as const }, '统计加载失败，请重试')
}

export function useDeptStatsDetailReads(getFetcher: () => ((signal?: AbortSignal) => Promise<DeptStatsDetailPage>) | undefined) {
  return useDeptRead(getFetcher, page => ({ kind: 'ready' as const, page }), '明细加载失败，请重试')
}
