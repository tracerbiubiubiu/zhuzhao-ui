import { describe, expect, it, vi } from 'vitest'
import { proxyRefs, reactive } from 'vue'
import * as elementPlus from 'element-plus'
import { deferred, httpError, preparePage, renderPage, settle, setupPage } from '@/test/sfcHarness'
import source from './index.vue?raw'

preparePage(source)

const STALE = '设置已被并发修改，请刷新后重试'
const K1 = 'storage.max_upload_bytes'
const K2 = 'storage.max_presign_batch'
const KM = 'storage.allowed_mime_types'

/** 合成 KV/config 行（catalog 键名固定、值全合成） */
function row(key: string, value: unknown, overrides: Record<string, unknown> = {}) {
  return {
    key, value, source: 'kv', min_editor_tier: 'superadmin', description: '合成设置项',
    default_value: key === K1 ? 10485760 : key === KM ? ['image/png', 'image/jpeg'] : 20,
    ...overrides,
  } as Record<string, unknown>
}

function setup(opts: { readonly?: boolean } = {}) {
  let generation = 1
  const generationListeners: Array<() => void> = []
  const get = vi.fn(), post = vi.fn()
  const messages = { info: vi.fn(), error: vi.fn(), success: vi.fn(), warning: vi.fn() }
  const confirm = vi.fn().mockResolvedValue('confirm')
  const store = reactive({
    permissions: opts.readonly ? [] : ['button:system:setting:update'],
    // 与真实 store 同口径：裸码按按钮码拼 button: 前缀（store/modules/user matchesCode）
    hasPermission(code: string) {
      return this.permissions.includes(code.startsWith('button:') || code.startsWith('route:') ? code : `button:${code}`)
    },
  })
  const { page: rawPage, lifecycle } = setupPage(source, {
    'element-plus': { ...elementPlus, ElMessage: messages, ElMessageBox: { confirm } },
    '@vea/request': { get, post },
    '@/store/modules/user': { useUserStoreWithOut: () => store },
    '@/common/auth/tokenStorage': {
      getSessionGeneration: () => generation,
      onSessionGenerationChange: (listener: () => void) => {
        generationListeners.push(listener)
        return () => {
          const i = generationListeners.indexOf(listener)
          if (i >= 0) generationListeners.splice(i, 1)
        }
      },
    },
    '@iconify/vue/offline': { Icon: { name: 'Icon' } },
  })
  return {
    page: proxyRefs(rawPage), lifecycle, get, post, messages, confirm,
    // 会话代次变更：沿 tokenStorage bumpSessionGeneration 口径（自增+广播订阅者）
    switchSession: () => { generation++; [...generationListeners].forEach((notify) => notify()) },
    revoke: () => { store.permissions = [] },
  }
}

async function mountWith(lifecycle: any, get: ReturnType<typeof vi.fn>, rows: Array<Record<string, unknown>>) {
  get.mockResolvedValueOnce(rows)
  lifecycle.mount()
  await settle()
}

/** 真模板渲染：深入默认槽收集行内结果标记（冲突/校验错/待刷新显式区分） */
function collect(node: unknown, visit: (n: any) => void) {
  const n = node as any
  if (!n || typeof n !== 'object') return
  visit(n)
  const children = n.children
  if (Array.isArray(children)) children.forEach((c: unknown) => collect(c, visit))
  else if (children && typeof children === 'object' && typeof (children as any).default === 'function') {
    const content = (children as any).default()
    if (Array.isArray(content)) content.forEach((c: unknown) => collect(c, visit))
    else collect(content, visit)
  }
}

function findInPage(page: unknown, predicate: (n: any) => boolean) {
  let found: any
  collect(renderPage(source, page), (n) => { if (!found && predicate(n)) found = n })
  return found
}

function rowNodes(page: unknown, key: string) {
  const item = findInPage(page, (n) => n.type?.name === 'ElFormItem' && n.key === key)
  const out: any[] = []
  if (item) collect({ children: item.children.default() }, (n) => out.push(n))
  return out
}

const marker = (page: unknown, key: string, testid: string) =>
  rowNodes(page, key).some((n) => n.props?.['data-testid'] === testid)

/** VNode 实际渲染文本（含纯字符串 children 与组件默认槽） */
function textOf(node: unknown): string {
  const parts: string[] = []
  const gather = (n: unknown) => {
    if (typeof n === 'string') { parts.push(n); return }
    const v = n as any
    if (!v || typeof v !== 'object') return
    const children = v.children
    if (typeof children === 'string') parts.push(children)
    else if (Array.isArray(children)) children.forEach((c) => gather(c))
    else if (children && typeof children === 'object' && typeof (children as any).default === 'function') {
      const content = (children as any).default()
      if (Array.isArray(content)) content.forEach((c) => gather(c))
      else gather(content)
    }
  }
  gather(node)
  return parts.join('')
}

/** 行内结果文案（setting-outcome-message 的实际渲染文本） */
const outcomeText = (page: unknown, key: string) => {
  const node = rowNodes(page, key).find((n) => n.props?.['data-testid'] === 'setting-outcome-message')
  return node ? textOf(node) : ''
}

