import { expect, it, vi } from 'vitest'
import { ref } from 'vue'
import { deferred, preparePage, setupPage } from '@/test/sfcHarness'
import source from './index.vue?raw'
import { PRIORITY_LABELS } from '../priority'
import * as bulkTags from './bulkTags'

preparePage(source)

it('仅处理逐个选中的票，取消保留未发送，重试使用原票和原标签', async () => {
  const denied = { response: { status: 503, data: { message: '合成暂不可用' } } }
  const waiting = deferred()
  const addTags = vi.fn().mockRejectedValueOnce(denied).mockReturnValueOnce(waiting.promise).mockResolvedValue([])
  let session = 1
  const bulk = bulkTags.useBulkTags({ addTags, session: () => session, allowed: () => true })
  for (const id of ['100', '200', '300']) bulk.select(id, true)
  bulk.select('100', true)
  const run = bulk.start(' 合成标签 ')
  await Promise.resolve()
  bulk.cancel()
  waiting.resolve([])
  await run
  expect(bulk.rows.value).toEqual([
    { id: '100', state: 'failed', error: '合成暂不可用' },
    { id: '200', state: 'succeeded' },
    { id: '300', state: 'unsent' },
  ])
  await bulk.retry()
  expect(addTags.mock.calls.map(([input]) => input)).toEqual([
    { ticket_id: '100', tags: ['合成标签'] },
    { ticket_id: '200', tags: ['合成标签'] },
    { ticket_id: '100', tags: ['合成标签'] },
  ])
  session++
  bulk.reset()
  expect(bulk.selected.value.size).toBe(0)
})

it('换上下文清空批次，迟到成功不会继续向旧票发送', async () => {
  const waiting = deferred()
  const addTags = vi.fn().mockReturnValueOnce(waiting.promise).mockResolvedValue([])
  const bulk = bulkTags.useBulkTags({ addTags, session: () => 1, allowed: () => true })
  bulk.select('100', true)
  bulk.select('200', true)
  const run = bulk.start('原标签')
  bulk.reset()
  bulk.select('300', true)
  waiting.resolve([])
  await run
  expect([...bulk.selected.value]).toEqual(['300'])
  expect(bulk.rows.value).toEqual([])
  expect(addTags).toHaveBeenCalledTimes(1)
})

it('未选择任何票时不产生写请求', async () => {
  const addTags = vi.fn()
  const bulk = bulkTags.useBulkTags({ addTags, session: () => 1, allowed: () => true })
  await bulk.start('标签')
  expect(addTags).not.toHaveBeenCalled()
  expect(bulk.rows.value).toEqual([])
})

it('404 与 403 同形通用逐条反馈，不透出服务端对象信息', async () => {
  const addTags = vi.fn().mockRejectedValue({ response: { status: 404, data: { message: '合成隐藏工单详情' } } })
  const bulk = bulkTags.useBulkTags({ addTags, session: () => 1, allowed: () => true })
  bulk.select('100', true)
  await bulk.start('标签')
  expect(bulk.rows.value).toEqual([{ id: '100', state: 'unavailable', error: '工单不可操作' }])
  await bulk.retry()
  expect(addTags).toHaveBeenCalledTimes(1)
})

it('请求验证 400 为不可重试失败：逐票保留说明，不进入重试', async () => {
  const invalid = { response: { status: 400, data: { message: '合成标签参数不合法' } } }
  const addTags = vi.fn().mockRejectedValue(invalid)
  const bulk = bulkTags.useBulkTags({ addTags, session: () => 1, allowed: () => true })
  bulk.select('100', true)
  await bulk.start('合成标签')
  expect(bulk.rows.value).toEqual([{ id: '100', state: 'rejected', error: '合成标签参数不合法' }])
  await bulk.retry()
  expect(addTags).toHaveBeenCalledTimes(1)
})

it('无响应/网络类失败可重试：原 ID 原标签重发', async () => {
  const addTags = vi.fn()
    .mockRejectedValueOnce(new Error('合成网络中断'))
    .mockResolvedValueOnce([])
  const bulk = bulkTags.useBulkTags({ addTags, session: () => 1, allowed: () => true })
  bulk.select('100', true)
  await bulk.start('原标签')
  await bulk.retry()
  expect(addTags.mock.calls.map(([input]) => input)).toEqual([
    { ticket_id: '100', tags: ['原标签'] },
    { ticket_id: '100', tags: ['原标签'] },
  ])
})

