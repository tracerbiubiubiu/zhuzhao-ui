import { expect, it, vi } from 'vitest'
import { ref } from 'vue'
import { preparePage, renderPage, setupPage } from '@/test/sfcHarness'
import source from './index.vue?raw'
import { PRIORITY_LABELS } from '../priority'
import * as bulkTags from './bulkTags'

preparePage(source)

/** 模板把子树封在各层 slot 函数里——物化后才能定位 ProTable vnode（与既有页面测试同法） */
function materialize(root: unknown, targetType: unknown): any {
  const stack: unknown[] = [root]
  while (stack.length) {
    const node = stack.pop()
    if (!node || typeof node !== 'object') continue
    const vnode = node as { type?: unknown; children?: unknown }
    if (vnode.type === targetType) return vnode
    const kids = vnode.children
    if (Array.isArray(kids)) stack.push(...kids)
    else if (kids && typeof kids === 'object' && !Array.isArray(kids)) {
      for (const [name, slot] of Object.entries(kids as Record<string, unknown>)) {
        if (name !== '_' && typeof slot === 'function') stack.push(...((slot as () => unknown[])() ?? []))
        else stack.push(slot)
      }
    }
  }
}

/** 窄视口断点由 @vueuse/core useMediaQuery 提供——测试用可写 ref 模拟其返回 */
function setupNarrowList() {
  const narrow = ref(false)
  const list = vi.fn()
  const route = { path: '/tickets', fullPath: '/tickets', query: {} }
  const router = { options: { history: { state: {} } }, push: vi.fn() }
  const { page } = setupPage(source, {
    '../priority': { PRIORITY_LABELS },
    '@/api/ticket': { listTicketsApi: list, getTicketStatsApi: vi.fn(), exportTicketsApi: vi.fn().mockRejectedValue(new Error()), STATUS_LABEL: { assigned: '已分派', in_progress: '进行中' } },
    '@/common/auth': { usePermission: () => ({ hasPerm: () => true, hasRoute: () => true }) },
    'vue-router': { useRoute: () => route, useRouter: () => router, RouterLink: {} },
    'element-plus': { ElMessage: { error: vi.fn() }, ElCard: {} },
    '@tanstack/vue-query': { useQuery: () => ({ data: ref(), isFetching: ref(false), isError: ref(false), error: ref(null) }) },
    '@/store/modules/user': { useUserStore: () => ({ profile: { id: 'u1' }, permissions: ['route:/tickets'] }) },
    '@/common/auth/tokenStorage': { getSessionGeneration: () => 1, onSessionGenerationChange: () => () => {} },
    '@vea/hooks': { useDatePresetRange: () => ({ preset: ref(''), range: ref(null), apply() {}, reset() {} }) },
    '@vueuse/core': { useMediaQuery: () => narrow },
    '@/components/FilterBar/index.vue': {}, '@/components/ProTable/index.vue': {}, '@/components/UserNameText/index.vue': {},
    './bulkTags': bulkTags,
  })
  return { page, narrow }
}

it('窄视口退让填充链：页面回文档流、表格不再内部滚动；宽视口保持原契约', () => {
  const { page, narrow } = setupNarrowList()
  const wideRoot = renderPage(source, page)
  expect(String(wideRoot.props?.class)).toContain('fill-page')
  const wideTable = materialize(wideRoot, page.ProTable)
  expect(wideTable).toBeDefined()
  expect(Boolean(wideTable.props.fill)).toBe(true)

  narrow.value = true
  const narrowRoot = renderPage(source, page)
  expect(String(narrowRoot.props?.class)).not.toContain('fill-page')
  const narrowTable = materialize(narrowRoot, page.ProTable)
  expect(narrowTable).toBeDefined()
  expect(narrowTable.props.fill).toBe(false)
})

it('窄视口列收敛为「选择+标题」且标题列换行：标题列吃满余宽完整可读；宽视口保持全部列', () => {
  const { page, narrow } = setupNarrowList()
  const wide = page.columns.value as any[]
  expect(wide.map(c => c.prop)).toEqual(['selected', 'id', 'title', 'type_code', 'status', 'priority', 'assignee_name', 'sla_due_at', 'created_at'])
  expect(wide.find(c => c.prop === 'title').wrap).toBeFalsy()

  narrow.value = true
  const collapsed = page.columns.value as any[]
  expect(collapsed.map(c => c.prop)).toEqual(['selected', 'title'])
  const titleCol = collapsed.find(c => c.prop === 'title')
  expect(titleCol.wrap).toBe(true)
  expect(titleCol.slot).toBe('title')
  // 换行列不再走省略号 tooltip——键盘用户读的是实际渲染文字
  expect(titleCol.showOverflowTooltip).toBeFalsy()
})

/** 从 title/selection 具名槽取真实 vnode（与既有页面测试同法物化 ProTable 后调用槽函数） */
function callSlot(page: unknown, source2: string, slot: string, slotProps: Record<string, unknown>): any[] {
  const root = renderPage(source2, page)
  const table = materialize(root, (page as any).ProTable)
  const slots = table.children as Record<string, (props: unknown) => unknown>
  const out = slots[slot](slotProps)
  return Array.isArray(out) ? out : [out]
}

function collectText(nodes: unknown[]): string {
  let text = ''
  const stack: unknown[] = [...nodes]
  while (stack.length) {
    const node = stack.pop()
    if (node == null || typeof node !== 'object') {
      if (node != null) text += String(node)
      continue
    }
    const vnode = node as { children?: unknown; props?: Record<string, unknown> }
    const kids = vnode.children
    if (typeof kids === 'string') text += kids
    else if (Array.isArray(kids)) stack.push(...kids)
    else if (kids && typeof kids === 'object' && !Array.isArray(kids)) {
      for (const [name, slot] of Object.entries(kids as Record<string, unknown>)) {
        if (name !== '_' && typeof slot === 'function') stack.push(...((slot as () => unknown[])() ?? []))
        else stack.push(slot)
      }
    }
  }
  return text
}

it('退让态标题旁复用宽屏格式展示编号与状态文案，宽屏不渲染该行内辨识', () => {
  const { page, narrow } = setupNarrowList()
  const row = { id: '47', title: '同名录验证 工单', status: 'assigned' }

  const wideText = collectText(callSlot(page, source, 'title', { row }))
  expect(wideText).not.toContain('47')
  expect(wideText).not.toContain('已分派')

  narrow.value = true
  const narrowNodes = callSlot(page, source, 'title', { row })
  const narrowText = collectText(narrowNodes)
  expect(narrowText).toContain('同名录验证 工单')
  expect(narrowText).toContain('47')
  expect(narrowText).toContain('已分派')
  const hasMetaClass = JSON.stringify(narrowNodes).includes('ticket-narrow-meta')
  expect(hasMetaClass).toBe(true)
})

it('勾选框辅助名携带编号：同名工单可凭编号辨别勾选目标', () => {
  const { page } = setupNarrowList()
  const row = { id: '48', title: '同名录验证 工单', status: 'in_progress' }
  const nodes = callSlot(page, source, 'selection', { row })
  const cb = nodes.find((n: any) => n && typeof n === 'object' && n.props?.['aria-label'])
  expect(cb).toBeDefined()
  expect(cb.props['aria-label']).toBe('选择工单 同名录验证 工单（编号 48）')
})
