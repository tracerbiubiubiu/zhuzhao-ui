import { ref } from 'vue'
import { describe, expect, it, vi } from 'vitest'
import { deferred, httpError, preparePage, renderPage, settle, setupPage } from '@/test/sfcHarness'
import { richtextDraftKey } from '@/components/useRichtextDraft'
import source from './index.vue?raw'
preparePage(source)
function setup(mine: Promise<unknown> = Promise.resolve([]), all: Promise<unknown> = Promise.resolve([]), options: { permissions?: string[] } = {}) {
  const permissions = options.permissions ?? ['ticket:create']
  const api = {
    getMyOrgsApi: vi.fn().mockReturnValue(mine), getOrgTreeApi: vi.fn().mockReturnValue(all),
    getDictItemsByCodeApi: vi.fn(), getTicketTypeFieldsApi: vi.fn().mockResolvedValue([]),
    getPublishedTicketDefinitionApi: vi.fn(), createTicketFromDefinitionApi: vi.fn(),
  }
  const uploadApi = vi.fn()
  const router = { push: vi.fn(), replace: vi.fn().mockResolvedValue(undefined), back: vi.fn() }
  const leaveGuards: Array<(to: { path?: string }) => Promise<boolean> | boolean> = []
  const confirmBox = vi.fn<(message?: string, title?: string, options?: Record<string, unknown>) => Promise<unknown>>()
  const narrow = ref(false)
  const { page, lifecycle } = setupPage(source, {
    '@/api/org/selfService': api, '@/api/system/org': api, '@/api/system/dict': api, '@/api/ticket': api,
    '@/api/ticket/publishedDefinition': api,
    '@/api/storage': { uploadAndConfirm: uploadApi }, '@/components/UserPicker/index.vue': {}, '@/components/RichtextField.vue': {},
    '@/components/useRichtextDraft': { richtextDraftKey },
    '@/common/auth/tokenStorage': { getSessionGeneration: () => 1 },
    '@/store/modules/user': { useUserStore: () => ({ profile: { id: '7', employee_no: 'synthetic' }, hasPermission: (code: string) => permissions.includes(code) }) },
    'element-plus': {
      ElMessage: { success: vi.fn() }, ElMessageBox: { confirm: confirmBox },
      ElButton: {}, ElCard: {}, ElDatePicker: {}, ElForm: {}, ElFormItem: {}, ElInput: {},
      ElInputNumber: {}, ElOption: {}, ElRadio: {}, ElRadioGroup: {}, ElRate: {}, ElResult: {},
      ElSelect: {}, ElAlert: {},
    },
    'vue-router': { useRouter: () => router, onBeforeRouteLeave: (fn: (to: { path?: string }) => Promise<boolean> | boolean) => { leaveGuards.push(fn) } },
    '@tanstack/vue-query': { useQuery: () => ({ data: ref([]), isFetching: ref(false), error: ref(null) }) },
    '@vueuse/core': { useMediaQuery: () => narrow },
  })
  return { page, api, router, lifecycle, leaveGuards, confirmBox, narrow, uploadApi, permissions }
}
function definition(code: string, version: string, fields: unknown[] = []) {
  return {
    type: { code, name: '合成工单' },
    fields,
    definition_ref: { type_code: code, definition_version: version, definition_hash: `hash-${version}` },
  }
}

