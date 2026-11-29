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
