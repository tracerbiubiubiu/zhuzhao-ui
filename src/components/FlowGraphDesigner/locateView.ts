/**
 * 定位可见性纯函数（原生 200% 等缩放下弹框宽于视口，focusOn 的居中落点
 * 可能落在被窗口裁掉的画布段，节点与视口零交集）。键盘定位后以「画布元素 ∩ 视口」的
 * 可见切片为基准平移画布，保证目标节点在真实可见画布内可识别；节点已完整在切片内
 * （100% 常态）不平移，不改变既有定位手感。几何语义见 issuesKeyboard.test.ts。
 */

export interface Rect {
  left: number
  top: number
  right: number
  bottom: number
}

/** 画布元素矩形 ∩ 视口（0,0,vw,vh）；无交集返回 null */
export function visibleSlice(el: Rect, vw: number, vh: number): Rect | null {
  const left = Math.max(0, el.left)
  const top = Math.max(0, el.top)
  const right = Math.min(vw, el.right)
  const bottom = Math.min(vh, el.bottom)
  return right > left && bottom > top ? { left, top, right, bottom } : null
}

/** 节点完整在切片内返回 null（不平移）；否则返回把节点中心移到切片中心的平移量 */
export function panDeltaIntoView(slice: Rect, node: Rect): { dx: number; dy: number } | null {
  if (node.left >= slice.left && node.right <= slice.right && node.top >= slice.top && node.bottom <= slice.bottom) return null
  return {
    dx: (slice.left + slice.right) / 2 - (node.left + node.right) / 2,
    dy: (slice.top + slice.bottom) / 2 - (node.top + node.bottom) / 2,
  }
}