/** 模板把子树封在各层 slot 函数里——物化后才能定位深层 vnode（与 ticket-list 同法） */
function materialize(root: unknown): any[] {
  const nodes: any[] = []
  const stack: unknown[] = [root]
  while (stack.length) {
    const node = stack.pop()
    if (!node || typeof node !== 'object') continue
    nodes.push(node)
    const kids = (node as { children?: unknown }).children
    if (Array.isArray(kids)) stack.push(...kids)
    else if (kids && typeof kids === 'object' && !Array.isArray(kids)) {
      for (const [name, slot] of Object.entries(kids as Record<string, unknown>)) {
        if (name !== '_' && typeof slot === 'function') stack.push(...((slot as () => unknown[])() ?? []))
        else stack.push(slot)
      }
    }
  }
  return nodes
}
describe('建单的组织与字典读取状态', () => {
  it('自服务故障不能冒充未入组，也不继续请求管理列表', async () => {
    const { page, api } = setup(Promise.reject(httpError(503, '组织暂不可用')))
    await settle()
    expect(api.getOrgTreeApi).not.toHaveBeenCalled()
    expect(page.orgsError?.value ?? '').toContain('组织暂不可用')
    api.getMyOrgsApi.mockResolvedValueOnce([{ org_id: '42', org_name: '合成组织' }])
    await page.loadOrgs()
    expect(page.orgsError.value).toBe('')
    expect(page.orgOptions.value).toEqual([{ value: '42', label: '合成组织' }])
  })
  it('成功空组织与管理列表故障/无权分别呈现', async () => {
    const { page, api } = setup()
    await settle()
    expect(page.orgsError?.value ?? '').toBe('')
    expect(page.orgOptions.value).toEqual([])
    api.getOrgTreeApi.mockRejectedValueOnce(httpError(503, '组织树故障'))
    await page.loadOrgs?.()
    expect(page.orgsError?.value ?? '').toContain('组织树故障')
    api.getOrgTreeApi.mockRejectedValueOnce(httpError(403))
    await page.loadOrgs()
    expect(page.orgsError.value).toContain('无权')
  })
  it('字典失败不缓存为空，重新加载字段可恢复且清错误', async () => {
    const { page, api } = setup()
    api.getPublishedTicketDefinitionApi.mockResolvedValue(definition('a', '1', [
      { field_key: 'choice', field_type: 'select', field_options: ['dict:choices'] },
    ]))
    api.getDictItemsByCodeApi.mockRejectedValueOnce(httpError(503, '字典故障')).mockResolvedValueOnce([{ code: 'a', label: '合成选项' }])
    page.form.type_code = 'a'
    await settle()
    expect(page.dictCache.value.choices).toBeUndefined()
    expect(page.dictErrors?.value.choices ?? '').toContain('字典故障')
    await page.loadPublishedDefinition('a')
    await settle()
    expect(api.getDictItemsByCodeApi).toHaveBeenCalledTimes(2)
    expect(page.optionsOf(page.fields.value[0])).toEqual([{ value: 'a', label: '合成选项' }])
    expect(page.dictErrors.value.choices).toBeFalsy()
  })
})

