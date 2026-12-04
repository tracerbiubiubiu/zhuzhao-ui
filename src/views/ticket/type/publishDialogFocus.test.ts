import * as elementPlus from 'element-plus'
import * as vue from 'vue'
import { afterEach, describe, expect, it, vi } from 'vitest'
// 页面模板经 require('element-plus') 解析组件——须映射真实命名空间，仅消息/确认框打桩。
const message = { success: vi.fn(), error: vi.fn(), warning: vi.fn() }
const confirm = vi.fn(async () => 'confirm')
const elementPlusLib = { ...elementPlus, ElMessage: message, ElMessageBox: { confirm } }
import { deferred, findNode, preparePage, renderPage, setupPage, settle } from '@/test/sfcHarness'
import * as contract from '@/components/FlowGraphDesigner/contract'
import * as graphTypes from '@/components/FlowGraphDesigner/types'
import * as lint from '@/components/FlowGraphDesigner/lint'
import * as designer from '@/components/FormDesigner/useDesigner'
import * as schema from '@/components/FormDesigner/schemaAdapter'
import * as fieldTypes from '@/components/FormDesigner/types'
import { definitionPublicationPermission, readDraftRevision, readPublicationBaseline } from '@/api/ticket/definitionPublication'
import * as definitionPublication from './definitionPublication'
import * as configPromotion from './configPromotion'
import { configPromotionImportPermission, configPromotionManagePermission } from '@/api/ticket/configPromotion'
import * as meta from './transitionMeta'
import * as publishFocusReal from './publishFocus'
import source from './index.vue?raw'

vi.mock('@vea/request', () => ({ default: {} }))

preparePage(source)

const target = { id: '11', code: 'sample', name: '合成工单', version: 2, draft_revision: '9007199254740993', current_published_version: null }
const plan: { plan_id: string; plan_hash: string; warnings: { id?: string; message: string }[]; errors: { message: string }[] } = {
  plan_id: 'plan-1', plan_hash: 'hash-1', warnings: [], errors: [],
}
const receipt = { changed: true, definition_ref: { type_code: 'sample', definition_version: '1', definition_hash: 'published-hash' } }
const conflict = { response: { status: 409, data: { code: 10006, message: '配置已变化' } } }
const scopes: vue.EffectScope[] = []
afterEach(() => scopes.splice(0).forEach(scope => scope.stop()))

/**
 * 发布流程规则弹框（/#/tickets/types）的定点回归：
 * - 受控断言：真实模板 vnode 上的宽度、按钮态、Esc/关闭协议与焦点认领接线；
 * - 像素与真实浏览器行为（390×844 可见性、真实 Tab/Esc）由独立浏览器验收负责，
 *   本文件不宣称像素或浏览器实测。
 */
