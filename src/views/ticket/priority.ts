/**
 * 工单优先级词表——首页近期列表、工单列表与详情共用同一映射，同单三处文案一致。
 * 服务端 priority 取值 1–4；越界与缺失沿用列表既有 `?? '中'` 兜底。
 */
export const PRIORITY_LABELS = ['', '紧急', '高', '中', '低'] as const

export function priorityLabel(priority: number | null | undefined): string {
  return PRIORITY_LABELS[priority as number] ?? '中'
}