describe('常规发起使用已发布规则', () => {
  it('只采纳当前类型的已发布回包，提交所预览的版本和字段', async () => {
    const { page, api, router } = setup()
    const stale = deferred()
    const selected = definition('new', '9007199254740993', [{ field_key: 'evidence', field_type: 'input' }])
    api.getPublishedTicketDefinitionApi.mockReturnValueOnce(stale.promise).mockResolvedValueOnce(selected)
    api.createTicketFromDefinitionApi.mockResolvedValue({ id: '42' })
    page.form.type_code = 'old'
    page.form.type_code = 'new'
    await settle()
    stale.resolve(definition('old', '1'))
    await settle()
    expect(api.getPublishedTicketDefinitionApi.mock.calls).toEqual([['old'], ['new']])
    expect(api.getTicketTypeFieldsApi).not.toHaveBeenCalled()
    expect(page.definition.value).toEqual(selected)
    expect(page.visibleFields.value).toEqual(selected.fields)
    page.form.title = '合成标题'
    page.form.org_id = '4'
    page.form.custom = { evidence: '合成证据' }
    page.formRef.value = { validate: () => Promise.resolve(true), clearValidate: vi.fn() }
    await Promise.all([page.handleSubmit(), page.handleSubmit()])
    expect(api.createTicketFromDefinitionApi).toHaveBeenCalledOnce()
    expect(api.createTicketFromDefinitionApi).toHaveBeenCalledWith(expect.objectContaining({
      type_code: 'new', title: '合成标题', org_id: '4', custom_data: { evidence: '合成证据' },
    }), selected.definition_ref)
    expect(router.push).toHaveBeenCalledWith('/tickets/42')
    expect(page.form.type_code).toBe('')
  })

  it('已发布定义故障阻断提交，版本冲突后要求重新读取并保留表单', async () => {
    const { page, api } = setup()
    const current = definition('a', '1')
    api.getPublishedTicketDefinitionApi.mockRejectedValueOnce(httpError(503, '暂时无法读取规则'))
      .mockResolvedValueOnce(current)
    api.createTicketFromDefinitionApi.mockRejectedValueOnce(httpError(409, '规则已更新'))
    page.formRef.value = { validate: () => Promise.resolve(true) }
    page.form.type_code = 'a'
    page.form.title = '合成标题'
    await settle()
    expect(page.fieldsError.value).toContain('暂时无法读取规则')
    await page.handleSubmit()
    expect(api.createTicketFromDefinitionApi).not.toHaveBeenCalled()
    await page.loadPublishedDefinition('a')
    expect(page.fieldsReady.value).toBe(true)
    await page.handleSubmit()
    expect(page.form.title).toBe('合成标题')
    expect(page.definition.value).toEqual(current)
    expect(page.fieldsReady.value).toBe(false)
    expect(page.errorMsg.value).toContain('刷新已发布定义')
    await page.handleSubmit()
    expect(api.createTicketFromDefinitionApi).toHaveBeenCalledOnce()
  })

  it('再次进入缓存页后读取新版本，确认前保留原填值并停用提交', async () => {
    const { page, api, lifecycle } = setup()
    const first = definition('a', '1', [{ field_key: 'remedy', field_type: 'input' }])
    const latest = definition('a', '2', [{ field_key: 'environment', field_type: 'input', required: true }])
    api.getPublishedTicketDefinitionApi.mockResolvedValueOnce(first).mockResolvedValueOnce(latest)
    page.form.type_code = 'a'
    page.form.title = '合成标题'
    await settle()
    page.form.custom = { remedy: '合成原输入' }
    lifecycle.activate()
    await settle()
    expect(page.definition.value).toEqual(first)
    expect(page.nextDefinition.value).toEqual(latest)
    expect(page.fieldsReady.value).toBe(false)
    expect(page.form.custom.remedy).toBe('合成原输入')
    const clearDraft = vi.fn()
    page.richtextRefs.value = [{ clearDraft }]
    page.confirmNewDefinition()
    expect(clearDraft).toHaveBeenCalledOnce()
    expect(page.definition.value).toEqual(latest)
    expect(page.fieldsReady.value).toBe(true)
    expect(page.form.custom).toEqual({})
    expect(page.form.title).toBe('合成标题')
  })

  it('同名富文本字段按发布版本和摘要隔离草稿', async () => {
    const { page, api } = setup()
    api.getPublishedTicketDefinitionApi.mockResolvedValueOnce(definition('a', '1')).mockResolvedValueOnce(definition('a', '2'))
    expect(page.draftKeyFor?.('detail')).toBeUndefined()
    page.form.type_code = 'a'
    await settle()
    const versionOne = page.draftKeyFor?.('detail')
    expect(versionOne).toContain('hash-1')
    expect(versionOne).not.toBe(richtextDraftKey('7', 'a', 'detail'))
    await page.loadPublishedDefinition('a')
    expect(page.draftKeyFor('detail')).not.toBe(versionOne)
    expect(page.draftKeyFor('detail')).toContain('hash-2')
  })

  it('离开后收到创建成功不会导航，回到发起页仍可查看已建工单', async () => {
    const { page, api, router, lifecycle } = setup()
    api.getPublishedTicketDefinitionApi.mockResolvedValue(definition('a', '1'))
    const create = deferred()
    api.createTicketFromDefinitionApi.mockReturnValueOnce(create.promise)
    page.formRef.value = { validate: () => Promise.resolve(true), clearValidate: vi.fn() }
    page.form.type_code = 'a'
    await settle()
    const waiting = page.handleSubmit()
    await settle()
    expect(api.createTicketFromDefinitionApi).toHaveBeenCalledOnce()
    lifecycle.deactivate()
    create.resolve({ id: '81' })
    await waiting
    expect(router.push).not.toHaveBeenCalled()
    expect(page.createdTicketId.value).toBe('81')
    expect(page.form.type_code).toBe('')
  })
})

