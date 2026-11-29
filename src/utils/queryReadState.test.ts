/**
 * 菜单读共享守卫回归（第 18 项续修）——真实 QueryClient/Observer/fetchQuery 语义。
 * 核心事实（m265 复验）：全局 retry:1 下，首次明确 403/终态 401 会被自动重试的 503
 * 翻案——旧树与共享缓存继续存在。守卫要求：任一尝试明确拒绝即清该查询键缓存，
 * 暂态 503/续期抖动不得回填；纯暂态仍保留同身份快照与原 dataUpdatedAt。
 */
import { QueryClient, QueryObserver } from '@tanstack/vue-query'
import { computed, effectScope, ref, shallowRef } from 'vue'
import { describe, expect, it, vi } from 'vitest'
import {
  deniedGuardedQueryFn,
  readDeniedStopsRetry,
  useQueryReadState,
} from './queryReadState'
import { httpError, preparePage, setupPage, settle } from '@/test/sfcHarness'
import * as queryReadState from '@/utils/queryReadState'
import menuSource from '../views/system/menu/index.vue?raw'

const KEY = ['system', 'menus'] as const
const NEIGHBOR = ['system', 'menus', 'other-scope'] as const
const OLD_TREE = [{ id: 1, name: '旧树', menu_type: 1, code: 'old', children: [] }]
const NEW_TREE = [{ id: 2, name: '新树', menu_type: 1, code: 'new', children: [] }]

const denied403 = () => { throw httpError(403) }
const transient503 = () => { throw httpError(503, '暂时故障') }
const terminal401 = () => { throw httpError(401, '登录已过期') }
const transient401 = () => { throw { response: { status: 401, data: { message: '续期抖动' } }, __sessionTransient: true } }
const sessionChanged = () => { throw Object.assign(new Error('session changed'), { name: 'SessionChangedError' }) }

/** 与页面调用点同口径的真实 observer 挂载（守卫 queryFn + 拒绝不重试）。 */
function mountObserver(client: QueryClient, read: () => Promise<typeof OLD_TREE>) {
  const observer = new QueryObserver(client, {
    queryKey: [...KEY],
    queryFn: deniedGuardedQueryFn(client, [...KEY], read),
    retry: readDeniedStopsRetry(),
    enabled: false,
  })
  const latest = shallowRef(observer.getCurrentResult())
  const unsubscribe = observer.subscribe(result => { latest.value = result })
  const scope = effectScope()
  const state = scope.run(() => useQueryReadState({
    data: computed(() => latest.value.data),
    dataUpdatedAt: computed(() => latest.value.dataUpdatedAt),
    error: computed(() => latest.value.error),
  }, client, [...KEY]))!
  return {
    client, state, observer,
    fetch: () => observer.refetch(),
    unmount() { scope.stop(); unsubscribe() },
  }
}

function freshClient() {
  // 全局口径：普通错误 retry:1（src/plugins/vueQuery/index.ts），此处如实模拟。
  const client = new QueryClient({ defaultOptions: { queries: { retry: 1 } } })
  client.setQueryData([...NEIGHBOR], ['邻键数据'])
  return client
}