it('403 与 404 同形通用反馈且不进入重试；超安全整数字符串 ID 原样发送', async () => {
  const bigId = '9007199254740993'
  const addTags = vi.fn()
    .mockRejectedValueOnce({ response: { status: 403, data: { message: '合成私有标题' } } })
    .mockRejectedValueOnce({ response: { status: 404, data: { message: '合成隐藏工单' } } })
  const bulk = bulkTags.useBulkTags({ addTags, session: () => 1, allowed: () => true })
  bulk.select(bigId, true)
  bulk.select('200', true)
  await bulk.start('合成标签')
  expect(bulk.rows.value).toEqual([
    { id: bigId, state: 'unavailable', error: '工单不可操作' },
    { id: '200', state: 'unavailable', error: '工单不可操作' },
  ])
  await bulk.retry()
  expect(addTags.mock.calls.map(([input]) => input)).toEqual([
    { ticket_id: bigId, tags: ['合成标签'] },
    { ticket_id: '200', tags: ['合成标签'] },
  ])
})

it('会话代次切换后批次收尾必达：running 释放，新批次可在新会话按留存所选派发', async () => {
  const waiting = deferred()
  const addTags = vi.fn().mockReturnValueOnce(waiting.promise).mockResolvedValue([])
  let session = 1
  const bulk = bulkTags.useBulkTags({ addTags, session: () => session, allowed: () => true })
  bulk.select('100', true)
  const run = bulk.start('标签')
  session++
  waiting.resolve([])
  await run
  // 仅代次切换（无页面 reset 接线）时组合逻辑释放 running 但保留所选；
  // 同步清选择属页面订阅职责（另有接线用例覆盖）
  expect(bulk.running.value).toBe(false)
  bulk.select('200', true)
  await bulk.start('标签2')
  expect(addTags).toHaveBeenCalledTimes(3)
  expect(addTags.mock.calls[1]?.[0]).toEqual({ ticket_id: '100', tags: ['标签2'] })
  expect(addTags.mock.calls[2]?.[0]).toEqual({ ticket_id: '200', tags: ['标签2'] })
})

it('换号后停发未发项，迟到成功不写入旧票且不进入重试', async () => {
  const waiting = deferred()
  const addTags = vi.fn().mockReturnValueOnce(waiting.promise).mockResolvedValue([])
  let session = 1
  const bulk = bulkTags.useBulkTags({ addTags, session: () => session, allowed: () => true })
  bulk.select('100', true)
  bulk.select('200', true)
  const run = bulk.start('标签')
  session++
  waiting.resolve([])
  await run
  expect(addTags).toHaveBeenCalledTimes(1)
  await bulk.retry()
  expect(addTags).toHaveBeenCalledTimes(1)
})

it('真实列表只在应用新查询时清选择，翻页保留显式所选', async () => {
  const { page } = setupPage(source, {
    '../priority': { PRIORITY_LABELS },
    '@/api/ticket': { listTicketsApi: vi.fn(), STATUS_LABEL: {} },
    '@/common/auth': { usePermission: () => ({ hasRoute: () => true, hasPerm: () => true }) },
    '@/store/modules/user': { useUserStore: () => ({ profile: { id: '1' }, permissions: [] }) },
    '@/common/auth/tokenStorage': { getSessionGeneration: () => 1, onSessionGenerationChange: () => () => {} },
    'vue-router': { useRoute: () => ({ query: {} }), useRouter: () => ({}) },
    'element-plus': { ElMessage: { error: vi.fn() } },
    '@tanstack/vue-query': { useQuery: () => ({}) },
    '@/components/FilterBar/index.vue': {}, '@/components/ProTable/index.vue': {}, '@/components/UserNameText/index.vue': {},
    '@vueuse/core': { useMediaQuery: () => ref(false) }, './bulkTags': bulkTags,
  })
  page.bulk.select('100', true)
  await page.fetcher({ page: 2, page_size: 20 })
  page.bulk.select('200', true)
  page.search.keyword = '合成'
  expect([...page.bulk.selected.value]).toEqual(['100', '200'])
  page.applyFilters()
  expect(page.bulk.selected.value.size).toBe(0)
})

