import * as vue from 'vue'
import type { VNode } from 'vue'
import * as elementPlus from 'element-plus'
import { afterEach, describe, expect, it, vi } from 'vitest'
import request from '@vea/request'
import * as tokenStorage from '@/common/auth/tokenStorage'
import * as storage from '@/api/storage'
import * as avatar from '@/utils/avatar'
import { deferred, httpError, preparePage, renderPage, settle, setupPage } from '@/test/sfcHarness'
import type { UserProfile } from '@/store/modules/user'
import avatarSource from '@/components/StorageAvatarUpload.vue?raw'
import profileSource from './index.vue?raw'

vi.mock('@vea/request', () => ({ default: { post: vi.fn() } }))

preparePage(avatarSource)
preparePage(profileSource)

const oldOwner: UserProfile = {
  id: '42', username: 'old', employee_no: 'T000042', real_name: 'Old',
  email: 'old@example.invalid', phone: '', avatar: 'avatars/seed-old.gif', must_change_password: false,
}
const newOwner: UserProfile = {
  id: '55', username: 'new', employee_no: 'T000055', real_name: 'New',
  email: 'new@example.invalid', phone: '', avatar: 'avatars/seed-new.gif', must_change_password: false,
}

const avatarComponent = {}
const stages = ['presign', 'put', 'confirm', 'bind'] as const
type Stage = typeof stages[number]
type AvatarProps = { currentAvatar?: string; onAvatarChanged: (...args: unknown[]) => void }

function findAvatar(node: VNode | undefined): VNode | undefined {
  if (!node || typeof node !== 'object') return
  if (node.type === avatarComponent) return node
  const children = Array.isArray(node.children)
    ? node.children
    : (node.children as { default?: () => VNode[] } | null)?.default?.() ?? []
  for (const child of children) {
    const result = findAvatar(child as VNode)
    if (result) return result
  }
}

