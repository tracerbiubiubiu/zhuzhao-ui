import type { QueryClient, QueryKey } from '@tanstack/vue-query'
import { computed, watch, type Ref } from 'vue'
import { apiReadError } from '@/utils/apiError'
import { formatDateTime } from '@/utils/datetime'

interface ListQuery<T> {
  data: Readonly<Ref<T[] | undefined>>
  dataUpdatedAt: Readonly<Ref<number>>
  error: Readonly<Ref<unknown>>
}

function isReadDenied(value: unknown) {
  const error = value as { response?: { status?: number }; __sessionTransient?: boolean } | null
  const status = error?.response?.status
  return status === 403 || (status === 401 && !error?.__sessionTransient)
}

/** 在固定查询上区分首读失败、成功快照、暂时失败和已撤权。 */
export function useQueryReadState<T>(query: ListQuery<T>, client: Pick<QueryClient, 'getQueryCache'>, queryKey: QueryKey) {
  const denied = computed(() => isReadDenied(query.error.value))
  watch(denied, (value) => {
    if (!value) return
    const cached = client.getQueryCache().find({ queryKey, exact: true })
    if (cached && isReadDenied(cached.state.error)
      && (cached.state.data !== undefined || cached.state.dataUpdatedAt > 0)) {
      // 保留拒绝错误，清除查询缓存以免重挂页面时显示旧快照。
      cached.setState({ data: undefined, dataUpdatedAt: 0 })
    }
  }, { immediate: true, flush: 'sync' })

  const hasSnapshot = computed(() => query.dataUpdatedAt.value > 0 && !denied.value)
  const rows = computed(() => hasSnapshot.value ? query.data.value ?? [] : [])
  const error = computed(() => {
    if (!query.error.value) return ''
    const message = apiReadError(query.error.value)
    return hasSnapshot.value
      ? `刷新失败：${message}。上次更新 ${formatDateTime(query.dataUpdatedAt.value)}`
      : message
  })
  return { hasSnapshot, rows, error }
}

/**
 * 共享菜单读守卫：包裹查询函数，任一尝试抛出明确 403/终态 401 即清当前键缓存，
 * 先于全局 retry 落定——自动重试接到的 503/续期抖动只能以暂态错误收场，不得回填旧快照。
 * 旧身份迟到回包在请求层已按会话代次改写为 SessionChangedError（非拒绝），不触发清理。
 */
export function deniedGuardedQueryFn<T>(
  client: Pick<QueryClient, 'getQueryCache'>,
  queryKey: QueryKey,
  queryFn: () => Promise<T>,
): () => Promise<T> {
  return async () => {
    try {
      return await queryFn()
    } catch (error) {
      if (isReadDenied(error)) {
        const cached = client.getQueryCache().find({ queryKey, exact: true })
        if (cached && (cached.state.data !== undefined || cached.state.dataUpdatedAt > 0)) {
          cached.setState({ data: undefined, dataUpdatedAt: 0 })
        }
      }
      throw error
    }
  }
}

/** 菜单读重试口径：明确拒绝不再自动重试，其余沿用全局次数。 */
export function readDeniedStopsRetry(defaultRetry = 1) {
  return (failureCount: number, error: unknown): boolean => failureCount < defaultRetry && !isReadDenied(error)
}