describe('菜单读拒绝守卫（助手层：真实 vue-query 语义）', () => {
  it('首次明确 403 不被自动重试的 503 翻案：即清共享缓存并终态无权', async () => {
    const client = freshClient()
    client.setQueryData([...KEY], OLD_TREE)
    const t0 = client.getQueryState([...KEY])!.dataUpdatedAt
    const calls: string[] = []
    const next: Array<() => void> = [denied403, transient503]
    const h = mountObserver(client, async () => {
      const step = next.shift() ?? transient503
      calls.push(step.name || 'step')
      step()
      return OLD_TREE
    })
    try {
      await h.fetch()
      // 请求顺序：403 即终态，不再有第二次尝试（旧头为 ['denied403','transient503'] 且旧树保留）。
      expect(calls).toEqual(['denied403'])
      expect(client.getQueryData([...KEY])).toBeUndefined()
      expect(client.getQueryData([...NEIGHBOR])).toEqual(['邻键数据'])
      expect(h.state.hasSnapshot.value).toBe(false)
      expect(h.state.rows.value).toEqual([])
      expect(h.state.error.value).toContain('无权查看')
      // 撤权清理丢弃旧快照连同其成功时间（暂态保留路径才保持 t0，见纯 503 用例）。
      expect(client.getQueryState([...KEY])!.dataUpdatedAt).toBe(0)
      expect(t0).toBeGreaterThan(0)
    } finally { h.unmount(); client.clear() }
  })

  it.each([denied403, transient503])('403 清缓存后收到后续 %s 也无快照可回填', async tail => {
    const client = freshClient()
    client.setQueryData([...KEY], OLD_TREE)
    const calls: string[] = []
    const h = mountObserver(client, async () => {
      calls.push('x')
      if (calls.length === 1) denied403()
      tail()
      return OLD_TREE
    })
    try {
      await h.fetch()
      expect(client.getQueryData([...KEY])).toBeUndefined()
      expect(h.state.rows.value).toEqual([])
      expect(h.state.hasSnapshot.value).toBe(false)
    } finally { h.unmount(); client.clear() }
  })

  it('终态 401 同口径：首认即清，续期抖动的 503 不回填', async () => {
    const client = freshClient()
    client.setQueryData([...KEY], OLD_TREE)
    const calls: string[] = []
    const next: Array<() => void> = [terminal401, transient503]
    const h = mountObserver(client, async () => {
      const step = next.shift() ?? transient503
      calls.push('x')
      step()
      return OLD_TREE
    })
    try {
      await h.fetch()
      expect(calls).toEqual(['x'])
      expect(client.getQueryData([...KEY])).toBeUndefined()
      expect(h.state.rows.value).toEqual([])
      expect(h.state.error.value).toContain('登录已过期')
    } finally { h.unmount(); client.clear() }
  })

  it('纯 503 暂态保留同身份快照与原 dataUpdatedAt', async () => {
    const client = freshClient()
    client.setQueryData([...KEY], OLD_TREE)
    const t0 = client.getQueryState([...KEY])!.dataUpdatedAt
    const h = mountObserver(client, transient503)
    try {
      await h.fetch()
      expect(client.getQueryData([...KEY])).toEqual(OLD_TREE)
      expect(h.state.hasSnapshot.value).toBe(true)
      expect(h.state.rows.value).toEqual(OLD_TREE)
      expect(h.state.error.value).toContain('刷新失败')
      expect(h.state.error.value).toContain('暂时故障')
      expect(client.getQueryState([...KEY])!.dataUpdatedAt).toBe(t0)
    } finally { h.unmount(); client.clear() }
  })

  it('__sessionTransient 401 走暂态保留路径', async () => {
    const client = freshClient()
    client.setQueryData([...KEY], OLD_TREE)
    const h = mountObserver(client, transient401)
    try {
      await h.fetch()
      expect(client.getQueryData([...KEY])).toEqual(OLD_TREE)
      expect(h.state.hasSnapshot.value).toBe(true)
      expect(h.state.rows.value).toEqual(OLD_TREE)
      expect(h.state.error.value).toContain('刷新失败')
      expect(h.state.error.value).toContain('续期抖动')
    } finally { h.unmount(); client.clear() }
  })

  it('旧身份迟到（SessionChangedError）不清当前新快照、不写回旧响应', async () => {
    const client = freshClient()
    client.setQueryData([...KEY], NEW_TREE)
    const t0 = client.getQueryState([...KEY])!.dataUpdatedAt
    const h = mountObserver(client, sessionChanged)
    try {
      await h.fetch()
      // 请求层按会话代次把旧身份回包改写为 SessionChangedError（成功/失败两路同查），
      // 守卫不把它当拒绝——当前身份的新快照与时间原样保留。
      expect(client.getQueryData([...KEY])).toEqual(NEW_TREE)
      expect(h.state.hasSnapshot.value).toBe(true)
      expect(h.state.rows.value).toEqual(NEW_TREE)
      expect(client.getQueryState([...KEY])!.dataUpdatedAt).toBe(t0)
    } finally { h.unmount(); client.clear() }
  })

  it('授权恢复仅显真实新回读：403 清后新成功才重挂快照', async () => {
    const client = freshClient()
    client.setQueryData([...KEY], OLD_TREE)
    let read: () => Promise<typeof OLD_TREE> = denied403
    const h = mountObserver(client, () => read())
    try {
      await h.fetch()
      expect(client.getQueryData([...KEY])).toBeUndefined()
      read = async () => NEW_TREE
      await h.fetch()
      expect(client.getQueryData([...KEY])).toEqual(NEW_TREE)
      expect(h.state.rows.value).toEqual(NEW_TREE)
      expect(h.state.error.value).toBe('')
      expect(client.getQueryState([...KEY])!.dataUpdatedAt).toBeGreaterThan(0)
    } finally { h.unmount(); client.clear() }
  })

  it('角色页显式 fetchQuery 同口径：403 拒绝并清缓存，成功方为合法新回读', async () => {
    const client = freshClient()
    client.setQueryData([...KEY], OLD_TREE)
    let read: () => Promise<typeof OLD_TREE> = denied403
    const options = {
      queryKey: [...KEY],
      queryFn: deniedGuardedQueryFn(client, [...KEY], () => read()),
      staleTime: 0,
      retry: readDeniedStopsRetry(),
    }
    await expect(client.fetchQuery(options)).rejects.toMatchObject({ response: { status: 403 } })
    expect(client.getQueryData([...KEY])).toBeUndefined()
    read = async () => NEW_TREE
    await expect(client.fetchQuery(options)).resolves.toEqual(NEW_TREE)
    expect(client.getQueryData([...KEY])).toEqual(NEW_TREE)
  })

  // 同会话同键旧请求不得破坏新成功：发起时记下确切 Query 引用并消费其 signal，
  // 仅当原 Query 仍为键下该对象、该次 signal 未取消且错误为明确拒绝时才清理。
  it.each(['cancelQueries', 'removeQueries'] as const)('%s 使旧读取失效后，新成功不被放行的旧 403 清除', async mode => {
    const client = freshClient()
    let releaseOld!: (error: unknown) => void
    const oldGate = new Promise<never>((_, reject) => { releaseOld = reject })
    const staleOptions = {
      queryKey: [...KEY],
      queryFn: deniedGuardedQueryFn(client, [...KEY], () => oldGate),
      staleTime: 0,
      retry: readDeniedStopsRetry(),
    }
    const stale = client.fetchQuery(staleOptions).catch(error => error)
    if (mode === 'cancelQueries') await client.cancelQueries({ queryKey: [...KEY], exact: true })
    else client.removeQueries({ queryKey: [...KEY], exact: true })
    await client.fetchQuery({
      queryKey: [...KEY],
      queryFn: deniedGuardedQueryFn(client, [...KEY], async () => NEW_TREE),
      staleTime: 0,
      retry: readDeniedStopsRetry(),
    })
    expect(client.getQueryData([...KEY])).toEqual(NEW_TREE)
    // 放行旧 403——取消/移除后的旧请求不得清掉新接受的成功快照
    releaseOld(Object.assign(new Error('旧合成拒绝响应'), { response: { status: 403 } }))
    await stale
    await settle()
    expect(client.getQueryData([...KEY])).toEqual(NEW_TREE)
    client.clear()
  })
})

