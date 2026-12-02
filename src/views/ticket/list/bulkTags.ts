import { ref } from 'vue'
import { apiErrorMessage } from '@/utils/apiError'

export const bulkTagLimit = 50

interface BulkTagRow {
  id: string
  state: 'pending' | 'sending' | 'succeeded' | 'failed' | 'rejected' | 'unavailable' | 'unsent'
  error?: string
}

interface BulkTagOptions {
  addTags: (input: { ticket_id: string; tags: string[] }) => Promise<unknown>
  session: () => number
  allowed: () => boolean
}

/** 仅重试实际可恢复的失败：无响应/网络、暂态会话刷新（__sessionTransient，复用请求层
    标记）、请求暂态超时（无响应同类）与限流/5xx。400 及其余明确 4xx 为终态不可重试。 */
function isRetryableError(error: unknown): boolean {
  const shape = error as { response?: { status?: number }; __sessionTransient?: boolean }
  if (shape.__sessionTransient) return true
  const status = shape.response?.status
  if (status === undefined) return true
  return status === 429 || status >= 500
}

export function useBulkTags({ addTags, session, allowed }: BulkTagOptions) {
  const selected = ref(new Set<string>())
  const rows = ref<BulkTagRow[]>([])
  const running = ref(false)
  let context = 0
  let cancelled = false
  let tags: string[] = []

  function reset() {
    context++
    selected.value.clear()
    rows.value = []
    running.value = false
    tags = []
  }

  function select(id: string, checked: boolean) {
    if (!allowed()) return
    if (!checked) selected.value.delete(id)
    else if (selected.value.size < bulkTagLimit) selected.value.add(id)
  }

  function cancel() {
    cancelled = true
    for (const row of rows.value) {
      if (row.state === 'pending') row.state = 'unsent'
    }
  }

  async function send(targets: BulkTagRow[]) {
    if (running.value || !allowed() || !targets.length) return
    const currentContext = context
    const currentSession = session()
    const submittedTags = tags
    const isCurrent = () => currentContext === context && currentSession === session() && allowed()
    running.value = true
    cancelled = false
    for (const row of targets) {
      row.state = 'pending'
      delete row.error
    }
    try {
      for (const row of targets) {
        if (!isCurrent() || cancelled) break
        row.state = 'sending'
        try {
          await addTags({ ticket_id: row.id, tags: submittedTags })
          if (isCurrent()) row.state = 'succeeded'
        } catch (error) {
          if (isCurrent()) {
            const status = (error as { response?: { status?: number } })?.response?.status
            if (status === 403 || status === 404) {
              row.state = 'unavailable'
              row.error = '工单不可操作'
            } else if (isRetryableError(error)) {
              row.state = 'failed'
              row.error = apiErrorMessage(error, '添加标签失败')
            } else {
              row.state = 'rejected'
              row.error = apiErrorMessage(error, '添加标签失败')
            }
          }
        }
      }
    } finally {
      // 收尾必达：完成/取消/仅会话或权限失效都要释放 running（否则在途换代后按钮永久
      // 禁用）；上下文已被 reset 接管时跳过——reset 自身已置 false，避免误清新批次
      if (currentContext === context) running.value = false
    }
  }

  async function start(label: string) {
    const tag = label.trim()
    if (!tag || [...tag].length > 50 || running.value || !allowed() || !selected.value.size) return
    tags = [tag]
    rows.value = [...selected.value].map(id => ({ id, state: 'pending' }))
    await send(rows.value)
  }

  async function retry() {
    await send(rows.value.filter(row => row.state === 'failed'))
  }

  return { selected, rows, running, select, start, retry, cancel, reset }
}