function publishFixture(opts?: { controlledTicks?: boolean }) {
  const pendingTicks: Array<() => void> = []
  // 保焦与容器解析走真实实现（容器接焦必须真发生），只打桩认焦记录与焦点注入。
  const focusBridge = {
    ...publishFocusReal,
    claimDialogFocus: vi.fn<(state: unknown, els: unknown, current: unknown, container: unknown) => string | null>(() => null),
    currentFocusOwner: vi.fn<() => unknown>(() => null),
  }
  const api = {
    listTicketTypesApi: vi.fn(async () => []), listTicketTemplatesApi: vi.fn(async () => []),
    getTicketTypeFieldsApi: vi.fn(async () => []), listTicketsApi: vi.fn(async () => ({ total: 0 })),
    createTicketTypeApi: vi.fn(), updateTicketTypeApi: vi.fn(), deleteTicketTypeApi: vi.fn(),
    replaceTicketTypeFieldsApi: vi.fn(), createTicketTemplateApi: vi.fn(), updateTicketTemplateApi: vi.fn(), deleteTicketTemplateApi: vi.fn(),
  }
  const publicationApi = {
    definitionPublicationPermission, readDraftRevision, readPublicationBaseline,
    listPublicationDraftsApi: vi.fn(async () => [target]),
    planDefinitionPublicationApi: vi.fn(async () => plan),
    publishDefinitionApi: vi.fn(async () => receipt),
  }
  const libs: Record<string, unknown> = {
    vue: {
      ...vue,
      onDeactivated: () => {}, onBeforeUnmount: () => {},
      ...(opts?.controlledTicks ? {
      nextTick: (fn?: () => void) => {
        let done!: () => void
        const p = new Promise<void>((resolve) => { done = resolve })
        pendingTicks.push(() => { done(); fn?.() })
        return p
      },
    } : {}),
    },
    '@vea/hooks': { useTableFit: () => {} },
    'vue-router': {
      useRouter: () => ({ currentRoute: vue.ref({ fullPath: '/tickets/types' }), push: vi.fn(), back: vi.fn(), options: { history: { state: {} } } }),
      onBeforeRouteLeave: () => {},
    },
    '@/utils/int64': { compareInt64Desc: () => 0 },
    'element-plus': elementPlusLib,
    '@tanstack/vue-query': { useQueryClient: () => ({ invalidateQueries: vi.fn() }), useQuery: () => ({ data: vue.ref([]) }) },
    '@/common/auth': { usePermission: () => ({ hasPerm: () => true }) },
    '@/common/auth/tokenStorage': { getSessionGeneration: () => 1 },
    '@/api/ticket/definitionPublication': publicationApi, './definitionPublication': definitionPublication,
    '@/api/ticket/configPromotion': {
      configPromotionImportPermission, configPromotionManagePermission,
      exportTicketPromotionApi: vi.fn(), planTicketPromotionApi: vi.fn(), applyTicketPromotionApi: vi.fn(), reviewTicketPromotionApi: vi.fn(),
    },
    './configPromotion': configPromotion, './ConfigPromotionDialog.vue': {},
    '@/api/ticket/operationKey': { newTicketOperationKey: () => 'operation-1' },
    '@/api/ticket': api, '@/api/system/org': { getOrgTreeApi: vi.fn(async () => []) },
    '@/components/FormDesigner/index.vue': {}, '@/components/FlowGraphDesigner/index.vue': {},
    '@/components/FormDesigner/useDesigner': designer, '@/components/FormDesigner/schemaAdapter': schema,
    '@/components/FormDesigner/types': fieldTypes, '@/components/FlowGraphDesigner/contract': contract,
    '@/components/FlowGraphDesigner/lint': lint, '@/components/FlowGraphDesigner/types': graphTypes,
    './transitionMeta': meta, './publishFocus': focusBridge,
  }
  const { page } = setupPage(source, libs as never)
  return { page, api, publicationApi, focusBridge, pendingTicks, flushTicks: () => { while (pendingTicks.length) pendingTicks.shift()!() } }
}

/** 断言前取最近一次认焦接线调用（state 为活 reactive 对象，读值以断言时刻为准）。 */
function claimLastCall(bridge: { claimDialogFocus: { mock: { lastCall: unknown } } }): [any, any, any, any] {
  const call = bridge.claimDialogFocus.mock.lastCall
  expect(call, '应已发生认焦接线').toBeDefined()
  return call as [any, any, any, any]
}

function publishDialog(page: unknown) {
  const dialog = findNode(renderPage(source, page), (node: any) => node.type === elementPlus.ElDialog)
  expect(dialog, '发布弹框应渲染（模板首个 el-dialog）').toBeDefined()
  return dialog as any
}

function dialogDefaultRoot(page: unknown) {
  const slots = (publishDialog(page).children ?? {}) as Record<string, unknown>
  const nodes = (typeof slots.default === 'function' ? (slots.default as () => unknown[])() : slots.default ?? []) as any[]
  return nodes[0]
}

function footerButtons(page: unknown) {
  const slots = (publishDialog(page).children ?? {}) as Record<string, unknown>
  const nodes = (typeof slots.footer === 'function' ? (slots.footer as () => unknown[])() : slots.footer ?? []) as any[]
  return nodes.filter((node) => node?.type === elementPlus.ElButton)
}

function footerTexts(page: unknown) {
  return footerButtons(page).map((node) => vnodeText(node))
}

function vnodeText(node: unknown): string {
  if (node == null || typeof node === 'boolean') return ''
  if (typeof node === 'string' || typeof node === 'number') return String(node)
  if (Array.isArray(node)) return node.map(vnodeText).join('')
  const item = node as { children?: unknown }
  if (typeof item.children === 'function') return vnodeText((item.children as () => unknown)())
  if (item.children && typeof item.children === 'object' && typeof (item.children as { default?: unknown }).default === 'function')
    return vnodeText((item.children as { default: () => unknown }).default())
  return vnodeText(item.children)
}

