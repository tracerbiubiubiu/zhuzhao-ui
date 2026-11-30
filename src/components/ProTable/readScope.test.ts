import { reactive } from 'vue'
import { expect, it, vi } from 'vitest'
import { useCrud } from '@vea/hooks'
import { deferred, findNode, httpError, preparePage, renderPage, setupPage } from '@/test/sfcHarness'
import source from './index.vue?raw'

preparePage(source)

it('新读取范围在成功之前分别显示未读取和读取中，不虚报空结果', async () => {
  const table = {}
  const pending = deferred<{ list: object[]; total: number }>()
  const fetcher = vi.fn().mockResolvedValueOnce({ list: [], total: 0 }).mockReturnValueOnce(pending.promise)
  const props = reactive({ columns: [], immediate: false, initialPageSize: 20, readScope: 'initial', fetcher })
  const { page } = setupPage(source, {
    'element-plus': { ElTable: table, ElPagination: {}, ElAlert: {}, ElButton: {} },
    '@vea/hooks': { useCrud, useTableFit() {} },
    './Tools.vue': {},
  }, props)
  page.$slots = {}
  const emptyText = () => findNode(renderPage(source, page, props), node => node.type === table).props['empty-text']

  await page.actions.refresh()
  expect(emptyText()).toBeUndefined()
  props.readScope = 'changed'
  expect(emptyText()).toBe('尚未读取')
  expect(fetcher).toHaveBeenCalledTimes(1)

  const reading = page.actions.refresh()
  expect(emptyText()).toBe('正在读取…')
  pending.resolve({ list: [], total: 0 })
  await reading
  expect(emptyText()).toBeUndefined()
  expect(fetcher).toHaveBeenCalledTimes(2)
})

it('读取范围切换遇 503：不呈现上一条件数据、不冒充空态，重试只用当前条件', async () => {
  const table = {}
  const rows = [{ id: 'a' }, { id: 'b' }]
  const failed = deferred<{ list: object[]; total: number }>()
  const fetcher = vi.fn().mockResolvedValueOnce({ list: rows, total: 2 }).mockReturnValueOnce(failed.promise)
    .mockResolvedValueOnce({ list: [{ id: 'c' }], total: 1 })
  const props = reactive({ columns: [], immediate: false, initialPageSize: 20, readScope: 'initial', fetcher })
  const { page } = setupPage(source, {
    'element-plus': { ElTable: table, ElPagination: {}, ElAlert: {}, ElButton: {} },
    '@vea/hooks': { useCrud, useTableFit() {} },
    './Tools.vue': {},
  }, props)
  page.$slots = {}
  await page.actions.refresh()

  props.readScope = 'changed'
  const broken = page.actions.refresh().catch(() => undefined)
  failed.reject(httpError(503, '合成维护窗口'))
  await broken
  await Promise.resolve()

  const rendered = renderPage(source, page, props)
  // 错误显形为可重试的读取失败提示，而不是空态文案
  expect(findNode(rendered, node => node.type === table).props['empty-text']).toBe('读取失败')
  // 上一条件的数据不得跨范围呈现；无当前范围成功读数时分页一并隐藏（total 不可知）
  expect(findNode(rendered, node => node.type === table).props.data).toEqual([])
  const alert = findNode(rendered, node => node.type === page.ElAlert)
  expect(alert).toBeDefined()
  expect(alert.props.title).toContain('合成维护窗口')
  expect(findNode(rendered, node => node.type === page.ElPagination)).toBeUndefined()
  expect(fetcher).toHaveBeenCalledTimes(2)
  expect(fetcher.mock.calls[1][0]).toMatchObject({ page: 1, page_size: 20 })

  await page.actions.refresh().catch(() => undefined)
  expect(fetcher).toHaveBeenCalledTimes(3)
  expect(fetcher.mock.calls[2][0]).toMatchObject({ page: 1, page_size: 20 })
  expect(findNode(renderPage(source, page, props), node => node.type === table).props.data).toEqual([{ id: 'c' }])
})

it('未提供读取范围时保持默认接线：数据、总数与分页直通', async () => {
  const table = {}
  const rows = [{ id: 'a' }]
  const fetcher = vi.fn().mockResolvedValue({ list: rows, total: 37 })
  const props = reactive({ columns: [], immediate: false, fetcher })
  const { page } = setupPage(source, {
    'element-plus': { ElTable: table, ElPagination: {}, ElAlert: {}, ElButton: {} },
    '@vea/hooks': { useCrud, useTableFit() {} },
    './Tools.vue': {},
  }, props)
  page.$slots = {}
  await page.actions.refresh()
  const rendered = renderPage(source, page, props)
  expect(findNode(rendered, node => node.type === table).props['empty-text']).toBeUndefined()
  expect(page.state.items.value).toEqual(rows)
  expect(page.state.total.value).toBe(37)
})