describe('无 ticket:create 的直达入口（验收条款6）', () => {
  it('无发起权限不渲染表单与提交动作，handleSubmit 不发创建请求', async () => {
    const { page, api } = setup(Promise.resolve([]), Promise.resolve([]), { permissions: [] })
    api.getPublishedTicketDefinitionApi.mockResolvedValue(definition('a', '1', [
      { field_key: 'no', field_type: 'input', required: true },
    ]))
    page.form.type_code = 'a'
    await settle()
    const nodes = materialize(renderPage(source, page))
    expect(nodes.some((n) => n.type === page.ElForm)).toBe(false)
    expect(nodes.some((n) => n.type === page.ElResult)).toBe(true)
    expect(nodes.some((n) => n.children === '提交工单')).toBe(false)
    page.formRef.value = { validate: () => Promise.resolve(true) }
    page.form.title = '越权合成单'
    await page.handleSubmit()
    expect(api.createTicketFromDefinitionApi).not.toHaveBeenCalled()
  })
  it('有发起权限照常渲染表单', async () => {
    const { page } = setup()
    const nodes = materialize(renderPage(source, page))
    expect(nodes.some((n) => n.type === page.ElForm)).toBe(true)
    expect(nodes.some((n) => n.type === page.ElResult)).toBe(false)
  })
})