// ─── 页面层：真实 SFC setup（sfcHarness），合成查询对象驱动 ───
const components = Object.fromEntries(['ElAlert', 'ElButton', 'ElCard', 'ElTree', 'ElTag'].map(n => [n, { name: n }]))

function pageHarness() {
  const target = { data: ref<any>(undefined), dataUpdatedAt: ref(0), error: ref<any>(null), isLoading: ref(false), isFetching: ref(false), refetch: vi.fn() }
  const other = { data: ref<any>(['邻键数据']), dataUpdatedAt: ref(123), error: ref<any>(null) }
  const clearStates: Array<Record<string, unknown>> = []
  const client = {
    getQueryCache: () => ({
      find: (input: { queryKey: string[] }) => {
        const q = input.queryKey[1] === 'menus' ? target : other
        return {
          state: { data: q.data.value, dataUpdatedAt: q.dataUpdatedAt.value, error: q.error.value },
          setState(patch: Record<string, unknown>) {
            if (patch.data === undefined && patch.dataUpdatedAt === 0) clearStates.push({ ...patch })
            if ('data' in patch) q.data.value = patch.data
            if ('dataUpdatedAt' in patch) q.dataUpdatedAt.value = patch.dataUpdatedAt as number
          },
        }
      },
    }),
  }
  const { page, lifecycle } = setupPage(menuSource, {
    'element-plus': components,
    'vue-router': { useRouter: () => ({ push: vi.fn() }) },
    '@tanstack/vue-query': {
      useQuery: ({ queryKey }: { queryKey: string[] }) => (queryKey[1] === 'menus' ? target : other),
      useQueryClient: () => client,
    },
    '@/utils/queryReadState': queryReadState,
    '@/api/system/menu': { getMenuTreeApi: vi.fn() },
  })
  lifecycle.mount()
  return { page, target, other, clearStates }
}

describe('菜单页读态（页面层：真实 SFC setup + 合成查询）', () => {
  it('首次 403 后 UI 与共享缓存及时清除，授权恢复仅显新回读', async () => {
    const { page, target, clearStates } = pageHarness()
    target.data.value = OLD_TREE
    target.dataUpdatedAt.value = 1700000000000
    await settle()
    expect(page.menuRead.rows.value).toEqual(OLD_TREE)
    target.error.value = httpError(403)
    await settle()
    expect(page.menuRead.hasSnapshot.value).toBe(false)
    expect(page.menuRead.rows.value).toEqual([])
    expect(page.menuRead.error.value).toContain('无权查看')
    expect(clearStates).toEqual([{ data: undefined, dataUpdatedAt: 0 }])
    // 授权恢复：新的成功回读才重挂快照
    target.error.value = null
    target.data.value = NEW_TREE
    target.dataUpdatedAt.value = 1700000001000
    await settle()
    expect(page.menuRead.rows.value).toEqual(NEW_TREE)
    expect(page.menuRead.error.value).toBe('')
  })

  it('纯 503 保留同身份旧树与原成功时间', async () => {
    const { page, target } = pageHarness()
    target.data.value = OLD_TREE
    target.dataUpdatedAt.value = 1700000000000
    target.error.value = httpError(503, '菜单服务暂不可用')
    await settle()
    expect(page.menuRead.hasSnapshot.value).toBe(true)
    expect(page.menuRead.rows.value).toEqual(OLD_TREE)
    expect(page.menuRead.error.value).toContain('刷新失败')
    expect(page.menuRead.error.value).toContain('上次更新')
  })
})

preparePage(menuSource)