function setup(userStore = vue.reactive<{ profile: UserProfile | null }>({ profile: { ...oldOwner } })) {
  const messages = { info: vi.fn(), error: vi.fn(), success: vi.fn() }
  const fetchProfileApi = vi.fn()
  const updateProfileApi = vi.fn()
  const { page: profile, lifecycle } = setupPage(profileSource, {
    'element-plus': { ...elementPlus, ElMessage: messages },
    'vue-router': { useRouter: () => ({}) },
    '@/store/modules/user': { useUserStore: () => userStore },
    '@/api/user': { fetchProfileApi, updateProfileApi },
    '@/api/user/pat': { listPatsApi: async () => [] },
    '@/components/StorageAvatarUpload.vue': avatarComponent,
    '@/common/auth/tokenStorage': tokenStorage,
  })
  const renderAvatarProps = () => Object.fromEntries(
    Object.entries(findAvatar(renderPage(profileSource, profile))!.props!).map(([key, value]) => [vue.camelize(key), value]),
  ) as AvatarProps
  const props = vue.reactive({ ...renderAvatarProps() })
  const syncProps = () => Object.assign(props, renderAvatarProps())
  const emit = vi.fn((event: string, ...args: unknown[]) => {
    if (event === 'avatarChanged') props.onAvatarChanged(...args)
  })
  const canvasBlob = deferred<Blob | null>()
  class TestCropper {
    getCroppedCanvas() {
      return { toBlob: (cb: (blob: Blob | null) => void) => { void canvasBlob.promise.then(cb) } }
    }
    destroy() {}
  }
  const { page } = setupPage(avatarSource, {
    // 共享 harness 的 emit 是空实现。在本文件把实际事件接到父组件的模板监听器。
    vue: {
      ...vue,
      defineComponent: (component: { setup: (props: AvatarProps, context: object) => unknown }) => ({
        ...component,
        setup: (props: AvatarProps) => component.setup(props, { expose() {}, emit }),
      }),
    },
    'element-plus': { ...elementPlus, ElMessage: messages },
    cropperjs: TestCropper,
    'cropperjs/dist/cropper.css': {},
    '@/api/storage': storage,
    '@/utils/avatar': avatar,
    '@/common/auth/tokenStorage': tokenStorage,
  }, props)

  const calls: { stage: Stage; key: string }[] = []
  const purposes = new Map<string, string>()
  const pending = new Map<Stage, ReturnType<typeof hold>>()
  const hold = (stage: Stage) => {
    const gate = { ...deferred<void>(), entered: deferred<void>() }
    pending.set(stage, gate)
    return gate
  }
  async function reply<T>(stage: Stage, key: string, result: T) {
    calls.push({ stage, key })
    const gate = pending.get(stage)
    pending.delete(stage)
    if (gate) {
      gate.entered.resolve()
      await gate.promise
    }
    return result
  }
  vi.mocked(request.post).mockReset().mockImplementation((url, data) => {
    const payload = data as { purpose: string; file_name?: string; object_key?: string }
    if (url === '/api/v1/storage/presign/upload') {
      const directory = payload.purpose === 'avatar' ? 'avatars' : 'tickets'
      const key = `${directory}/${payload.file_name}`
      purposes.set(key, payload.purpose)
      return reply('presign', key, {
        upload_url: `https://storage.example.invalid/${key}`,
        method: 'PUT', headers: {}, object_key: key, expires_at: '2030-01-01T00:00:00Z',
      })
    }
    if (url !== '/api/v1/tickets/attachments/confirm' && url !== '/api/v1/storage/avatar/bind') throw new Error(url)
    const key = payload.object_key!
    const purpose = purposes.get(key)
    return reply(url.endsWith('/confirm') ? 'confirm' : 'bind', key, {
      id: '153', bucket: 'synthetic', object_key: key, purpose, status: 'confirmed',
      file_name: key.split('/').pop(), created_by: '42', created_at: '2026-11-28T00:00:00Z',
    })
  })
  const put = vi.fn((url: string) => reply('put', new URL(url).pathname.slice(1), new Response(null, { status: 200 })))
  vi.stubGlobal('fetch', put)
  function changeIdentity(owner = newOwner) {
    tokenStorage.clearTokens()
    userStore.profile = null
    userStore.profile = { ...owner }
  }
  function startProfileRead() {
    const read = deferred<UserProfile>()
    const entered = deferred<void>()
    profile.formRef.value = { validate: async () => true }
    fetchProfileApi.mockImplementationOnce(() => {
      entered.resolve()
      return read.promise
    })
    return { read, entered: entered.promise, saving: profile.handleSubmit() }
  }
  const selectGif = (name: string) => page.onFileChange({ raw: new File(['gif'], name, { type: 'image/gif' }) })
  return { page, profile, lifecycle, calls, messages, hold, emit, userStore, changeIdentity, syncProps, selectGif, canvasBlob, startProfileRead, put }
}

afterEach(() => vi.unstubAllGlobals())