describe('未保存离开确认（验收条款2）', () => {
  it('干净表单直接放行；脏表单先确认：留下保留输入，舍弃清空后放行', async () => {
    const { page, api, leaveGuards, confirmBox } = setup()
    api.getPublishedTicketDefinitionApi.mockResolvedValue(definition('a', '1', [
      { field_key: 'no', field_type: 'input', required: true },
      { field_key: 'detail', field_type: 'richtext', required: true },
    ]))
    page.form.type_code = 'a'
    await settle()
    expect(leaveGuards).toHaveLength(1)
    const guard = leaveGuards[0]
    await expect(guard({ path: '/tickets' })).resolves.toBe(true)
    expect(confirmBox).not.toHaveBeenCalled()

    page.form.title = '合成标题'
    page.form.custom = { no: 'AB-123', detail: '<p>合成内容</p>' }
    const clearDraft = vi.fn()
    page.richtextRefs.value = [{ clearDraft }]
    confirmBox.mockRejectedValueOnce(new Error('cancel'))
    await expect(guard({ path: '/tickets' })).resolves.toBe(false)
    expect(confirmBox).toHaveBeenCalledOnce()
    // hash 路由守卫挂起期 hash 先翻转再回退——弹窗必须不受 hashchange 影响（e2e 实证回归）
    expect(confirmBox.mock.calls[0]?.[2]).toMatchObject({ closeOnHashChange: false, cancelButtonText: '留在本页', confirmButtonText: '舍弃并离开' })
    expect(page.form.title).toBe('合成标题')
    expect(page.form.custom.no).toBe('AB-123')
    expect(clearDraft).not.toHaveBeenCalled()

    confirmBox.mockResolvedValueOnce(undefined)
    await expect(guard({ path: '/tickets' })).resolves.toBe(true)
    expect(clearDraft).toHaveBeenCalledOnce()
    expect(page.form.title).toBe('')
    expect(page.form.custom).toEqual({})
  })
  it('取消按钮：干净表单直接返回；脏表单导航前确认，留下不触发任何导航', async () => {
    const { page, api, router, confirmBox } = setup()
    api.getPublishedTicketDefinitionApi.mockResolvedValue(definition('a', '1'))
    page.form.type_code = 'a'
    await settle()
    await page.handleCancel()
    expect(router.back).toHaveBeenCalledTimes(1)
    expect(confirmBox).not.toHaveBeenCalled()

    page.form.title = '合成标题'
    confirmBox.mockRejectedValueOnce(new Error('cancel'))
    await page.handleCancel()
    expect(confirmBox).toHaveBeenCalledOnce()
    // 留在本页：既不返回也不回推地址（URL 由弹窗交互前保持不动）
    expect(router.back).toHaveBeenCalledTimes(1)
    expect(router.replace).not.toHaveBeenCalled()
    expect(page.form.title).toBe('合成标题')

    confirmBox.mockResolvedValueOnce(undefined)
    await page.handleCancel()
    expect(router.back).toHaveBeenCalledTimes(2)
    expect(page.form.title).toBe('')
  })
  it('已填必填动态字段或附件同样视为未保存', async () => {
    const { page, api, leaveGuards, confirmBox } = setup()
    api.getPublishedTicketDefinitionApi.mockResolvedValue(definition('a', '1', [
      { field_key: 'no', field_type: 'input', required: true },
    ]))
    page.form.type_code = 'a'
    await settle()
    page.form.custom = { no: 'AB-123' }
    confirmBox.mockRejectedValueOnce(new Error('cancel'))
    await expect(leaveGuards[0]({ path: '/tickets' })).resolves.toBe(false)
    expect(confirmBox).toHaveBeenCalledOnce()
    page.form.custom = { evidence: ['tickets/attach/key-a'] }
    confirmBox.mockRejectedValueOnce(new Error('cancel'))
    await expect(leaveGuards[0]({ path: '/tickets' })).resolves.toBe(false)
    expect(confirmBox).toHaveBeenCalledTimes(2)
  })
  it('富文本已即时落盘不触发离开确认；未落盘（旧草稿+新改）须确认', async () => {
    const { page, api, leaveGuards, confirmBox } = setup()
    api.getPublishedTicketDefinitionApi.mockResolvedValue(definition('a', '1', [
      { field_key: 'detail', field_type: 'richtext', required: true },
    ]))
    page.form.type_code = 'a'
    await settle()
    page.form.custom = { detail: '<p>仅有草稿内容</p>' }
    // 守卫先即时落盘（编辑器暴露 flushDraft，真实落盘行为与草稿通道一致）——沿用恢复语义
    const key = page.draftKeyFor('detail')
    page.richtextRefs.value = [{
      flushDraft: () => localStorage.setItem(key, JSON.stringify({ content: page.form.custom.detail, ts: 1 })),
    }]
    await expect(leaveGuards[0]({ path: '/tickets' })).resolves.toBe(true)
    expect(confirmBox).not.toHaveBeenCalled()
    expect(JSON.parse(localStorage.getItem(key) ?? '{}').content).toBe('<p>仅有草稿内容</p>')

    // 旧草稿上有新改且未落盘（模拟无 flushDraft 通道的编辑器）：不得按「有草稿键」放行
    localStorage.setItem(key, JSON.stringify({ content: '<p>旧草稿</p>', ts: 1 }))
    page.richtextRefs.value = [{ clearDraft: vi.fn() }]
    confirmBox.mockRejectedValueOnce(new Error('cancel'))
    await expect(leaveGuards[0]({ path: '/tickets' })).resolves.toBe(false)
    expect(confirmBox).toHaveBeenCalledOnce()
  })
  it('仅改归属组织或优先级视为未保存；清空后不再确认', async () => {
    const { page, api, leaveGuards, confirmBox } = setup()
    api.getPublishedTicketDefinitionApi.mockResolvedValue(definition('a', '1'))
    page.form.type_code = 'a'
    await settle()
    page.form.org_id = '4'
    confirmBox.mockRejectedValueOnce(new Error('cancel'))
    await expect(leaveGuards[0]({ path: '/tickets' })).resolves.toBe(false)
    expect(confirmBox).toHaveBeenCalledOnce()
    page.form.org_id = ''
    page.form.priority = 2
    confirmBox.mockRejectedValueOnce(new Error('cancel'))
    await expect(leaveGuards[0]({ path: '/tickets' })).resolves.toBe(false)
    expect(confirmBox).toHaveBeenCalledTimes(2)
    page.form.priority = 3
    await expect(leaveGuards[0]({ path: '/tickets' })).resolves.toBe(true)
    expect(confirmBox).toHaveBeenCalledTimes(2)
  })
  it('仅待重试失败附件视为未保存；舍弃清空失败项', async () => {
    const { page, api, leaveGuards, confirmBox } = setup()
    api.getPublishedTicketDefinitionApi.mockResolvedValue(definition('a', '1', [
      { field_key: 'evidence', field_type: 'file' },
    ]))
    page.form.type_code = 'a'
    await settle()
    page.failedUploads.value.evidence = [
      { id: 1, file: new File(['x'], '待重试.txt'), name: '待重试.txt', error: '对象存储暂不可用' },
    ]
    confirmBox.mockRejectedValueOnce(new Error('cancel'))
    await expect(leaveGuards[0]({ path: '/tickets' })).resolves.toBe(false)
    expect(confirmBox).toHaveBeenCalledOnce()
    // 确认舍弃：失败项清空且作废在途写回（fieldsSeq 前移），不复活
    confirmBox.mockResolvedValueOnce(undefined)
    const seqBefore = Number(page.fieldsSeq ?? 0)
    await expect(leaveGuards[0]({ path: '/tickets' })).resolves.toBe(true)
    expect(page.failedUploads.value.evidence ?? []).toHaveLength(0)
    expect(Number(page.fieldsSeq ?? 0)).toBeGreaterThan(seqBefore)
  })
  it('回登录页（换号）不确认直接放行', async () => {
    const { page, api, leaveGuards, confirmBox } = setup()
    api.getPublishedTicketDefinitionApi.mockResolvedValue(definition('a', '1'))
    page.form.type_code = 'a'
    page.form.title = '合成标题'
    await settle()
    await expect(leaveGuards[0]({ path: '/login' })).resolves.toBe(true)
    expect(confirmBox).not.toHaveBeenCalled()
    expect(page.form.title).toBe('合成标题')
  })
})

