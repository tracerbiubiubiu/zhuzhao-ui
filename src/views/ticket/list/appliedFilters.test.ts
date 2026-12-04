import { expect, it, vi } from 'vitest'
import { nextTick, ref } from 'vue'
import { preparePage, renderPage, setupPage } from '@/test/sfcHarness'
import source from './index.vue?raw'
import { PRIORITY_LABELS } from '../priority'
import * as bulkTags from './bulkTags'

preparePage(source)

const DATES = { created_from: '2026-01-01', created_to: '2026-01-31' }

function setupList(query: Record<string, string> = {}) {
  const list = vi.fn(), stats = vi.fn(), xlsx = vi.fn().mockRejectedValue(new Error())
  const allowStats = ref(true)
  const canRead = ref(true)
  let statsQuery: any
  const route = { path: '/tickets', fullPath: '/tickets', query }
  const router = { options: { history: { state: {} } }, push: vi.fn() }
  const { page, lifecycle } = setupPage(source, {
    '../priority': { PRIORITY_LABELS },
    '@/api/ticket': { listTicketsApi: list, getTicketStatsApi: stats, exportTicketsApi: xlsx, STATUS_LABEL: {} },
    '@/common/auth': { usePermission: () => ({ hasPerm: (code: string) => code === 'ticket:stats' ? allowStats.value : canRead.value, hasRoute: () => true }) },
    'vue-router': { useRoute: () => route, useRouter: () => router, RouterLink: {} },
    'element-plus': { ElMessage: { error: vi.fn() }, ElCard: {} },
    '@tanstack/vue-query': { useQuery: (config: any) => { if (config.enabled) statsQuery = config; return { data: ref(), isFetching: ref(false), isError: ref(false), error: ref(null) } } },
    '@/store/modules/user': { useUserStore: () => ({ profile: { id: 'u1' }, permissions: ['route:/tickets'] }) },
    '@/common/auth/tokenStorage': { getSessionGeneration: () => 1, onSessionGenerationChange: () => () => {} },
    '@vea/hooks': { useDatePresetRange: () => ({ preset: ref(''), range: ref([DATES.created_from, DATES.created_to]), apply() {}, reset() {} }), useAutoFilterRun: () => {} },
    '@/components/FilterBar/index.vue': {}, '@/components/ProTable/index.vue': {}, '@/components/UserNameText/index.vue': {},
    '@vueuse/core': { useMediaQuery: () => ref(false) }, './bulkTags': bulkTags,
  })
  return { page, lifecycle, list, stats, xlsx, statsQuery, route, router, allowStats, canRead }
}

it('列表、统计和导出消费同一组已生效筛选，未应用的输入不更改现有条件', async () => {
  const { page, list, stats, xlsx, statsQuery } = setupList({ status: 'open' })
  const base = { status: 'open', ...DATES }
  // 路由明确已应用条件在 setup 即按现有契约重建
  expect(page.appliedFilters.value).toEqual(base)
  page.search.keyword = '  合成  '
  // 录入草稿期间：分页与导出沿用上次已应用条件
  await page.fetcher({ page: 2, page_size: 20 })
  expect(list.mock.lastCall?.[0]).toEqual({ ...base, page: 2, page_size: 20 })
  await page.onExport()
  expect(xlsx.mock.lastCall?.[0]).toEqual(base)
  // 点击应用后才影响查询，且分页与导出切换到同一份新条件
  page.applyFilters()
  await nextTick()
  await page.fetcher({ page: 2, page_size: 20 })
  expect(list.mock.lastCall?.[0]).toEqual({ ...base, keyword: '合成', page: 2, page_size: 20 })
  await page.onExport()
  expect(xlsx.mock.lastCall?.[0]).toEqual({ ...base, keyword: '合成' })
  expect(statsQuery.enabled.value).toBe(false)
  page.statsVisible.value = true
  expect(statsQuery.enabled.value).toBe(true)
  await statsQuery.queryFn({ queryKey: statsQuery.queryKey.value })
  expect(stats.mock.lastCall?.[0]).toEqual({ ...base, keyword: '合成', group_by: 'status' })
})

it('普通激活保留用户筛选，显式深链激活按路由重建已应用条件', async () => {
  const route = { query: {} as Record<string, string> }
  const { page, lifecycle } = setupList(route.query)
  page.search.status = 'closed'
  page.applyFilters()
  const mine = { status: 'closed', ...DATES }
  expect(page.appliedFilters.value).toEqual(mine)
  lifecycle.activate()
  expect(page.appliedFilters.value).toEqual(mine)
  Object.assign(route.query, { status: 'open' })
  lifecycle.activate()
  expect(page.appliedFilters.value.status).toBe('open')
  expect(page.search.status).toBe('open')
})

it('读取作用域绑定会话、权限与已应用条件，列表请求走静默错误', async () => {
  const { page, list } = setupList({ status: 'open' })
  const parsed = JSON.parse(page.readScope.value)
  expect(parsed[0]).toBe(1)
  expect(JSON.parse(parsed[1])).toEqual(['u1', ['route:/tickets']])
  expect(parsed[2]).toEqual({ status: 'open', ...DATES })
  page.search.keyword = '合成'
  page.applyFilters()
  expect(JSON.parse(page.readScope.value)[2]).toEqual({ status: 'open', keyword: '合成', ...DATES })
  await page.fetcher({ page: 1, page_size: 20 })
  expect(list.mock.lastCall?.[1]).toEqual({ _silentError: true })
})

it('详情入口按 ticket:read 正负呈现：有权限为可执行链接并携带返回状态，无权限为纯文本', () => {
  const { page, canRead } = setupList({ status: 'open' })
  // 模板把子树封在 slot 函数里——物化各层 slot 后定位 ProTable，再取其 title slot 真实 vnode
  const materialize = (root: unknown, targetType: unknown): any => {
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
        }
      }
    }
  }
  const titleVNode = () => {
    const table = materialize(renderPage(source, page), page.ProTable)
    expect(table).toBeDefined()
    const vnodes = (table.children as Record<string, (props: unknown) => unknown>).title({ row: { id: '42', title: '合成工单' } })
    return (Array.isArray(vnodes) ? vnodes[0] : vnodes) as { type: unknown; props: Record<string, unknown>; children: unknown }
  }
  canRead.value = true
  const link = titleVNode()
  expect(link.type).toBe(page.RouterLink)
  expect(link.props.to).toEqual({ path: '/tickets/42', state: { ticketListReturn: '/tickets' } })
  expect(link.props['data-ticket-title-id']).toBe('42')
  expect(typeof link.props.onClick).toBe('function')
  canRead.value = false
  const plain = titleVNode()
  expect(plain.type).not.toBe(page.RouterLink)
  const text = Array.isArray(plain.children) ? (plain.children[0] as { children: unknown }).children : plain.children
  expect(text).toBe('合成工单')
})