/** 真实 DOM 次序替身：owner 挂在容器内；patch 模拟 v-if 移除/禁用与焦点落点切换。 */
function domLike(ownerId: string) {
  const body = { tag: 'body' }
  const owner: { id: string; isConnected: boolean; disabled: boolean } = { id: ownerId, isConnected: true, disabled: false }
  const external = { id: 'other-dialog-button' }
  let attached = true
  let active: unknown = owner
  const container = {
    focus: vi.fn(),
    contains: (n: unknown) => attached && n === owner,
  }
  return {
    body, owner, external, container,
    active: () => active,
    patchRemoval() { attached = false; owner.isConnected = false; active = body },
    patchDisable() { owner.disabled = true; active = body },
    patchExternal() { attached = false; owner.isConnected = false; active = external },
  }
}

function withBodyDom<T>(dom: ReturnType<typeof domLike>, fn: () => Promise<T>): Promise<T> {
  Object.defineProperty(globalThis, 'document', { value: { activeElement: undefined, body: dom.body }, configurable: true, writable: true })
  return fn().finally(() => { delete (globalThis as { document?: unknown }).document })
}

async function openPlan(page: any) {
  await page.publication.open(target)
  await settle()
}

describe('发布流程规则弹框（受控模板断言）', () => {
  it('宽度沿用窄屏上限约定：620 上限、390 视口不溢出（受控断言，像素留浏览器验收）', () => {
    const { page } = publishFixture()
    expect(publishDialog(page).props.width).toBe('min(620px, calc(100% - 24px))')
  })

  it('计划就绪认焦确认发布：接线传入就绪态、确认按钮 ref 与当前焦点', async () => {
    const { page, focusBridge } = publishFixture()
    const confirmFocus = vi.fn()
    expect((page as any).publishConfirmRef, '候选应暴露确认按钮 ref').toBeDefined()
    ;(page as any).publishConfirmRef.value = { focus: confirmFocus }
    await openPlan(page)
    await settle()
    expect(focusBridge.claimDialogFocus).toHaveBeenCalled()
    const [state, els, current] = claimLastCall(focusBridge)
    expect(state.plan).toEqual(plan)
    expect(state.error).toBe('')
    expect(els.confirm).toBe((page as any).publishConfirmRef.value)
    expect(current).toBeNull()
  })

  it('计划含未确认告警时接线传入告警复核 ref', async () => {
    const { page, publicationApi, focusBridge } = publishFixture()
    publicationApi.planDefinitionPublicationApi.mockResolvedValueOnce({ ...plan, warnings: [{ id: 'warn-1', message: '合成告警' }] })
    expect((page as any).publishWarningsRef, '候选应暴露告警复核框 ref').toBeDefined()
    ;(page as any).publishWarningsRef.value = { focus: vi.fn() }
    await openPlan(page)
    await settle()
    const [, els] = claimLastCall(focusBridge)
    expect(els.warnings).toBe((page as any).publishWarningsRef.value)
  })

  it('拒绝态：重新预览可用、确认禁用、错误上屏，安定后接线认焦重新预览', async () => {
    const { page, publicationApi, focusBridge } = publishFixture()
    publicationApi.publishDefinitionApi.mockRejectedValueOnce(conflict)
    expect((page as any).publishRePreviewRef, '候选应暴露重新预览按钮 ref').toBeDefined()
    const rePreviewFocus = vi.fn()
    ;(page as any).publishRePreviewRef.value = { focus: rePreviewFocus }
    await openPlan(page)
    focusBridge.claimDialogFocus.mockClear()
    await page.publication.submit()
    await settle()
    expect(focusBridge.claimDialogFocus).toHaveBeenCalled()
    const [state, els, current] = claimLastCall(focusBridge)
    expect(state.plan).toBeNull()
    expect(state.error).toContain('草稿或发布版本已变化')
    expect(els.rePreview).toBe((page as any).publishRePreviewRef.value)
    expect(current).toBeNull()
    // 真实模板按钮态（受控）：可键盘重新预览的载体
    expect(footerTexts(page)).toEqual(['关闭', '刷新后重新预览', '确认发布'])
    const footer = footerButtons(page)
    expect(footer.find((node) => vnodeText(node) === '刷新后重新预览').props.disabled).toBeFalsy()
    expect(footer.find((node) => vnodeText(node) === '确认发布').props.disabled).toBe(true)
    const alert = findNode(dialogDefaultRoot(page), (node: any) => node.type === elementPlus.ElAlert)
    expect(alert, '拒绝态错误告警应上屏').toBeDefined()
    expect(alert.props.title).toContain('草稿或发布版本已变化')
  })

  it('成功态：确认消失、关闭可用，接线认焦关闭（成功后可键盘关闭）', async () => {
    const { page, focusBridge } = publishFixture()
    expect((page as any).publishCloseRef, '候选应暴露关闭按钮 ref').toBeDefined()
    ;(page as any).publishCloseRef.value = { focus: vi.fn() }
    await openPlan(page)
    focusBridge.claimDialogFocus.mockClear()
    await page.publication.submit()
    await settle()
    const [state, els] = claimLastCall(focusBridge)
    expect(state.receipt).toEqual(receipt)
    expect(els.close).toBe((page as any).publishCloseRef.value)
    expect(footerTexts(page)).toEqual(['关闭'])
    expect(footerButtons(page)[0].props.disabled).toBeFalsy()
  })

  it('在途提交被关闭：安定后接线收到 visible=false（不认领由 claim 守卫保证）', async () => {
    const { page, publicationApi, focusBridge } = publishFixture()
    const pending = deferred<typeof receipt>()
    publicationApi.publishDefinitionApi.mockReturnValueOnce(pending.promise)
    await openPlan(page)
    focusBridge.claimDialogFocus.mockClear()
    const submitting = page.publication.submit()
    await settle()
    expect(focusBridge.claimDialogFocus, 'saving 在途不认领').not.toHaveBeenCalled()
    page.publication.close()
    await settle()
    expect(focusBridge.claimDialogFocus).toHaveBeenCalledTimes(1)
    const [state] = claimLastCall(focusBridge)
    expect(state.visible).toBe(false)
    pending.resolve(receipt)
    await submitting
    await settle()
    expect(focusBridge.claimDialogFocus, '旧回包不产生第二次接线').toHaveBeenCalledTimes(1)
  })

  it('在途提交切换目标：旧回包接线收到新目标的 planning 态（不抢焦由 claim 守卫保证）', async () => {
    const { page, publicationApi, focusBridge } = publishFixture()
    const pending = deferred<typeof receipt>()
    publicationApi.publishDefinitionApi.mockReturnValueOnce(pending.promise)
    await openPlan(page)
    focusBridge.claimDialogFocus.mockClear()
    const submitting = page.publication.submit()
    await settle()
    const next = { ...target, id: '12', code: 'sample2', name: '另一类型' }
    const refreshPending = deferred()
    publicationApi.listPublicationDraftsApi.mockReturnValueOnce(refreshPending.promise as never)
    const reopening = page.publication.open(next)
    await settle()
    const [state] = claimLastCall(focusBridge)
    expect(state.visible).toBe(true)
    expect(state.target.code).toBe('sample2')
    expect(state.planning).toBe(true)
    refreshPending.resolve([next])
    await reopening
    await settle()
    pending.resolve(receipt)
    await submitting
    await settle()
    const [settled] = claimLastCall(focusBridge)
    expect(settled.target.code).toBe('sample2')
    expect(settled.planning).toBe(false)
    expect(settled.plan).toEqual(plan)
  })

  it('焦点被他处持有时接线原样传入 current（认领守卫在 claim 内判定）', async () => {
    const { page, focusBridge } = publishFixture()
    const holder = { focus: vi.fn() }
    focusBridge.currentFocusOwner.mockReturnValue(holder)
    await openPlan(page)
    await settle()
    const [, , current] = claimLastCall(focusBridge)
    expect(current).toBe(holder)
  })

  it('在途接管正例（禁用形态）：确认发布置 disabled 落 BODY 后容器已接焦', async () => {
    const { page, publicationApi, focusBridge } = publishFixture()
    const dom = domLike('confirm-button')
    ;(page as any).publishDialogRef.value = { dialogContentRef: { $el: dom.container } }
    focusBridge.currentFocusOwner.mockImplementation(() => dom.active())
    const pending = deferred<typeof receipt>()
    publicationApi.publishDefinitionApi.mockReturnValueOnce(pending.promise)
    await openPlan(page)
    expect(dom.container.contains(dom.owner), 'patch 前归属成立').toBe(true)
    await withBodyDom(dom, async () => {
      const submitting = page.publication.submit()
      // flush 已排队：patch 在 flush（capture 已完成）之后、hold 的 nextTick 恢复之前执行
      void vue.nextTick(() => dom.patchDisable())
      await settle()
      expect(dom.container.focus, '等待期容器应已接焦（真实保焦实现，非桥调用计数）').toHaveBeenCalledOnce()
      pending.resolve(receipt)
      await submitting
      await settle()
    })
  })

  it('在途接管正例（移除形态）：重新预览挂起时 contains 翻转+detached+落 BODY，容器已接焦', async () => {
    const { page, publicationApi, focusBridge } = publishFixture()
    const dom = domLike('re-preview-button')
    ;(page as any).publishDialogRef.value = { dialogContentRef: { $el: dom.container } }
    focusBridge.currentFocusOwner.mockImplementation(() => dom.active())
    publicationApi.publishDefinitionApi.mockRejectedValueOnce(conflict)
    await openPlan(page)
    await page.publication.submit()
    await settle()
    expect(dom.container.contains(dom.owner), 'patch 前归属成立（旧按钮仍在树）').toBe(true)
    const refreshPending = deferred()
    publicationApi.listPublicationDraftsApi.mockReturnValueOnce(refreshPending.promise as never)
    await withBodyDom(dom, async () => {
      const refreshing = page.publication.refresh()
      void vue.nextTick(() => dom.patchRemoval())
      await settle()
      expect(dom.container.focus, '重新预览挂起（planning 在途）容器应已接焦').toHaveBeenCalledOnce()
      refreshPending.resolve([target])
      await refreshing
      await settle()
    })
  })

  it('初开反例：原触发者在框外，容器不接焦', async () => {
    const { page, focusBridge } = publishFixture()
    const trigger = { id: 'row-publish-rule-button' }
    const container = { focus: vi.fn(), contains: () => false }
    ;(page as any).publishDialogRef.value = { dialogContentRef: { $el: container } }
    focusBridge.currentFocusOwner.mockReturnValue(trigger)
    await page.publication.open(target)
    await settle()
    expect(container.focus, '初开不接管（原入口在框外，仍由原 focus-trap 记住入口）').not.toHaveBeenCalled()
  })

  it('在途反例（外部焦点）：回包前 caller 已持他框焦点，不接容器', async () => {
    const { page, publicationApi, focusBridge } = publishFixture()
    const dom = domLike('confirm-button')
    ;(page as any).publishDialogRef.value = { dialogContentRef: { $el: dom.container } }
    focusBridge.currentFocusOwner.mockImplementation(() => dom.active())
    const pending = deferred<typeof receipt>()
    publicationApi.publishDefinitionApi.mockReturnValueOnce(pending.promise)
    await openPlan(page)
    await withBodyDom(dom, async () => {
      const submitting = page.publication.submit()
      void vue.nextTick(() => dom.patchExternal())
      await settle()
      expect(dom.container.focus, '外部持焦不接管').not.toHaveBeenCalled()
      pending.resolve(receipt)
      await submitting
      await settle()
    })
  })

  it('在途反例（已关闭）：挂起期间弹框被关闭，容器不接焦', async () => {
    const { page, publicationApi, focusBridge } = publishFixture()
    const dom = domLike('re-preview-button')
    ;(page as any).publishDialogRef.value = { dialogContentRef: { $el: dom.container } }
    focusBridge.currentFocusOwner.mockImplementation(() => dom.active())
    publicationApi.publishDefinitionApi.mockRejectedValueOnce(conflict)
    await openPlan(page)
    await page.publication.submit()
    await settle()
    const refreshPending = deferred()
    publicationApi.listPublicationDraftsApi.mockReturnValueOnce(refreshPending.promise as never)
    await withBodyDom(dom, async () => {
      const refreshing = page.publication.refresh()
      void vue.nextTick(() => dom.patchRemoval())
      page.publication.close()
      await settle()
      expect(dom.container.focus, '关闭后不接管').not.toHaveBeenCalled()
      refreshPending.resolve([target])
      await refreshing
      await settle()
    })
  })

  it('页面局部 Tab 边界接线：容器挂监听并回绕，ref 清空时卸载', async () => {
    const { page, focusBridge } = publishFixture()
    const close = { tagName: 'BUTTON', className: 'el-button', textContent: '关闭', tabIndex: 0, disabled: false, focus: vi.fn() }
    const confirm = { tagName: 'BUTTON', className: 'el-button', textContent: '确认发布', tabIndex: 0, disabled: false, focus: vi.fn() }
    const container = {
      tagName: 'DIV', className: 'el-dialog', tabIndex: -1,
      querySelectorAll: (selector: string) => (selector === '*' ? [close, confirm] : []),
      addEventListener: vi.fn(), removeEventListener: vi.fn(),
    }
    ;(page as any).publishDialogRef.value = { dialogContentRef: { $el: container } }
    await openPlan(page)
    await settle()
    const registered = container.addEventListener.mock.calls.filter(([type]) => type === 'keydown')
    expect(registered.length, '边界应挂到容器').toBeGreaterThan(0)
    const handler = registered[0][1] as (e: unknown) => void
    focusBridge.currentFocusOwner.mockReturnValue(confirm)
    const leakEvent = { key: 'Tab', shiftKey: false, defaultPrevented: false, preventDefault: vi.fn() }
    handler(leakEvent)
    expect(leakEvent.preventDefault, 'EP 未回绕时边界补位').toHaveBeenCalledOnce()
    expect(close.focus).toHaveBeenCalledOnce()
    page.publication.close()
    await settle()
    expect(container.removeEventListener, '弹框关闭即卸载').toHaveBeenCalled()
  })

  it('关框后到点的挂载回调复核 visible：不把边界挂到隐藏容器上', async () => {
    const { page, flushTicks } = publishFixture({ controlledTicks: true })
    const container = {
      tagName: 'DIV', className: 'el-dialog', tabIndex: -1,
      querySelectorAll: () => [],
      addEventListener: vi.fn(), removeEventListener: vi.fn(),
    }
    ;(page as any).publishDialogRef.value = { dialogContentRef: { $el: container } }
    ;(page as any).publication.state.visible = true
    await settle()
    expect(container.addEventListener, '可见时挂载已排队但尚未执行（受控 nextTick）').not.toHaveBeenCalled()
    page.publication.close()
    await settle()
    flushTicks()
    expect(container.addEventListener, '关框后到点的挂载回调必须复核 visible 并放弃').not.toHaveBeenCalled()
    ;(page as any).publication.state.visible = true
    await settle()
    flushTicks()
    expect(container.addEventListener, '再次可见时照常挂载').toHaveBeenCalled()
  })

  it('Esc 与关闭协议保持：在途禁 Esc/隐关闭，空闲允许（受控模板断言）', async () => {
    const { page, publicationApi } = publishFixture()
    await openPlan(page)
    const idle = publishDialog(page).props
    expect(idle['close-on-press-escape']).toBe(true)
    expect(idle['show-close']).toBe(true)
    expect(idle['close-on-click-modal']).toBe(false)
    const pending = deferred<typeof receipt>()
    publicationApi.publishDefinitionApi.mockReturnValueOnce(pending.promise)
    const submitting = page.publication.submit()
    await settle()
    const saving = publishDialog(page).props
    expect(saving['close-on-press-escape']).toBe(false)
    expect(saving['show-close']).toBe(false)
    expect(footerButtons(page).find((node) => vnodeText(node) === '关闭').props.disabled).toBe(true)
    expect(footerButtons(page).find((node) => vnodeText(node) === '确认发布').props.loading).toBe(true)
    pending.resolve(receipt)
    await submitting
    await settle()
    expect(publishDialog(page).props['close-on-press-escape']).toBe(true)
  })
})