describe('个人资料头像上传会话', () => {
  it.each(stages)('身份切换后忽略旧 %s 成功结果', async stage => {
    const { page, calls, messages, hold, emit, userStore, changeIdentity, syncProps, selectGif } = setup()
    const gate = hold(stage)
    const uploading = selectGif('old.gif')
    await gate.entered.promise
    const expected = stages.slice(0, stages.indexOf(stage) + 1).map(item => ({ stage: item, key: 'avatars/old.gif' }))
    expect(calls).toEqual(expected)
    changeIdentity()
    gate.resolve()
    await uploading
    expect(calls).toEqual(expected)
    expect(emit).not.toHaveBeenCalled()
    expect(messages.success).not.toHaveBeenCalled()
    expect(userStore.profile?.avatar).toBe('avatars/seed-new.gif')
    syncProps()
    expect(page.avatarUrl.value).toBe('/api/v1/files/avatars/seed-new.gif')
    expect(page.uploading.value).toBe(false)
  })

  it('旧上传失败和 finally 不覆盖新身份进行中的上传', async () => {
    const { page, messages, hold, emit, userStore, changeIdentity, syncProps, selectGif } = setup()
    const oldPut = hold('put')
    const uploadingOld = selectGif('old.gif')
    await oldPut.entered.promise
    changeIdentity()
    syncProps()
    const newBind = hold('bind')
    const uploadingNew = selectGif('new.gif')
    await newBind.entered.promise
    expect(page.uploading.value).toBe(true)
    oldPut.reject(new Error('旧直传失败'))
    await uploadingOld
    expect(page.uploading.value).toBe(true)
    expect(messages.error).not.toHaveBeenCalled()
    expect(emit).not.toHaveBeenCalled()
    newBind.resolve()
    await uploadingNew
    expect(page.uploading.value).toBe(false)
    expect(userStore.profile?.avatar).toBe('/api/v1/files/avatars/new.gif')
  })

  it.each(['presign', 'confirm', 'bind'] as const)('新会话不接收旧 %s 错误提示', async stage => {
    const { hold, messages, changeIdentity, selectGif } = setup()
    const operation = hold(stage)
    const uploading = selectGif('old.gif')
    await operation.entered.promise
    changeIdentity()
    operation.reject(httpError(403, '旧会话的错误'))
    await uploading
    expect(messages.error).not.toHaveBeenCalled()
  })

  it('裁剪回包失效时不开始上传', async () => {
    const { page, calls, changeIdentity, canvasBlob } = setup()
    page.cropImgRef.value = { complete: true }
    await page.onFileChange({ raw: new File(['image'], 'old.png', { type: 'image/png' }) })
    await settle()
    const uploading = page.confirmCrop()
    expect(page.uploading.value).toBe(true)
    changeIdentity()
    canvasBlob.resolve(new Blob(['jpeg'], { type: 'image/jpeg' }))
    await uploading
    expect(calls).toEqual([])
    expect(page.cropVisible.value).toBe(false)
  })

  it('正常裁剪延迟挂载的图片后上传 JPEG 并关闭对话框', async () => {
    const { page, calls, userStore, canvasBlob } = setup()
    await page.onFileChange({ raw: new File(['image'], 'old.png', { type: 'image/png' }) })
    await settle()
    page.cropImgRef.value = { complete: true }
    await settle()
    const uploading = page.confirmCrop()
    canvasBlob.resolve(new Blob(['jpeg'], { type: 'image/jpeg' }))
    await uploading
    expect(calls).toEqual(stages.map(stage => ({ stage, key: 'avatars/avatar.jpg' })))
    expect(userStore.profile?.avatar).toBe('/api/v1/files/avatars/avatar.jpg')
    expect(page.cropVisible.value).toBe(false)
  })

  it('关闭裁剪框后，旧画布回包不启动上传或盖掉新头像', async () => {
    const { page, calls, selectGif, canvasBlob, userStore } = setup()
    page.cropImgRef.value = { complete: true }
    await page.onFileChange({ raw: new File(['image'], 'old.png', { type: 'image/png' }) })
    await settle()
    const uploadingOld = page.confirmCrop()
    expect(page.uploading.value).toBe(true)
    page.cropVisible.value = false
    const uploadingAfterCancel = page.uploading.value
    await selectGif('new.gif')
    canvasBlob.resolve(new Blob(['jpeg'], { type: 'image/jpeg' }))
    await uploadingOld
    expect(calls).toEqual(stages.map(stage => ({ stage, key: 'avatars/new.gif' })))
    expect(uploadingAfterCancel).toBe(false)
    expect(userStore.profile?.avatar).toBe('/api/v1/files/avatars/new.gif')
  })

  it('请求会话代次变化时即使资料未更新也忽略旧绑定回包', async () => {
    const { page, messages, hold, emit, userStore, selectGif } = setup()
    const binding = hold('bind')
    const uploading = selectGif('old.gif')
    await binding.entered.promise
    tokenStorage.clearTokens()
    const stillUploading = page.uploading.value
    binding.resolve()
    await uploading
    expect(stillUploading).toBe(false)
    expect(emit).not.toHaveBeenCalled()
    expect(messages.success).not.toHaveBeenCalled()
    expect(userStore.profile?.avatar).toBe('avatars/seed-old.gif')
  })

  it('同账号重新登录后，新绑定先返回时保留新会话头像', async () => {
    const { messages, hold, emit, userStore, changeIdentity, selectGif } = setup()
    const oldBinding = hold('bind')
    const uploadingOld = selectGif('old.gif')
    await oldBinding.entered.promise
    changeIdentity(oldOwner)
    await selectGif('new.gif')
    oldBinding.resolve()
    await uploadingOld
    expect(userStore.profile?.avatar).toBe('/api/v1/files/avatars/new.gif')
    expect(emit).toHaveBeenCalledTimes(1)
    expect(messages.success).toHaveBeenCalledTimes(1)
  })

  it('离开个人资料页后，同账号已确认的绑定同步到资料并省略页面提示', async () => {
    const { lifecycle, messages, hold, emit, userStore, selectGif } = setup()
    const binding = hold('bind')
    const uploading = selectGif('old.gif')
    await binding.entered.promise
    lifecycle.deactivate()
    binding.resolve()
    await uploading
    expect(messages.success).not.toHaveBeenCalled()
    expect(emit).toHaveBeenCalledTimes(1)
    expect(userStore.profile?.avatar).toBe('/api/v1/files/avatars/old.gif')
  })

  it('重新激活页面后，旧绑定迟到不能盖掉新操作已显示的头像', async () => {
    const { lifecycle, messages, hold, userStore, selectGif } = setup()
    const oldBinding = hold('bind')
    const uploadingOld = selectGif('old.gif')
    await oldBinding.entered.promise
    lifecycle.deactivate()
    lifecycle.activate()
    await selectGif('new.gif')
    oldBinding.resolve()
    await uploadingOld
    expect(userStore.profile?.avatar).toBe('/api/v1/files/avatars/new.gif')
    expect(messages.success).toHaveBeenCalledTimes(1)
  })

  it('头像绑定成功后，较早的资料读取保留新头像', async () => {
    const { calls, userStore, selectGif, startProfileRead } = setup()
    const { read, entered, saving } = startProfileRead()
    await entered
    await selectGif('old.gif')
    expect(calls.map(call => call.stage)).toEqual(stages)
    read.resolve({ ...oldOwner, real_name: '读回的姓名' })
    await saving
    expect(userStore.profile?.real_name).toBe('读回的姓名')
    expect(userStore.profile?.avatar).toBe('/api/v1/files/avatars/old.gif')
  })

  it('旧会话的资料响应不覆盖新账号的资料和头像', async () => {
    const { userStore, messages, changeIdentity, startProfileRead } = setup()
    const { read, entered, saving } = startProfileRead()
    await entered
    changeIdentity()
    read.resolve(oldOwner)
    await saving
    expect(userStore.profile).toEqual(newOwner)
    expect(messages.success).not.toHaveBeenCalled()
  })

  it('另一个个人资料实例完成绑定后，较早的资料响应保留新头像', async () => {
    const { userStore, startProfileRead, lifecycle } = setup()
    const { read, entered, saving } = startProfileRead()
    await entered
    lifecycle.deactivate()
    await setup(userStore).selectGif('new.gif')
    read.resolve({ ...oldOwner, real_name: '读回的姓名' })
    await saving
    expect(userStore.profile?.real_name).toBe('读回的姓名')
    expect(userStore.profile?.avatar).toBe('/api/v1/files/avatars/new.gif')
  })

  it('当前身份完成上传后更新资料和头像并显示成功', async () => {
    const { page, calls, messages, emit, userStore, syncProps, selectGif } = setup()
    await selectGif('old.gif')
    expect(calls).toEqual(stages.map(stage => ({ stage, key: 'avatars/old.gif' })))
    expect(userStore.profile?.avatar).toBe('/api/v1/files/avatars/old.gif')
    syncProps()
    expect(page.avatarUrl.value).toBe('/api/v1/files/avatars/old.gif')
    expect(emit).toHaveBeenCalledTimes(1)
    expect(messages.success).toHaveBeenCalledTimes(1)
    expect(page.uploading.value).toBe(false)
  })

  it('上传的网关请求携带启动会话，由上传组件处理错误提示', async () => {
    const { selectGif } = setup()
    const generation = tokenStorage.getSessionGeneration()
    await selectGif('old.gif')
    expect(vi.mocked(request.post).mock.calls.map(call => call[2])).toEqual([
      { _sessionGeneration: generation, _silentError: true },
      { _sessionGeneration: generation, _silentError: true },
      { _sessionGeneration: generation, _silentError: true },
    ])
  })

  it('当前身份的网关失败会显示一次服务端原因', async () => {
    const { page, calls, messages, hold, emit, userStore, selectGif } = setup()
    const confirming = hold('confirm')
    const uploading = selectGif('old.gif')
    await confirming.entered.promise
    confirming.reject(httpError(400, '头像格式不支持'))
    await uploading
    expect(messages.error).toHaveBeenCalledExactlyOnceWith('头像格式不支持')
    expect(messages.success).not.toHaveBeenCalled()
    expect(emit).not.toHaveBeenCalled()
    expect(calls.map(call => call.stage)).toEqual(['presign', 'put', 'confirm'])
    expect(userStore.profile?.avatar).toBe('avatars/seed-old.gif')
    expect(page.uploading.value).toBe(false)
  })
})