describe('附件逐项失败与原文件名（验收条款4）', () => {
  function fileEvt(file: File) {
    return { target: { files: [file], value: '' } } as unknown as Event
  }
  it('A 成功保留，B 失败按原文件名原位重试，无须重选文件', async () => {
    const { page, api, uploadApi } = setup()
    api.getPublishedTicketDefinitionApi.mockResolvedValue(definition('a', '1', [
      { field_key: 'evidence', field_type: 'file' },
    ]))
    page.form.type_code = 'a'
    await settle()
    const field = page.fields.value[0]
    const fileA = new File(['aaa'], '事故报告A.txt', { type: 'text/plain' })
    const fileB = new File(['bbb'], '日志B.txt', { type: 'text/plain' })
    uploadApi.mockResolvedValueOnce({ object_key: 'tickets/attach/key-a' })
    await page.handleFileUpload(field, fileEvt(fileA))
    expect(page.fileKeys(field)).toEqual(['tickets/attach/key-a'])
    expect(page.fileNameByKey.value['tickets/attach/key-a']).toBe('事故报告A.txt')

    uploadApi.mockRejectedValueOnce(httpError(503, '对象存储暂不可用'))
    await page.handleFileUpload(field, fileEvt(fileB))
    const failedList = page.failedUploads.value.evidence
    expect(failedList).toHaveLength(1)
    expect(failedList[0].name).toBe('日志B.txt')
    expect(failedList[0].error).toContain('对象存储暂不可用')
    expect(page.fileKeys(field)).toEqual(['tickets/attach/key-a'])

    uploadApi.mockResolvedValueOnce({ object_key: 'tickets/attach/key-b' })
    await page.retryFailedUpload(field, failedList[0])
    expect(uploadApi.mock.calls[1][0]).toBe(fileB)
    expect(page.fileKeys(field)).toEqual(['tickets/attach/key-a', 'tickets/attach/key-b'])
    expect(page.failedUploads.value.evidence ?? []).toHaveLength(0)
    expect(page.doneFileChips(field).map((c: { label: string }) => c.label)).toEqual(['事故报告A.txt', '日志B.txt'])
  })
  it('重试仍失败更新该项错误；放弃失败项不影响已绑定附件', async () => {
    const { page, api, uploadApi } = setup()
    api.getPublishedTicketDefinitionApi.mockResolvedValue(definition('a', '1', [
      { field_key: 'evidence', field_type: 'file' },
    ]))
    page.form.type_code = 'a'
    await settle()
    const field = page.fields.value[0]
    uploadApi.mockResolvedValueOnce({ object_key: 'tickets/attach/key-a' })
    await page.handleFileUpload(field, fileEvt(new File(['aaa'], '事故报告A.txt')))
    uploadApi.mockRejectedValueOnce(httpError(503, '首次失败'))
    const fileB = new File(['bbb'], '日志B.txt')
    await page.handleFileUpload(field, fileEvt(fileB))
    const failedList = page.failedUploads.value.evidence
    uploadApi.mockRejectedValueOnce(httpError(503, '重试仍失败'))
    await page.retryFailedUpload(field, failedList[0])
    expect(page.failedUploads.value.evidence).toHaveLength(1)
    expect(page.failedUploads.value.evidence[0].error).toContain('重试仍失败')
    expect(page.fileKeys(field)).toEqual(['tickets/attach/key-a'])
    page.dropFailedUpload(field, page.failedUploads.value.evidence[0])
    expect(page.failedUploads.value.evidence ?? []).toHaveLength(0)
    expect(page.fileKeys(field)).toEqual(['tickets/attach/key-a'])
  })
  it('失败项模板可辨认：重试/移除辅助名带原文件名，成功附件可读名+移除辅助名区分', async () => {
    const { page, api, uploadApi } = setup()
    api.getPublishedTicketDefinitionApi.mockResolvedValue(definition('a', '1', [
      { field_key: 'evidence', field_type: 'file' },
    ]))
    page.form.type_code = 'a'
    await settle()
    const field = page.fields.value[0]
    uploadApi.mockResolvedValueOnce({ object_key: 'tickets/attach/key-a' })
    await page.handleFileUpload(field, fileEvt(new File(['aaa'], '事故报告A.txt')))
    uploadApi.mockRejectedValueOnce(httpError(503, '暂不可用'))
    await page.handleFileUpload(field, fileEvt(new File(['bbb'], '日志B.txt')))
    const labels: string[] = []
    for (const node of materialize(renderPage(source, page))) {
      const label = (node as { props?: { 'aria-label'?: string } })?.props?.['aria-label']
      if (label) labels.push(label)
    }
    expect(labels).toContain('移除附件 事故报告A.txt')
    expect(labels).toContain('重试上传 日志B.txt')
    expect(labels).toContain('移除上传失败的附件 日志B.txt')
    expect(labels).not.toContain('关闭此标签')
  })
})

describe('超窄视口（390@原生200%/125%）标签上置与动作行换行', () => {
  it('宽视口保持右置标签；超窄视口标签上置且动作行可换行', () => {
    const { page, narrow } = setup()
    const wideForm = materialize(renderPage(source, page)).find((n) => n.type === page.ElForm)
    expect(wideForm?.props?.['label-position']).toBe('right')
    narrow.value = true
    const narrowNodes = materialize(renderPage(source, page))
    expect(narrowNodes.find((n) => n.type === page.ElForm)?.props?.['label-position']).toBe('top')
    expect(narrowNodes.some((n) => String(n.props?.class ?? '').includes('create-actions-row'))).toBe(true)
  })
})
