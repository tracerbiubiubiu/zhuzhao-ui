import * as elementPlus from 'element-plus'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { reactive } from 'vue'
import { classifySessionLoadError } from '@/router/sessionError'
import { preparePage, setupPage, renderPage, deferred, httpError, settle } from '@/test/sfcHarness'
import source from './index.vue?raw'
preparePage(source)
function setup() {
  const api = { queryIntelApi: vi.fn() }
  const message = { warning: vi.fn() }
  const user = reactive({
    profile: { id: '101', employee_no: 'synthetic-intel' } as { id: string; employee_no: string } | null,
    allowed: true,
    hasRoute: (path: string) => path === '/intel' && user.allowed,
  })
  let generation = 0
  const { page, lifecycle } = setupPage(source, {
    '@/api/intel': api, 'element-plus': { ...elementPlus, ElMessage: message },
    '@/store/modules/user': { useUserStore: () => user },
    '@/common/auth/tokenStorage': { getSessionGeneration: () => generation },
    '@/router/sessionError': { classifySessionLoadError },
    './IntelResult.vue': {},
  })
  return { page, api, user, lifecycle, nextSession: () => { generation++ } }
}
const result = (type: string, value: string) => ({ type, value, result: { synthetic: value }, stale: false, fetched_at: '2026-11-20T00:00:00Z', hit_count: 0 })
beforeEach(() => localStorage.clear())
function queryNodes(node: any): any[] {
  if (!node || typeof node !== 'object' || node.props?.name === 'history') return []
  const children = Array.isArray(node.children) ? node.children : node.children?.default?.() ?? []
  return [node, ...children.flatMap(queryNodes)]
}
describe('情报查询与历史会话', () => {
  it.each([null, false, 0, '', {}, []])('合法 JSON %j 成功后展示结果，不回到未查询引导', async payload => {
    const { page, api } = setup()
    page.value.value = '192.0.2.1'
    page.resultView.value = 'raw'
    api.queryIntelApi.mockResolvedValueOnce({ ...result('ip', '192.0.2.1'), result: payload })
    await page.query()
    const nodes = queryNodes(renderPage(source, page))
    expect(nodes.find(node => node.type === 'pre')?.children).toBe(JSON.stringify(payload, null, 2))
    expect(nodes.some(node => node.props?.description === '输入查询值开始')).toBe(false)
    expect(page.history.value).toHaveLength(1)
  })
  it('同一查询刷新失败保留原结果和时间，且不追加成功历史', async () => {
    const { page, api } = setup()
    page.value.value = '192.0.2.1'
    page.resultView.value = 'raw'
    api.queryIntelApi.mockResolvedValueOnce({ ...result('ip', '192.0.2.1'), stale: true }).mockRejectedValueOnce(httpError(503, '上游暂不可用'))
    await page.query()
    const nodes = queryNodes(renderPage(source, page))
    const cacheTag = nodes.find(node => node.type === elementPlus.ElTag && node.props?.type === 'warning')
    const text = cacheTag?.children?.default?.().map((node: any) => node.children).join('') ?? ''
    expect(text).toMatch(/过期缓存|陈旧缓存/)
    expect(text).not.toContain('配额耗尽')
    expect(page.queryError.value).toBe('')
    const observed = page.queriedAt.value
    await page.query()
    expect(page.queryError.value).toContain('上游暂不可用')
    const staleNodes = queryNodes(renderPage(source, page))
    expect(staleNodes.find(node => node.type === 'pre')?.children).toBe(JSON.stringify({ synthetic: '192.0.2.1' }, null, 2))
    expect(staleNodes.some(node => String(node.children).includes('仍显示上次结果'))).toBe(true)
    expect(page.queriedAt.value).toBe(observed)
    expect(page.history.value).toHaveLength(1)
    page.rerun({ type: 'ip', value: '192.0.2.1' })
    expect(page.queryError.value).toContain('上游暂不可用')
  })
  it('首查或切换查询后失败不显示成功空态或上一个查询结果', async () => {
    const { page, api } = setup()
    page.value.value = '192.0.2.1'
    page.resultView.value = 'raw'
    api.queryIntelApi.mockRejectedValueOnce(httpError(503, '服务不可用'))
      .mockResolvedValueOnce(result('ip', '192.0.2.1'))
      .mockRejectedValueOnce(httpError(503, '服务不可用'))
    await page.query()
    let nodes = queryNodes(renderPage(source, page))
    expect(nodes.some(node => node.type === 'pre' || node.props?.description === '输入查询值开始')).toBe(false)
    expect(page.queryError.value).toContain('服务不可用')
    await page.query()
    page.value.value = '192.0.2.2'
    await page.query()
    nodes = queryNodes(renderPage(source, page))
    expect(nodes.some(node => node.type === 'pre')).toBe(false)
    expect(page.history.value).toHaveLength(1)
  })
  it('历史和查询区并存，回填只修改表单并使不同查询的迟到结果失效', async () => {
    const { page, api } = setup()
    const nodes = queryNodes(renderPage(source, page))
    expect(nodes.some(node => node.type === 'aside' && node.props?.['aria-labelledby'])).toBe(true)
    expect(nodes.some(node => node.type === 'section' && node.props?.['aria-labelledby'])).toBe(true)
    expect(nodes.some(node => node.props?.['aria-controls'] === 'intel-history-panel')).toBe(true)
    const focus = vi.fn()
    page.queryInput.value = { focus }
    const old = deferred()
    api.queryIntelApi.mockReturnValueOnce(old.promise)
    page.value.value = '192.0.2.1'
    const querying = page.query()
    page.rerun({ type: 'domain', value: 'synthetic.invalid' })
    expect(api.queryIntelApi).toHaveBeenCalledTimes(1)
    old.resolve(result('ip', '192.0.2.1'))
    await querying
    expect(page.hasResult.value).toBe(false)
    expect(focus).toHaveBeenCalledOnce()
    expect(page.intelType.value).toBe('domain')
    expect(page.value.value).toBe('synthetic.invalid')
    api.queryIntelApi.mockResolvedValueOnce(result('domain', 'synthetic.invalid'))
    await page.query()
    expect(api.queryIntelApi).toHaveBeenCalledWith('domain', 'synthetic.invalid')
  })
  it('换账号立即载入各自本机历史，旧查询不得显示或写入新账号', async () => {
    const { page, api, user, nextSession } = setup()
    const entry = (value: string) => ({ type: 'ip', value, ts: 1, stale: false, hit_count: 0 })
    localStorage.setItem('intel-history:synthetic-other', JSON.stringify([entry('192.0.2.2')]))
    api.queryIntelApi.mockResolvedValueOnce(result('ip', '192.0.2.1'))
    page.value.value = '192.0.2.1'
    await page.query()
    const old = deferred()
    api.queryIntelApi.mockReturnValueOnce(old.promise)
    const pending = page.query()
    nextSession()
    user.profile = { id: '102', employee_no: 'synthetic-other' }
    expect(page.history.value).toEqual([entry('192.0.2.2')])
    expect(page.value.value).toBe('')
    expect(page.hasResult.value).toBe(false)
    old.resolve(result('ip', '192.0.2.1'))
    await pending
    expect(page.history.value).toEqual([entry('192.0.2.2')])
    expect(JSON.parse(localStorage.getItem('intel-history:synthetic-other')!)).toEqual([entry('192.0.2.2')])
  })
  it('撤销页面权限后清除结果和历史，待返回请求及后续查询均不写入', async () => {
    const { page, api, user } = setup()
    api.queryIntelApi.mockResolvedValueOnce(result('ip', '192.0.2.1'))
    page.value.value = '192.0.2.1'
    await page.query()
    const old = deferred()
    api.queryIntelApi.mockReturnValueOnce(old.promise)
    const pending = page.query()
    user.allowed = false
    expect(page.history.value).toEqual([])
    expect(page.hasResult.value).toBe(false)
    old.resolve(result('ip', '192.0.2.1'))
    await pending
    await page.query()
    expect(api.queryIntelApi).toHaveBeenCalledTimes(2)
    expect(JSON.parse(localStorage.getItem('intel-history:synthetic-intel')!)).toHaveLength(1)
  })
  it('令牌刷新暂时失败仍保留同一查询结果，并允许原查询恢复', async () => {
    const { page, api } = setup()
    const data = result('ip', '192.0.2.1')
    api.queryIntelApi.mockResolvedValueOnce(data)
      .mockRejectedValueOnce({ ...httpError(401, '会话暂时不可用'), __sessionTransient: true })
      .mockResolvedValueOnce(data)
    page.value.value = '192.0.2.1'
    await page.query()
    const observed = page.queriedAt.value
    await page.query()
    expect(page.hasResult.value).toBe(true)
    expect(page.queriedAt.value).toBe(observed)
    expect(page.history.value).toHaveLength(1)
    await page.query()
    expect(page.history.value).toHaveLength(2)
    expect(page.queryError.value).toBe('')
  })
  it('服务端拒绝查看时清除上次结果及本机历史在内存中的副本', async () => {
    const { page, api } = setup()
    api.queryIntelApi.mockResolvedValueOnce(result('ip', '192.0.2.1'))
      .mockRejectedValueOnce(httpError(403))
    page.value.value = '192.0.2.1'
    await page.query()
    await page.query()
    expect(page.hasResult.value).toBe(false)
    expect(page.history.value).toEqual([])
    expect(page.queryError.value).toContain('无权查看')
    expect(JSON.parse(localStorage.getItem('intel-history:synthetic-intel')!)).toHaveLength(1)
  })
  it('查询中编辑类型不改变结果标题和历史归属', async () => {
    const { page, api } = setup()
    const pending = deferred()
    api.queryIntelApi.mockReturnValueOnce(pending.promise)
    page.intelType.value = 'domain'
    page.value.value = 'first.invalid'
    const p = page.query()
    page.intelType.value = 'ip'
    page.value.value = '192.0.2.1'
    pending.resolve(result('domain', 'first.invalid'))
    await p
    expect(page.lastType?.value).toBe('domain')
    expect(page.lastValue.value).toBe('first.invalid')
    expect(page.history.value[0]).toMatchObject({ type: 'domain', value: 'first.invalid' })
  })
  it.each([true, false])('多次显式查询只接受最新结果，旧 success=%s 不结束 loading', async success => {
    const { page, api } = setup()
    const old = deferred(), next = deferred()
    api.queryIntelApi.mockReturnValueOnce(old.promise).mockReturnValueOnce(next.promise)
    page.value.value = '192.0.2.1'
    const p = page.query()
    page.value.value = '192.0.2.2'
    const q = page.query()
    if (success) old.resolve(result('ip', '192.0.2.1'))
    else old.reject(new Error('network'))
    await p
    expect(page.result.value).toBe(null)
    expect(page.loading.value).toBe(true)
    next.resolve(result('ip', '192.0.2.2'))
    await q
    expect(page.lastValue.value).toBe('192.0.2.2')
    expect(page.result.value).toEqual({ synthetic: '192.0.2.2' })
    await settle()
  })
})