describe('无会话 scope 的附件直传', () => {
  it.each([
    ['ticket_attachment', '19'],
    ['attachment_create', undefined],
    ['richtext_create', undefined],
  ] as const)('保留 %s 请求参数和返回值', async (purpose, ticketId) => {
    const { put } = setup()
    const file = new File(['file'], 'sample.pdf', { type: 'application/pdf' })
    const result = await storage.uploadAndConfirm(file, purpose, ticketId)
    const ticket = ticketId ? { ticket_id: ticketId } : {}
    expect(request.post).toHaveBeenCalledTimes(2)
    expect(request.post).toHaveBeenNthCalledWith(1, '/api/v1/storage/presign/upload', {
      purpose, file_name: 'sample.pdf', mime_type: 'application/pdf', size_bytes: '4', ...ticket,
    })
    expect(put).toHaveBeenCalledExactlyOnceWith('https://storage.example.invalid/tickets/sample.pdf', {
      method: 'PUT', headers: {}, body: file,
    })
    expect(request.post).toHaveBeenNthCalledWith(2, '/api/v1/tickets/attachments/confirm', {
      object_key: 'tickets/sample.pdf', ...ticket,
    })
    expect(result).toMatchObject({ object_key: 'tickets/sample.pdf', purpose, status: 'confirmed' })
  })

  it('保留 PUT HTTP 错误，且不发送确认', async () => {
    const { put } = setup()
    put.mockResolvedValueOnce(new Response(null, { status: 503 }))
    const file = new File(['file'], 'sample.pdf', { type: 'application/pdf' })
    await expect(storage.uploadAndConfirm(file, 'ticket_attachment', '19')).rejects.toThrow('直传失败 HTTP 503')
    expect(request.post).toHaveBeenCalledTimes(1)
  })

  it('原样传出确认错误', async () => {
    const { hold } = setup()
    const confirm = hold('confirm')
    const file = new File(['file'], 'sample.pdf', { type: 'application/pdf' })
    const error = httpError(403, '合成附件确认错误')
    const result = expect(storage.uploadAndConfirm(file, 'ticket_attachment', '19')).rejects.toBe(error)
    await confirm.entered.promise
    confirm.reject(error)
    await result
    expect(request.post).toHaveBeenNthCalledWith(2, '/api/v1/tickets/attachments/confirm', {
      object_key: 'tickets/sample.pdf', ticket_id: '19',
    })
  })
})