/** 收集全部匹配 vnode（findNode 只回首个且不进组件 slots；弹框内容断言需逐个下钻）。 */
function findAllNodes(node: any, predicate: (node: any) => boolean, out: any[] = []): any[] {
  if (Array.isArray(node)) { node.forEach((child) => findAllNodes(child, predicate, out)); return out }
  if (!node || typeof node !== 'object') return out
  if (predicate(node)) out.push(node)
  const children = node.children
  if (Array.isArray(children)) for (const child of children) findAllNodes(child, predicate, out)
  else if (typeof children === 'function') findAllNodes(children(), predicate, out)
  else if (children && typeof children === 'object') {
    for (const slot of Object.values(children)) {
      if (typeof slot === 'function') {
        // 深钻时无关子树（如懒加载表格槽）可能在纯 vnode 渲染环境取不到绑定，跳过即可
        try { findAllNodes((slot as () => unknown)(), predicate, out) } catch { /* 与断言无关的子树 */ }
      } else if (slot != null && !Array.isArray(slot) && typeof slot === 'object') findAllNodes(slot, predicate, out)
    }
  }
  return out
}

// 隐式关闭守卫接线与 JSON 校验错误关联的真实模板断言。
// 行为细节（留/弃、焦点移动）由 stableTarget.test.ts 承载；真实 Esc/Tab 与焦点落点由浏览器验收负责。
describe('类型/字段弹框关闭守卫接线与 JSON 错误关联（受控模板断言）', () => {
  const typeRow = { id: '101', code: 'sample', name: '合成类型', description: '', is_active: true, version: 1, states: ['open', 'assigned', 'closed'], transitions: { open: ['assigned', 'closed'], assigned: ['closed'], closed: ['open'] }, transition_meta: {} }

  it('类型/字段/模板弹框经 before-close 守卫隐式关闭；发布弹框不挂守卫', () => {
    const { page } = publishFixture()
    ;(page as any).openTypeEdit(typeRow)
    const dialogs = findAllNodes(renderPage(source, page), (node: any) => node.type === elementPlus.ElDialog)
    expect(dialogs.length).toBe(4)
    const guarded = dialogs.filter((node) => typeof node.props['before-close'] === 'function')
    expect(guarded.length, '类型/字段/模板三个弹框挂守卫').toBe(3)
    const typeDialog = dialogs.find((node) => node.props.width === '600px' || node.props.width === '980px')
    expect(typeDialog?.props['before-close'], '类型弹框守卫=guardTypeClose').toBe((page as any).guardTypeClose)
    const fieldsDialog = dialogs.find((node) => String(node.props.title ?? '').startsWith('字段配置 — '))
    expect(fieldsDialog?.props['before-close'], '字段弹框守卫=guardFieldsClose').toBe((page as any).guardFieldsClose)
    const tplDialog = dialogs.find((node) => node.props.title === '新建模板' || node.props.title === '编辑模板')
    expect(tplDialog?.props['before-close'], '模板弹框守卫=guardTplClose').toBe((page as any).guardTplClose)
    const publishDialogNode = dialogs.find((node) => node.props.title === '发布流程规则')
    expect(publishDialogNode?.props['before-close'], '发布弹框协议已验收，不挂守卫').toBeUndefined()
  })

  it('JSON 校验错误关联：出错的 states/transitions 输入挂 aria-invalid 与 describedby，错误框带 id/role', () => {
    const { page } = publishFixture()
    ;(page as any).openTypeEdit(typeRow)
    ;(page as any).graphMode.value = 'json'
    ;(page as any).typeDialog.error = 'states 必须保留内置状态 "open"（建票、分派及关闭所需）'
    ;(page as any).typeDialog.errorFields = ['states', 'transitions']
    const tree = renderPage(source, page)
    const alert = findNode(tree, (node: any) => node.type === elementPlus.ElAlert && node.props?.id === 'type-dialog-error')
      ?? findAllNodes(tree, (node: any) => node.type === elementPlus.ElAlert && node.props?.id === 'type-dialog-error')[0]
    expect(alert, '错误框应有稳定 id 供 aria-describedby 关联').toBeDefined()
    expect(alert.props.role, '错误框以 alert 角色播报').toBe('alert')
    const linked = findAllNodes(tree, (node: any) => node.type === elementPlus.ElInput && node.props?.['aria-describedby'] === 'type-dialog-error')
    expect(linked.length, '两个 JSON 输入都关联错误框').toBe(2)
    for (const input of linked) expect(input.props['aria-invalid']).toBe('true')
  })

  it('无 JSON 错误时不挂 aria 关联（避免误导读屏）', () => {
    const { page } = publishFixture()
    ;(page as any).openTypeEdit(typeRow)
    ;(page as any).graphMode.value = 'json'
    const tree = renderPage(source, page)
    const linked = findAllNodes(tree, (node: any) => node.type === elementPlus.ElInput && node.props?.['aria-describedby'] === 'type-dialog-error')
    expect(linked.length).toBe(0)
    expect(findAllNodes(tree, (node: any) => node.type === elementPlus.ElAlert && node.props?.id === 'type-dialog-error').length).toBe(0)
  })
})