/** 行内显式动作按钮文本（刷新/保留我的修改） */
const resolveText = (page: unknown, key: string) => {
  const node = rowNodes(page, key).find((n) => n.props?.['data-testid'] === 'setting-resolve')
  return node ? textOf(node) : ''
}

/** 行内输入控件当前草稿值（真实 v-model 绑定） */
const draftInput = (page: unknown, key: string) => {
  const node = rowNodes(page, key).find((n) => n.type?.name === 'ElInputNumber' && n.props?.['data-testid'] === `setting-input-${key}`)
  return node?.props?.modelValue
}

const findSetting = (page: any, key: string) =>
  (page.settings as Array<Record<string, unknown>>).find((r) => r.key === key)!

describe('设置页逐键写会话（expected_version 乐观锁）', () => {
  it('Settings_UpdateSendsExpectedVersion：KV 键按用户所见版本提交 expected_version，无版本键不传该参数', async () => {
    const { page, lifecycle, get, post } = setup()
    await mountWith(lifecycle, get, [
      row(K1, 1048576, { version: 3 }),
      row(K2, 50, { version: 7 }),
      row(KM, ['image/png', 'image/jpeg'], { source: 'config' }),
    ])
    page.drafts[K1].num = 2097152
    page.drafts[K2].num = 60
    page.drafts[KM].mime = ['image/png']
    post.mockResolvedValue(undefined)
    get.mockResolvedValueOnce([
      row(K1, 2097152, { version: 4 }),
      row(K2, 60, { version: 8 }),
      row(KM, ['image/png'], { version: 1 }),
    ])
    await page.saveDirty()
    expect(post).toHaveBeenCalledTimes(3)
    expect(post.mock.calls[0]).toEqual([
      '/api/v1/system/settings/update',
      { key: K1, value: 2097152, expected_version: 3 },
    ])
    expect(post.mock.calls[1]).toEqual([
      '/api/v1/system/settings/update',
      { key: K2, value: 60, expected_version: 7 },
    ])
    expect(post.mock.calls[2][1]).toEqual({ key: KM, value: ['image/png'] })
    expect(post.mock.calls[2][1]).not.toHaveProperty('expected_version')
    // 成功基线=服务端真实回读（值与版本）
    expect(findSetting(page, K1).version).toBe(4)
    expect(findSetting(page, K2).version).toBe(8)
    expect(page.drafts[K1].num).toBe(2097152)
  })

  it('Settings_PartialSaveRetainsFailedDraft：两键同批，先写方改过首键时过期 400 留草稿见对方新值，次键 200 回读，冲突不自动重试', async () => {
    const { page, lifecycle, get, post } = setup()
    // 两管理员 A/B 同读两 KV：B（本页）所见基线
    await mountWith(lifecycle, get, [
      row(K1, 1048576, { version: 3 }),
      row(K2, 50, { version: 7 }),
    ])
    page.drafts[K1].num = 2097152
    page.drafts[K2].num = 60
    // A 先写了 K1；B 点正式保存：K1 过期 400、K2 200
    post.mockRejectedValueOnce(httpError(400, STALE)).mockResolvedValueOnce(undefined)
    get.mockResolvedValueOnce([
      row(K1, 8388608, { version: 4 }),
      row(K2, 60, { version: 8 }),
    ])
    await page.saveDirty()
    await settle()
    expect(post).toHaveBeenCalledTimes(2) // K1 400 不阻断 K2
    expect(post.mock.calls[0][1].expected_version).toBe(3)
    expect(post.mock.calls[1][1].expected_version).toBe(7)
    // K2 成功基线=服务端回读（值与版本）
    expect(findSetting(page, K2).version).toBe(8)
    expect(findSetting(page, K2).value).toBe(60)
    // K1：草稿保留 + 对方新值成为可见基线 + 行内冲突标记（区别于普通校验错）
    expect(page.drafts[K1].num).toBe(2097152)
    expect(findSetting(page, K1).value).toBe(8388608)
    expect(findSetting(page, K1).version).toBe(4)
    expect(marker(page, K1, 'setting-conflict')).toBe(true)
    expect(marker(page, K1, 'setting-error')).toBe(false)
    // 本批行内汇总真实渲染（非 toast）：1 项版本冲突（键1标题）+ 1 项已保存（键2标题）
    const summary = findInPage(page, (n) => n.props?.['data-testid'] === 'setting-batch-summary')
    expect(summary).toBeDefined()
    expect(textOf(summary)).toContain('版本冲突 1 项')
    expect(textOf(summary)).toContain('单文件大小上限')
    expect(textOf(summary)).toContain('已保存 1 项')
    expect(textOf(summary)).toContain('单次批量上传数上限')
    // 行内同时可见：当前服务端 8MiB（本次 GET 实际行的值）与旧稿 2MiB
    expect(outcomeText(page, K1)).toContain('8 MB')
    expect(draftInput(page, K1)).toBe(2097152)
    expect(resolveText(page, K1)).toContain('保留我的修改')
    // 不自动重试：再点保存不发送冲突键
    post.mockClear()
    get.mockClear()
    await page.saveDirty()
    expect(post).not.toHaveBeenCalled()
    expect(get).not.toHaveBeenCalled()
    // 显式采纳新基线后，才允许就原草稿以新版本重提
    page.resolveRow(K1)
    await settle()
    post.mockResolvedValueOnce(undefined)
    get.mockResolvedValueOnce([row(K1, 2097152, { version: 5 }), row(K2, 60, { version: 8 })])
    await page.saveDirty()
    expect(post).toHaveBeenCalledTimes(1)
    expect(post.mock.calls[0][1]).toEqual({ key: K1, value: 2097152, expected_version: 4 })
    expect(findSetting(page, K1).version).toBe(5)
  })

  it('Settings_Validation400NotConflict：普通非法 400 行内按校验错呈现，失败项保留草稿并以所见版本改正重试', async () => {
    const { page, lifecycle, get, post } = setup()
    await mountWith(lifecycle, get, [row(K1, 1048576, { version: 3 })])
    page.drafts[K1].num = 0 // 合成非法值（服务端硬底线 1–100MB）
    post.mockRejectedValueOnce(httpError(400, '值非法：须为 1–104857600 整数（当前天花板 100MB）'))
    get.mockResolvedValueOnce([row(K1, 1048576, { version: 3 })])
    await page.saveDirty()
    await settle()
    expect(marker(page, K1, 'setting-error')).toBe(true)
    expect(marker(page, K1, 'setting-conflict')).toBe(false)
    expect(page.outcomes[K1].message).toContain('值非法')
    expect(page.drafts[K1].num).toBe(0) // 草稿保留
    // 基线未被背景读静默换新：仍按所见版本重提
    expect(findSetting(page, K1).version).toBe(3)
    page.drafts[K1].num = 2097152
    post.mockResolvedValueOnce(undefined)
    get.mockResolvedValueOnce([row(K1, 2097152, { version: 4 })])
    await page.saveDirty()
    expect(post).toHaveBeenLastCalledWith('/api/v1/system/settings/update', { key: K1, value: 2097152, expected_version: 3 })
  })

  it('Settings_SaveCommittedReadbackFailed：成功写后读取失败显示待刷新，再保存不重发已成功键，刷新后权威回读更新基线', async () => {
    const { page, lifecycle, get, post } = setup()
    await mountWith(lifecycle, get, [
      row(K1, 1048576, { version: 3 }),
      row(K2, 50, { version: 7 }),
    ])
    page.drafts[K1].num = 2097152
    page.drafts[K2].num = 60
    // 两键都明确成功写，但回执 GET 失败
    post.mockResolvedValue(undefined)
    get.mockRejectedValueOnce(httpError(503, '读取失败'))
    await page.saveDirty()
    await settle()
    expect(post).toHaveBeenCalledTimes(2)
    // 待刷新行内呈现；基线未更新（旧版本）；草稿即已提交值
    expect(page.outcomes[K1].type).toBe('pending-refresh')
    expect(page.outcomes[K2].type).toBe('pending-refresh')
    expect(findSetting(page, K1).version).toBe(3)
    expect(page.drafts[K1].num).toBe(2097152)
    // 本批汇总：写已确认待刷新 2 项（GET 失败不宣称已生效、不并入先前批次）
    const pendingSummary = findInPage(page, (n) => n.props?.['data-testid'] === 'setting-batch-summary')
    expect(pendingSummary).toBeDefined()
    expect(textOf(pendingSummary)).toContain('已保存待刷新 2 项')
    expect(textOf(pendingSummary)).not.toContain('已保存 2 项')
    // 再点保存：不重发已成功写
    post.mockClear()
    await page.saveDirty()
    expect(post).not.toHaveBeenCalled()
    // 刷新成功：权威回读更新基线并清除待刷新
    get.mockResolvedValueOnce([
      row(K1, 2097152, { version: 4 }),
      row(K2, 60, { version: 8 }),
    ])
    await page.resolveRow(K1)
    await settle()
    expect(findSetting(page, K1).version).toBe(4)
    expect(findSetting(page, K2).version).toBe(8)
    expect(page.outcomes[K1]).toBeUndefined()
    expect(page.outcomes[K2]).toBeUndefined()
    expect(page.drafts[K1].num).toBe(2097152)
    // 汇总动态转已确认：行内刷新实际回读后不再固化「已保存待刷新」
    const confirmedSummary = findInPage(page, (n) => n.props?.['data-testid'] === 'setting-batch-summary')
    expect(confirmedSummary).toBeDefined()
    expect(textOf(confirmedSummary)).toContain('已保存 2 项')
    expect(textOf(confirmedSummary)).not.toContain('待刷新')
  })

  it('失活即清本批汇总：离开后重回不再显示旧批次汇总，新会话读取恢复', async () => {
    const { page, lifecycle, get, post } = setup()
    await mountWith(lifecycle, get, [row(K1, 53, { version: 3 })])
    page.drafts[K1].num = 61
    post.mockResolvedValueOnce(undefined)
    get.mockResolvedValueOnce([row(K1, 61, { version: 4 })])
    await page.saveDirty()
    await settle()
    expect(findInPage(page, (n) => n.props?.['data-testid'] === 'setting-batch-summary')).toBeDefined()
    // 失活就地清汇总：离开后不再显示旧批次
    lifecycle.deactivate()
    await settle()
    expect(findInPage(page, (n) => n.props?.['data-testid'] === 'setting-batch-summary')).toBeUndefined()
    // 同主体重回：按原路径读取恢复，汇总仍无旧批
    get.mockResolvedValueOnce([row(K1, 61, { version: 4 })])
    lifecycle.activate()
    await settle()
    expect(findSetting(page, K1).version).toBe(4)
    expect(findInPage(page, (n) => n.props?.['data-testid'] === 'setting-batch-summary')).toBeUndefined()
  })

  it('Settings_SaveDuringEdit：保存中改稿（含数组原地编辑）不进入本次提交，回读后保留为带可信版本的脏编辑', async () => {
    const { page, lifecycle, get, post } = setup()
    await mountWith(lifecycle, get, [
      row(KM, ['image/png', 'image/jpeg'], { version: 5 }),
      row(K2, 10, { version: 2 }),
    ])
    page.drafts[KM].mime = ['image/png']
    page.drafts[K2].num = 20
    // 两键提交在途
    const gates = [deferred(), deferred()]
    post.mockImplementationOnce(() => gates[0].promise).mockImplementationOnce(() => gates[1].promise)
    const saving = page.saveDirty()
    // 保存中改稿：mime 原地 push、数字改值——不得进入本次提交
    page.drafts[KM].mime.push('image/webp')
    page.drafts[K2].num = 40
    gates[0].resolve(undefined)
    await settle()
    gates[1].resolve(undefined)
    get.mockResolvedValueOnce([
      row(KM, ['image/png'], { version: 6 }),
      row(K2, 20, { version: 3 }),
    ])
    await saving
    await settle()
    expect(post).toHaveBeenCalledTimes(2)
    // 提交值=点击时快照（数组复制），保存中编辑不混入
    expect(post.mock.calls[0][1]).toEqual({ key: KM, value: ['image/png'], expected_version: 5 })
    expect(post.mock.calls[1][1]).toEqual({ key: K2, value: 20, expected_version: 2 })
    // 基线=服务端真值；保存中编辑保留为脏草稿，随后按回读可信版本重提
    expect(findSetting(page, KM).version).toBe(6)
    expect(page.drafts[KM].mime).toEqual(['image/png', 'image/webp'])
    expect(page.drafts[K2].num).toBe(40)
    post.mockClear()
    post.mockResolvedValue(undefined)
    get.mockResolvedValueOnce([
      row(KM, ['image/png', 'image/webp'], { version: 7 }),
      row(K2, 40, { version: 4 }),
    ])
    await page.saveDirty()
    expect(post.mock.calls[0][1]).toEqual({ key: KM, value: ['image/png', 'image/webp'], expected_version: 6 })
    expect(post.mock.calls[1][1]).toEqual({ key: K2, value: 40, expected_version: 3 })
  })

  it('换号即时清草稿且新会话先激活即读：旧挂起请求不占门，旧 finally 不放新 busy', async () => {
    const { page, lifecycle, get, post, switchSession, messages } = setup()
    await mountWith(lifecycle, get, [
      row(K1, 1048576, { version: 3 }),
      row(K2, 10, { version: 7 }),
    ])
    page.drafts[K1].num = 2097152
    page.drafts[K2].num = 40
    const gateOldPost = deferred()
    post.mockImplementationOnce(() => gateOldPost.promise)
    const saving = page.saveDirty()
    // 换号经代次订阅即时清（0 等待）；旧 POST 仍挂起；本批汇总一并清除
    switchSession()
    expect(Object.keys(page.drafts).length).toBe(0)
    expect(page.settings).toEqual([])
    expect(page.batchSummary).toBeNull()
    // 新会话先激活：第二个 GET（新快照）实时已发且在途
    const gateNewGet = deferred<Array<Record<string, unknown>>>()
    get.mockImplementationOnce(() => gateNewGet.promise)
    lifecycle.activate()
    await settle()
    expect(get).toHaveBeenCalledTimes(2)
    expect(page.busy).toBe(true)
    // 新读在途时旧 POST 才结束：旧 finally 不得释放新 busy——重复激活仍只一趟新 GET
    gateOldPost.resolve(undefined)
    await saving
    await settle()
    expect(post).toHaveBeenCalledTimes(1) // 次键不发
    expect(messages.success).not.toHaveBeenCalled() // 零旧提示
    expect(messages.error).not.toHaveBeenCalled()
    expect(page.batchSummary).toBeNull() // 迟到回包不得回填本批汇总
    lifecycle.activate()
    await settle()
    expect(get).toHaveBeenCalledTimes(2)
    expect(page.busy).toBe(true)
    // 放行新 GET：新会话快照落地
    gateNewGet.resolve([
      row(K1, 8388608, { version: 30 }),
      row(K2, 99, { version: 70 }),
    ])
    await settle()
    expect(findSetting(page, K1).version).toBe(30)
    expect(page.drafts[K1].num).toBe(8388608)
    expect(page.drafts[K2].num).toBe(99)
    expect(page.busy).toBe(false)
  })

  it('只读初挂语义保留：无编辑权限仍按路径读取，写发起点守卫即清不发', async () => {
    const { page, lifecycle, get, post } = setup({ readonly: true }) // 初挂即无编辑权限
    await mountWith(lifecycle, get, [row(K1, 1048576, { version: 3 })])
    expect(findSetting(page, K1).version).toBe(3)
    expect(Object.keys(page.drafts).length).toBeGreaterThan(0) // 只读也种草稿（控件禁用由模板承载）
    page.drafts[K1].num = 4048576
    post.mockResolvedValue(undefined)
    get.mockResolvedValueOnce([row(K1, 1048576, { version: 3 })])
    await page.saveDirty()
    expect(post).not.toHaveBeenCalled()
    expect(get).toHaveBeenCalledTimes(1) // 不触发回读
  })

  it('撤权即清草稿并使在途保存回包失效', async () => {
    const { page, lifecycle, get, post, revoke, messages } = setup()
    await mountWith(lifecycle, get, [row(K1, 1048576, { version: 3 })])
    page.drafts[K1].num = 2097152
    const gate = deferred()
    post.mockImplementationOnce(() => gate.promise)
    const saving = page.saveDirty()
    revoke()
    await settle()
    expect(Object.keys(page.drafts).length).toBe(0) // 撤权清草稿
    gate.resolve(undefined)
    await saving
    await settle()
    expect(page.settings).toEqual([])
    expect(get).toHaveBeenCalledTimes(1)
    expect(messages.success).not.toHaveBeenCalled()
    expect(messages.error).not.toHaveBeenCalled()
  })

  it('Settings_ResetRetainsOtherDrafts：reset 只回填发起后未再修改的本键，其它脏草稿保留并按所见版本可重提', async () => {
    const { page, lifecycle, get, post, confirm } = setup()
    await mountWith(lifecycle, get, [
      row(K1, 1048576, { version: 3 }),
      row(K2, 50, { version: 7 }),
    ])
    page.drafts[K1].num = 2097152
    page.drafts[K2].num = 60
    const gate = deferred()
    post.mockImplementationOnce(() => gate.promise) // reset 在途
    const resetting = page.resetRow(findSetting(page, K1) as any)
    expect(confirm).toHaveBeenCalled()
    await settle() // 确认已决、reset POST 已发起（gate 在途）
    page.drafts[K1].num = 3145728 // reset 在途继续改稿
    gate.resolve(undefined)
    get.mockResolvedValueOnce([
      row(K1, 10485760, { source: 'config', default_value: 10485760 }),
      row(K2, 50, { version: 7 }),
    ])
    await resetting
    await settle()
    // 在途修改的本键不回填，成为对新基线的脏草稿（config 行无版本→不带 expected_version）
    expect(page.drafts[K1].num).toBe(3145728)
    expect(findSetting(page, K1).source).toBe('config')
    // 其它键草稿保留，基线仍为所见版本
    expect(page.drafts[K2].num).toBe(60)
    expect(findSetting(page, K2).version).toBe(7)
    // 两键随后按各自基线重提：reset 本身是第 1 次调用
    post.mockResolvedValue(undefined)
    get.mockResolvedValueOnce([
      row(K1, 3145728, { version: 1, default_value: 10485760 }),
      row(K2, 60, { version: 8 }),
    ])
    await page.saveDirty()
    expect(post).toHaveBeenCalledTimes(3)
    expect(post.mock.calls[1][1]).toEqual({ key: K1, value: 3145728 })
    expect(post.mock.calls[1][1]).not.toHaveProperty('expected_version')
    expect(post.mock.calls[2][1]).toEqual({ key: K2, value: 60, expected_version: 7 })
  })

  it('reset 回读只清未被继续修改的本键草稿至出厂值，不影响其它脏草稿', async () => {
    const { page, lifecycle, get, post } = setup()
    await mountWith(lifecycle, get, [
      row(K1, 1048576, { version: 3 }),
      row(K2, 50, { version: 7 }),
    ])
    page.drafts[K2].num = 60 // 仅 K2 脏
    post.mockResolvedValue(undefined)
    get.mockResolvedValueOnce([
      row(K1, 10485760, { source: 'config', default_value: 10485760 }),
      row(K2, 50, { version: 7 }),
    ])
    await page.resetRow(findSetting(page, K1) as any)
    await settle()
    expect(page.drafts[K1].num).toBe(10485760) // 未继续修改→回填出厂
    expect(page.drafts[K2].num).toBe(60) // 其它脏草稿保留
    expect(findSetting(page, K2).version).toBe(7)
  })

  it('Settings_ConflictShowsConcreteServerValue：MIME 冲突行内列具体当前类型并保留旧稿，采纳按新基线版本重提', async () => {
    const { page, lifecycle, get, post } = setup()
    await mountWith(lifecycle, get, [row(KM, ['image/png', 'image/jpeg'], { version: 5 })])
    page.drafts[KM].mime = ['image/png']
    post.mockRejectedValueOnce(httpError(400, STALE))
    get.mockResolvedValueOnce([row(KM, ['image/webp', 'image/gif'], { version: 6 })])
    await page.saveDirty()
    await settle()
    // 行内显示本次 GET 实际行的具体类型（仅个数不足辨），旧稿仍可见
    expect(outcomeText(page, KM)).toContain('image/webp、image/gif')
    expect(page.drafts[KM].mime).toEqual(['image/png'])
    expect(resolveText(page, KM)).toContain('保留我的修改')
    // 点击采纳实际按新基线版本重提
    post.mockResolvedValueOnce(undefined)
    get.mockResolvedValueOnce([row(KM, ['image/png'], { version: 7 })])
    page.resolveRow(KM)
    await settle()
    await page.saveDirty()
    expect(post).toHaveBeenLastCalledWith('/api/v1/system/settings/update', { key: KM, value: ['image/png'], expected_version: 6 })
    expect(findSetting(page, KM).version).toBe(7)
  })

  it('Settings_ConflictWithoutSnapshotStaysPending：未读到对应键保持待读取，不虚构值不解锁', async () => {
    const { page, lifecycle, get, post } = setup()
    await mountWith(lifecycle, get, [row(K1, 1048576, { version: 3 })])
    page.drafts[K1].num = 2097152
    post.mockRejectedValueOnce(httpError(400, STALE))
    get.mockRejectedValueOnce(httpError(503, '读取失败'))
    await page.saveDirty()
    await settle()
    expect(page.outcomes[K1].needsSnapshot).toBe(true)
    expect(outcomeText(page, K1)).not.toContain('他人已改为') // 不虚构对方值
    expect(resolveText(page, K1)).toContain('刷新')
    // 未解锁：再点保存不发送冲突键
    post.mockClear()
    get.mockClear()
    await page.saveDirty()
    expect(post).not.toHaveBeenCalled()
    // 快照到达后行内显示具体当前值与采纳
    get.mockResolvedValueOnce([row(K1, 8388608, { version: 4 })])
    await page.resolveRow(K1)
    await settle()
    expect(outcomeText(page, K1)).toContain('8 MB')
    expect(resolveText(page, K1)).toContain('保留我的修改')
    expect(findSetting(page, K1).version).toBe(4)
  })

  it('Settings_ConflictPartialReadStaysPending：200 未返回冲突键保留行与待读取，返回真值后才可见采纳', async () => {
    const { page, lifecycle, get, post } = setup()
    await mountWith(lifecycle, get, [
      row(K1, 1048576, { version: 3 }),
      row(K2, 10, { version: 7 }),
    ])
    page.drafts[K1].num = 2097152
    post.mockRejectedValueOnce(httpError(400, STALE))
    // 写后回执 200 但未返回冲突键 K1（其它合法键正常返回）
    get.mockResolvedValueOnce([row(K2, 10, { version: 7 })])
    await page.saveDirty()
    await settle()
    // K1 行未丢：可见原基线行与草稿；待读取保持，不把旧值当对方最新、不解锁
    expect(findSetting(page, K1)).toBeDefined()
    expect(findSetting(page, K1).version).toBe(3)
    expect(page.drafts[K1].num).toBe(2097152)
    expect(page.outcomes[K1].needsSnapshot).toBe(true)
    expect(outcomeText(page, K1)).not.toContain('他人已改为')
    expect(resolveText(page, K1)).toContain('刷新')
    // 未解锁：再点保存不发送冲突键
    post.mockClear()
    get.mockClear()
    await page.saveDirty()
    expect(post).not.toHaveBeenCalled()
    // 确实返回该键：行内见真值+显式采纳后再发（按新基线版本）
    get.mockResolvedValueOnce([
      row(K1, 8388608, { version: 4 }),
      row(K2, 10, { version: 7 }),
    ])
    await page.resolveRow(K1)
    await settle()
    expect(outcomeText(page, K1)).toContain('8 MB')
    expect(resolveText(page, K1)).toContain('保留我的修改')
    page.resolveRow(K1) // 显式采纳新基线
    await settle()
    post.mockResolvedValueOnce(undefined)
    get.mockResolvedValueOnce([
      row(K1, 2097152, { version: 5 }),
      row(K2, 10, { version: 7 }),
    ])
    await page.saveDirty()
    expect(post).toHaveBeenLastCalledWith('/api/v1/system/settings/update', { key: K1, value: 2097152, expected_version: 4 })
    expect(findSetting(page, K1).version).toBe(5)
  })

  it('读写串行门：旧读在途保存 0 次发送，读毕正常保存恰一次回读不回退', async () => {
    const { page, lifecycle, get, post } = setup()
    await mountWith(lifecycle, get, [
      row(K1, 1048576, { version: 3 }),
      row(K2, 10, { version: 7 }),
    ])
    // 先造出可公开「刷新」的行：K1 冲突且回执失败
    page.drafts[K1].num = 2097152
    post.mockRejectedValueOnce(httpError(400, STALE))
    get.mockRejectedValueOnce(httpError(503, '读取失败'))
    await page.saveDirty()
    await settle()
    expect(page.outcomes[K1].needsSnapshot).toBe(true)
    // 行内「刷新」发起慢读 GET-A：页面忙
    const gateA = deferred<Array<Record<string, unknown>>>()
    get.mockImplementationOnce(() => gateA.promise)
    page.resolveRow(K1)
    await settle()
    // 先令 B 成为脏稿：保存钮可见（busy 中可见禁用，编辑控件仍可输入）
    page.drafts[K2].num = 40
    const saveBtn = findInPage(page, (n) => n.type?.name === 'ElButton' && n.props?.['data-testid'] === 'setting-save')
    expect(saveBtn?.props?.disabled).toBe(true)
    const inputNode = rowNodes(page, K2).find((n) => n.type?.name === 'ElInputNumber')
    expect(inputNode?.props?.disabled).toBeFalsy()
    // 旧读在途时调用保存：0 次发送（清除首轮冲突保存的既有计数）
    post.mockClear()
    await page.saveDirty()
    expect(post).not.toHaveBeenCalled()
    // GET-A 返回（含 B 旧值/旧版本）：无写可被推翻，B 基线未动、草稿保留
    gateA.resolve([
      row(K1, 8388608, { version: 4 }),
      row(K2, 10, { version: 7 }),
    ])
    await settle()
    expect(findSetting(page, K1).version).toBe(4)
    expect(page.drafts[K2].num).toBe(40)
    expect(findSetting(page, K2).version).toBe(7)
    // 后续保存正常发出并恰一次回读：B 按所见版本 v7 提交，权威回读 v8
    post.mockResolvedValueOnce(undefined)
    get.mockResolvedValueOnce([
      row(K1, 8388608, { version: 4 }),
      row(K2, 40, { version: 8 }),
    ])
    get.mockClear()
    await page.saveDirty()
    expect(post).toHaveBeenCalledTimes(1)
    expect(post.mock.calls[0][1]).toEqual({ key: K2, value: 40, expected_version: 7 })
    expect(get).toHaveBeenCalledTimes(1) // 恰一次回读
    expect(findSetting(page, K2).version).toBe(8)
    expect(page.drafts[K2].num).toBe(40)
  })

  it('首次 mounted+activated 只发一次初读', async () => {
    const { page, lifecycle, get } = setup()
    get.mockResolvedValueOnce([row(K1, 1048576, { version: 3 })])
    lifecycle.mount()
    lifecycle.activate()
    await settle()
    expect(get).toHaveBeenCalledTimes(1)
    expect(findSetting(page, K1).version).toBe(3)
  })

  it('缺失待确认键不作权威回读：保留待刷新，确实返回后才确认', async () => {
    const { page, lifecycle, get, post } = setup()
    await mountWith(lifecycle, get, [
      row(K1, 1048576, { version: 3 }),
      row(K2, 10, { version: 7 }),
    ])
    page.drafts[K2].num = 40
    post.mockResolvedValueOnce(undefined)
    // 写后回执 200 只返回 K1，未返回成功写待确认键 K2
    get.mockResolvedValueOnce([row(K1, 1048576, { version: 3 })])
    await page.saveDirty()
    await settle()
    // 保留的旧行不作权威回读：待刷新态保留、基线未动、草稿即提交值
    expect(page.outcomes[K2].type).toBe('pending-refresh')
    expect(findSetting(page, K2).version).toBe(7)
    expect(page.drafts[K2].num).toBe(40)
    // 不重发成功键
    post.mockClear()
    get.mockClear()
    await page.saveDirty()
    expect(post).not.toHaveBeenCalled()
    // 确实返回该键：权威回读确认新值/版本并清除待刷新
    get.mockResolvedValueOnce([
      row(K1, 1048576, { version: 3 }),
      row(K2, 40, { version: 8 }),
    ])
    await page.resolveRow(K2)
    await settle()
    expect(page.outcomes[K2]).toBeUndefined()
    expect(findSetting(page, K2).version).toBe(8)
    expect(page.drafts[K2].num).toBe(40)
  })

  it('reset 确认取消正常退出：不发请求、门释放后续保存可用', async () => {
    const { page, lifecycle, get, post, confirm } = setup()
    await mountWith(lifecycle, get, [
      row(K1, 1048576, { version: 3 }),
      row(K2, 10, { version: 7 }),
    ])
    confirm.mockRejectedValueOnce(new Error('取消'))
    await page.resetRow(findSetting(page, K1) as any)
    await settle()
    expect(post).not.toHaveBeenCalled()
    // 门已释放：后续保存（脏 K2）正常发出并恰一次回读
    page.drafts[K2].num = 40
    post.mockResolvedValueOnce(undefined)
    get.mockResolvedValueOnce([
      row(K1, 1048576, { version: 3 }),
      row(K2, 40, { version: 8 }),
    ])
    await page.saveDirty()
    expect(post).toHaveBeenCalledTimes(1)
    expect(post.mock.calls[0][1]).toEqual({ key: K2, value: 40, expected_version: 7 })
    expect(findSetting(page, K2).version).toBe(8)
  })

  it('本批行内汇总：一笔400一笔200，行内可见已保存与版本冲突键标题，只重提冲突键', async () => {
    const { page, lifecycle, get, post } = setup()
    // 两管理员同读：键1=53/v3、键2=70/v4
    await mountWith(lifecycle, get, [
      row(K1, 53, { version: 3 }),
      row(K2, 70, { version: 4 }),
    ])
    page.drafts[K1].num = 61
    page.drafts[K2].num = 73
    // A 先把键1 改为 55/v4；B 同批写键1=61/v3（400）与键2=73/v4（200）
    post.mockRejectedValueOnce(httpError(400, STALE)).mockResolvedValueOnce(undefined)
    get.mockResolvedValueOnce([
      row(K1, 55, { version: 4 }),
      row(K2, 73, { version: 5 }),
    ])
    await page.saveDirty()
    await settle()
    // 行内汇总真实渲染（status 节点，非 toast 调用）：确认并回读=键2，版本冲突=键1
    const summary = findInPage(page, (n) => n.props?.['data-testid'] === 'setting-batch-summary')
    expect(summary).toBeDefined()
    expect(summary.props.role).toBe('status')
    const summaryText = textOf(summary)
    expect(summaryText).toContain('已保存 1 项')
    expect(summaryText).toContain('单次批量上传数上限')
    expect(summaryText).toContain('版本冲突 1 项')
    expect(summaryText).toContain('单文件大小上限')
    // 键1 冻结草稿与行内动作仍在：61 保留、对方 55/v4 为可见基线
    expect(draftInput(page, K1)).toBe(61)
    expect(findSetting(page, K1).value).toBe(55)
    expect(findSetting(page, K1).version).toBe(4)
    expect(resolveText(page, K1)).toContain('保留我的修改')
    // 键2 确认并回读：基线=73/v5 干净
    expect(findSetting(page, K2).version).toBe(5)
    expect(findSetting(page, K2).value).toBe(73)
    expect(draftInput(page, K2)).toBe(73)
    // 只重提冲突键：显式采纳后仅键1按新基线 v4 重提，键2 不重发
    post.mockClear()
    get.mockClear()
    page.resolveRow(K1)
    await settle()
    post.mockResolvedValueOnce(undefined)
    get.mockResolvedValueOnce([
      row(K1, 61, { version: 5 }),
      row(K2, 73, { version: 5 }),
    ])
    await page.saveDirty()
    expect(post).toHaveBeenCalledTimes(1)
    expect(post.mock.calls[0][1]).toEqual({ key: K1, value: 61, expected_version: 4 })
    expect(findSetting(page, K1).version).toBe(5)
    expect(page.drafts[K1].num).toBe(61)
  })

  it('本批汇总区分全失败：不显示已保存措辞，失败键仍可改正重试', async () => {
    const { page, lifecycle, get, post } = setup()
    await mountWith(lifecycle, get, [
      row(K1, 53, { version: 3 }),
      row(K2, 70, { version: 7 }),
    ])
    page.drafts[K1].num = 0
    page.drafts[K2].num = 40
    post
      .mockRejectedValueOnce(httpError(400, '值非法：须为 1–104857600 整数（当前天花板 100MB）'))
      .mockRejectedValueOnce(httpError(400, '值非法：须为 1–100 整数'))
    get.mockResolvedValueOnce([
      row(K1, 53, { version: 3 }),
      row(K2, 70, { version: 7 }),
    ])
    await page.saveDirty()
    await settle()
    expect(post).toHaveBeenCalledTimes(2) // 普通失败继续其余键
    const summary = findInPage(page, (n) => n.props?.['data-testid'] === 'setting-batch-summary')
    expect(summary).toBeDefined()
    const summaryText = textOf(summary)
    expect(summaryText).toContain('保存失败 2 项')
    expect(summaryText).not.toContain('已保存') // 全失败不显示部分成功措辞
    expect(page.drafts[K1].num).toBe(0) // 草稿保留
    expect(page.drafts[K2].num).toBe(40)
    // 改正后重试：两键按所见版本重提
    page.drafts[K1].num = 61
    post.mockClear()
    post.mockResolvedValue(undefined)
    get.mockResolvedValueOnce([
      row(K1, 61, { version: 4 }),
      row(K2, 40, { version: 8 }),
    ])
    await page.saveDirty()
    expect(post.mock.calls[0][1]).toEqual({ key: K1, value: 61, expected_version: 3 })
    expect(post.mock.calls[1][1]).toEqual({ key: K2, value: 40, expected_version: 7 })
    expect(findSetting(page, K2).version).toBe(8)
  })
})