it('会话换代后激活列表即清批量选择（产品接线）', () => {
  let generation = 1
  const { page, lifecycle } = setupPage(source, {
    '../priority': { PRIORITY_LABELS },
    '@/api/ticket': { listTicketsApi: vi.fn(), STATUS_LABEL: {} },
    '@/common/auth': { usePermission: () => ({ hasRoute: () => true, hasPerm: () => true }) },
    '@/store/modules/user': { useUserStore: () => ({ profile: { id: '1' }, permissions: [] }) },
    '@/common/auth/tokenStorage': { getSessionGeneration: () => generation, onSessionGenerationChange: () => () => {} },
    'vue-router': { useRoute: () => ({ path: '/tickets', query: {} }), useRouter: () => ({}) },
    'element-plus': { ElMessage: { error: vi.fn() } },
    '@tanstack/vue-query': { useQuery: () => ({}) },
    '@/components/FilterBar/index.vue': {}, '@/components/ProTable/index.vue': {}, '@/components/UserNameText/index.vue': {},
    '@vueuse/core': { useMediaQuery: () => ref(false) }, './bulkTags': bulkTags,
  })
  page.bulk.select('100', true)
  expect(page.bulk.selected.value.size).toBe(1)
  generation = 2
  lifecycle.activate()
  expect(page.bulk.selected.value.size).toBe(0)
})

it('会话拆除订阅同步清批次：迟到响应不回填，旧选项不能借新会话重发，卸载退订', async () => {
  let generation = 1
  let notify: (() => void) | undefined
  const dispose = vi.fn()
  const waiting = deferred()
  const addTags = vi.fn().mockReturnValueOnce(waiting.promise).mockResolvedValue([])
  const { page, lifecycle } = setupPage(source, {
    '../priority': { PRIORITY_LABELS },
    '@/api/ticket': { listTicketsApi: vi.fn(), STATUS_LABEL: {}, addTicketTagsApi: addTags },
    '@/common/auth': { usePermission: () => ({ hasRoute: () => true, hasPerm: () => true }) },
    '@/store/modules/user': { useUserStore: () => ({ profile: { id: '1' }, permissions: [] }) },
    '@/common/auth/tokenStorage': {
      getSessionGeneration: () => generation,
      onSessionGenerationChange: (fn: () => void) => { notify = fn; return dispose },
    },
    'vue-router': { useRoute: () => ({ path: '/tickets', query: {} }), useRouter: () => ({}) },
    'element-plus': { ElMessage: { error: vi.fn() } },
    '@tanstack/vue-query': { useQuery: () => ({}) },
    '@/components/FilterBar/index.vue': {}, '@/components/ProTable/index.vue': {}, '@/components/UserNameText/index.vue': {},
    '@vueuse/core': { useMediaQuery: () => ref(false) }, './bulkTags': bulkTags,
  })
  page.bulk.select('100', true)
  page.bulkLabel.value = '合成标签'
  const run = page.bulk.start(page.bulkLabel.value)
  await Promise.resolve()
  expect(addTags.mock.calls[0]?.[0]).toEqual({ ticket_id: '100', tags: ['合成标签'] })
  generation = 2
  notify?.()
  waiting.resolve([])
  await run
  expect(page.bulk.selected.value.size).toBe(0)
  expect(page.bulk.rows.value).toEqual([])
  await page.bulk.retry()
  expect(addTags).toHaveBeenCalledTimes(1)
  expect(dispose).not.toHaveBeenCalled()
  lifecycle.unmount()
  expect(dispose).toHaveBeenCalledTimes(1)
})

it('权限失效同步清批量选择（产品接线）', () => {
  const allowTag = ref(true)
  const { page } = setupPage(source, {
    '../priority': { PRIORITY_LABELS },
    '@/api/ticket': { listTicketsApi: vi.fn(), STATUS_LABEL: {} },
    '@/common/auth': { usePermission: () => ({ hasRoute: () => allowTag.value, hasPerm: () => true }) },
    '@/store/modules/user': { useUserStore: () => ({ profile: { id: '1' }, permissions: [] }) },
    '@/common/auth/tokenStorage': { getSessionGeneration: () => 1, onSessionGenerationChange: () => () => {} },
    'vue-router': { useRoute: () => ({ path: '/tickets', query: {} }), useRouter: () => ({}) },
    'element-plus': { ElMessage: { error: vi.fn() } },
    '@tanstack/vue-query': { useQuery: () => ({}) },
    '@/components/FilterBar/index.vue': {}, '@/components/ProTable/index.vue': {}, '@/components/UserNameText/index.vue': {},
    '@vueuse/core': { useMediaQuery: () => ref(false) }, './bulkTags': bulkTags,
  })
  page.bulk.select('100', true)
  expect(page.bulk.selected.value.size).toBe(1)
  allowTag.value = false
  expect(page.bulk.selected.value.size).toBe(0)
  expect(page.bulkVisible.value).toBe(false)
})
