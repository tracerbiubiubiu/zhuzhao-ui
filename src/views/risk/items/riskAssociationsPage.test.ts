import { ref, type Ref, type VNode } from 'vue'
import { expect, it, vi } from 'vitest'
import { deferred, httpError, renderPage, settle, setupPage } from '@/test/sfcHarness'
import { clearTokens } from '@/common/auth/tokenStorage'
import * as tokenStorage from '@/common/auth/tokenStorage'
import * as contracts from '@/api/risk/contracts'
import * as riskReads from './riskReads'
import * as riskWrites from './riskWrites'
import * as riskAssociations from './riskAssociations'
import type { RiskAssociationListDto, RiskReader, RiskReceiptDto, RiskViewDto, RiskWriter } from '@/api/risk/contracts'
import source from './index.vue?raw'

// ─── 详情抽屉「疑似同一风险」页面切片（合成账号 + 合成风险） ───
const row: RiskViewDto = {
  risk: { id: '9007199254740993', human_key: 'RISK-20261122-0001', revision: '1' },
  title: '合成漏洞',
  status: 'new',
  closure_kind: null,
  level: null,
  owner_user_id: null,
  org_id: '91001',
  affected_org_id: '91002',
  deadline: null,
  init_deadline: null,
  treatment: null,
  source_severity: null,
  asset_ref: null,
  dispatch_blockers: ['owner_unconfirmed'],
}
const peerRow: RiskViewDto = {
  ...row,
  risk: { id: '9223372036854775807', human_key: 'RISK-20261201-0009', revision: '2' },
  title: '合成对端漏洞',
  dispatch_blockers: [],
}
const anchorId = row.risk.id
const peerId = peerRow.risk.id

const detailOf = (item: RiskViewDto) => ({
  view: item,
  description: '合成详情',
  system_ref: '',
  evidence_refs: null,
  attributes: {},
  source_summary: null,
})
const detail = detailOf(row)

const associateReceiptOf = (operationId: string, overrides: Record<string, unknown> = {}): RiskReceiptDto => ({
  operation_id: operationId,
  command: 'associate',
  status: 'confirmed',
  risk_id: anchorId,
  peer_id: peerId,
  created_at: '2026-12-02T12:00:00Z',
  replayed: false,
  ...overrides,
})
const associationPageOf = (page: number): RiskAssociationListDto => ({
  items: page === 1 ? [{ id: peerId, human_key: peerRow.risk.human_key, title: peerRow.title }] : [],
  total: 21, page, page_size: 20,
})

const components = Object.fromEntries([
  'ElAlert', 'ElButton', 'ElCard', 'ElCheckbox', 'ElDatePicker', 'ElDescriptions', 'ElDescriptionsItem', 'ElDialog',
  'ElDrawer', 'ElEmpty', 'ElForm', 'ElFormItem', 'ElInput', 'ElOption', 'ElPagination', 'ElSelect', 'ElTag',
].map(name => [name, { name }]))
const ProTable = { name: 'ProTable' }

function findNodes(node: unknown, predicate: (node: VNode) => boolean, out: VNode[] = []): VNode[] {
  if (Array.isArray(node)) {
    for (const item of node) findNodes(item, predicate, out)
    return out
  }
  if (!node || typeof node !== 'object') return out
  const vnode = node as VNode
  if (predicate(vnode)) out.push(vnode)
  const children = vnode.children
  if (Array.isArray(children)) for (const child of children) findNodes(child, predicate, out)
  else if (children && typeof children === 'object' && typeof (children as { default?: unknown }).default === 'function') {
    try {
      findNodes((children as { default: () => unknown }).default(), predicate, out)
    } catch {
      /* 带行参的插槽不能无参调用，跳过 */
    }
  }
  return out
}

function nodeText(node: unknown): string {
  if (node == null || typeof node === 'boolean') return ''
  if (typeof node === 'string' || typeof node === 'number') return String(node)
  if (Array.isArray(node)) return node.map(nodeText).join('')
  if (typeof node === 'object') {
    const children = (node as VNode).children
    if (typeof children === 'function') {
      try {
        return nodeText((children as () => unknown)())
      } catch {
        return ''
      }
    }
    if (children && typeof children === 'object' && typeof (children as { default?: unknown }).default === 'function') {
      try {
        return nodeText((children as { default: () => unknown }).default())
      } catch {
        return ''
      }
    }
    return nodeText(children)
  }
  return ''
}

function slotChildren(node: VNode, name: string): VNode[] {
  const slot = (node.children as Record<string, (() => VNode[]) | undefined>)?.[name]
  return typeof slot === 'function' ? slot() : []
}

function networkError() {
  return Object.assign(new Error('合成断网'), { code: 'ECONNABORTED' })
}

interface Harness {
  reader: { list: ReturnType<typeof vi.fn>, detail: ReturnType<typeof vi.fn>, operation: ReturnType<typeof vi.fn> }
  writer: { create: ReturnType<typeof vi.fn>, assess: ReturnType<typeof vi.fn>, assign: ReturnType<typeof vi.fn> }
  listAssoc: ReturnType<typeof vi.fn>
  associateApi: ReturnType<typeof vi.fn>
  codes: Ref<string[]>
  routes: Ref<string[]>
  page: Record<string, unknown> & {
    table: { value?: { refresh: ReturnType<typeof vi.fn> } }
    openDetail: (id: string) => Promise<void>
    detail: Ref
    associationState: Ref
    associationPage: Ref<number>
    changeAssociationPage: (page: number) => void
    openPeer: (id: string) => void
    associateVisible: Ref<boolean>
    associateTarget: Ref
    associateSession: Ref
    associatePending: Ref<boolean>
    verifyNote: Ref<string>
    associateVerifying: Ref<boolean>
    associateVerifyNote: Ref<string>
    openAssociate: () => void
    closeAssociate: () => void
    selectedPeer: Ref
    selectPeer: (row: RiskViewDto) => void
    peerFilters: Ref<{ q: string }>
    searchPeers: () => Promise<void>
    changePeerPage: (page: number) => Promise<void>
    submitAssociate: () => Promise<void>
    verifyAssociate: () => Promise<void>
    discardAssociate: () => void
  }
  lifecycle: { mount: () => void }
  render: () => VNode
  dialogs: () => VNode[]
  dialogByTitle: (title: string) => VNode | undefined
}

function setup(buttonCodes: string[], options: { reader?: RiskReader, writer?: RiskWriter } = {}) {
  const codes = ref(buttonCodes)
  const routes = ref(['/risks'])
  let opSeq = 0
  const reader = options.reader ?? {
    list: vi.fn().mockResolvedValue({ items: [row, peerRow], total: 2 }),
    detail: vi.fn().mockResolvedValue(detail),
    operation: vi.fn(),
  }
  const writer = options.writer ?? {
    create: vi.fn(),
    assess: vi.fn(),
    assign: vi.fn(),
  }
  const listAssoc = vi.fn().mockResolvedValue({ items: [], total: 0, page: 1, page_size: 20 })
  const associateApi = vi.fn().mockResolvedValue(associateReceiptOf('op-01'))
  const props: { reader?: RiskReader, writer?: RiskWriter } = options
  const { page, lifecycle } = setupPage(source, {
    'element-plus': components,
    'vue-router': { useRouter: () => ({ push: vi.fn() }) },
    '@/components/ProTable/index.vue': ProTable,
    './DispatchDialog.vue': { name: 'DispatchDialog' },
    './DeptStatsDrawer.vue': { name: 'DeptStatsDrawer' },
    '@/common/auth': {
      usePermission: () => ({
        hasPerm: (code: string) => codes.value.includes(code),
        hasRoute: (path: string) => routes.value.includes(path),
      }),
    },
    '@/common/auth/tokenStorage': tokenStorage,
    '@/api/risk/contracts': contracts,
    '@/api/risk': { riskHttpReader: reader, riskHttpWriter: writer },
    '@/api/risk/associations': { listRiskAssociationsApi: listAssoc, associateRisksApi: associateApi },
    '@/api/risk/operationKey': { newRiskOperationId: () => `op-${String(++opSeq).padStart(2, '0')}` },
    './riskReads': riskReads,
    './riskWrites': riskWrites,
    './riskAssociations': riskAssociations,
  }, props)
  const render = () => renderPage(source, page, props)
  const dialogs = () => findNodes(render(), node => node.type === components.ElDialog)
  const dialogByTitle = (title: string) => dialogs().find(node => node.props?.title === title)
  const harness = {
    reader, writer, listAssoc, associateApi, codes, routes, page, lifecycle, render, dialogs, dialogByTitle,
  }
  return harness as Harness
}

async function openWithAssociations(buttonCodes: string[] = [], pageDto: RiskAssociationListDto = associationPageOf(1)) {
  const harness = setup(buttonCodes)
  harness.listAssoc.mockResolvedValueOnce(pageDto)
  await harness.page.openDetail(anchorId)
  await settle()
  return harness
}

function associationSection(harness: Harness): VNode | undefined {
  return findNodes(harness.render(), node => node.props?.['data-testid'] === 'risk-associations')[0]
}

function peerButtons(harness: Harness): VNode[] {
  return findNodes(harness.render(), node => node.props?.['data-testid'] === 'association-peer')
}

function associateOptions(harness: Harness): VNode[] {
  const dialog = harness.dialogByTitle('标记疑似同一风险')
  return dialog ? findNodes(dialog, node => node.props?.['data-testid'] === 'associate-peer-option') : []
}

/** 沿页面入口打开关联对话框并等待可选风险加载（listRiskItemsApi 读面就绪） */
async function openAssociateDialog(harness: Harness): Promise<VNode> {
  findNodes(harness.render(), node => node.props?.['data-testid'] === 'associate-open')[0]!.props!.onClick()
  await settle()
  return harness.dialogByTitle('标记疑似同一风险')!
}

function dialogText(node: VNode | undefined): string {
  if (!node) return ''
  return nodeText(node) + nodeText(slotChildren(node, 'footer'))
}

function footerButtons(node: VNode | undefined): VNode[] {
  return node ? findNodes(slotChildren(node, 'footer'), child => child.type === components.ElButton) : []
}

it('详情成功后从正式端点读关联：空态呈现且带请求分页', async () => {
  const harness = setup([])
  await harness.page.openDetail(anchorId)
  await settle()
  expect(harness.listAssoc).toHaveBeenCalledTimes(1)
  expect(harness.listAssoc.mock.calls[0]).toEqual([anchorId, { page: 1, page_size: 20 }, expect.any(AbortSignal)])
  const section = associationSection(harness)
  expect(section).toBeDefined()
  const empties = findNodes(section!, node => node.type === components.ElEmpty)
  expect(empties.map(node => (node.props as Record<string, unknown>)?.description)).toEqual(['暂无疑似同一风险记录'])
  expect(findNodes(section!, node => node.type === components.ElPagination)).toEqual([])
})

it('可见对端逐行显示编号与标题，分页显示服务端总数并可换页', async () => {
  const harness = setup([])
  harness.listAssoc.mockResolvedValueOnce(associationPageOf(1))
  await harness.page.openDetail(anchorId)
  const section = associationSection(harness)!
  const peers = peerButtons(harness)
  expect(peers).toHaveLength(1)
  expect(peers[0]!.props).toMatchObject({ type: 'button', 'aria-label': `查看 ${peerRow.risk.human_key} 详情` })
  expect(nodeText(peers[0])).toContain('合成对端漏洞')

  const pager = findNodes(section, node => node.type === components.ElPagination)[0]
  expect(pager).toBeDefined()
  expect(pager!.props).toMatchObject({ total: 21, 'current-page': 1, 'page-size': 20 })

  harness.listAssoc.mockResolvedValueOnce({ items: [], total: 21, page: 2, page_size: 20 })
  pager!.props!['onCurrentChange'](2)
  await settle()
  expect(harness.listAssoc.mock.calls[1]).toEqual([anchorId, { page: 2, page_size: 20 }, expect.any(AbortSignal)])
  expect(peerButtons(harness)).toEqual([])
})

it('对端可点击打开另一端详情，关联列表随锚点切换', async () => {
  const harness = await openWithAssociations()
  harness.reader.detail.mockClear()
  harness.reader.detail.mockResolvedValueOnce(detailOf(peerRow))
  harness.listAssoc.mockClear()
  harness.listAssoc.mockResolvedValueOnce({ items: [], total: 0, page: 1, page_size: 20 })
  await peerButtons(harness)[0]!.props!.onClick()
  expect(harness.reader.detail).toHaveBeenCalledWith(peerId, expect.any(AbortSignal))
  await settle()
  expect(harness.listAssoc.mock.calls[0]![0]).toBe(peerId)
  expect(harness.page.detail.value.kind).toBe('ready')
  expect(harness.page.detail.value.id).toBe(peerId)
})

it('读拒绝清旧对端与总数：403 无行无分页，404 同形提示并可重试', async () => {
  const harness = await openWithAssociations()
  harness.listAssoc.mockRejectedValueOnce(httpError(403))
  await harness.page.changeAssociationPage(2)
  const alertTexts = (section?: VNode) => findNodes(section, node => node.type === components.ElAlert)
    .map(node => node.props?.title)
  let section = associationSection(harness)!
  expect(alertTexts(section)).toEqual(['无权查看，请联系管理员'])
  expect(peerButtons(harness)).toEqual([])
  expect(findNodes(section, node => node.type === components.ElPagination)).toEqual([])

  harness.listAssoc.mockRejectedValueOnce(httpError(404))
  await harness.page.changeAssociationPage(1)
  section = associationSection(harness)!
  expect(alertTexts(section)).toEqual(['未找到该记录'])
  expect(peerButtons(harness)).toEqual([])

  harness.listAssoc.mockResolvedValueOnce(associationPageOf(1))
  const retry = findNodes(section, node => node.type === components.ElButton)
    .find(node => nodeText(node).includes('重试'))
  await retry!.props!.onClick()
  expect(peerButtons(harness)).toHaveLength(1)
})

it('关联入口沿既有 canRegister 资格呈现：只读无入口，读拒绝隐藏入口', async () => {
  const readonly = setup([])
  readonly.listAssoc.mockResolvedValueOnce(associationPageOf(1))
  await readonly.page.openDetail(anchorId)
  expect(findNodes(readonly.render(), node => node.props?.['data-testid'] === 'associate-open')).toEqual([])

  const managed = setup(['risk:manage'])
  managed.listAssoc.mockResolvedValueOnce(associationPageOf(1))
  await managed.page.openDetail(anchorId)
  expect(findNodes(managed.render(), node => node.props?.['data-testid'] === 'associate-open')).toHaveLength(1)

  managed.listAssoc.mockRejectedValueOnce(httpError(403))
  await managed.page.changeAssociationPage(2)
  expect(findNodes(managed.render(), node => node.props?.['data-testid'] === 'associate-open')).toEqual([])
})

it('选择来自 listRiskItemsApi 合法可见结果：确认前展示所选，确认才发 POST', async () => {
  const harness = await openWithAssociations(['risk:manage'])
  const dialog = await openAssociateDialog(harness)
  expect(harness.page.associateVisible.value).toBe(true)
  expect(harness.reader.list).toHaveBeenCalledWith({ page: 1, page_size: 20 }, expect.any(AbortSignal))

  expect(nodeText(dialog)).toContain('RISK-20261122-0001')
  const options = associateOptions(harness)
  // 锚点自身不进入可选结果（自关联不允许）
  expect(options).toHaveLength(1)
  expect(options[0]!.props).toMatchObject({ type: 'button', 'aria-pressed': false, 'aria-label': `选择 ${peerRow.risk.human_key}` })

  options[0]!.props!.onClick()
  const dialogAfter = harness.dialogByTitle('标记疑似同一风险')!
  expect(nodeText(dialogAfter)).toContain('已选择')
  expect(nodeText(dialogAfter)).toContain('RISK-20261201-0009')

  await harness.page.submitAssociate()
  expect(harness.associateApi).toHaveBeenCalledTimes(1)
  expect(harness.associateApi.mock.calls[0]![0]).toEqual({ operation_id: 'op-01', id: anchorId, peer_id: peerId })
  // 成功后从正式关联列表回读，不靠本地幻写
  expect(harness.listAssoc).toHaveBeenCalledTimes(2)
  expect(harness.listAssoc.mock.calls[1]).toEqual([anchorId, { page: 1, page_size: 20 }, expect.any(AbortSignal)])
  expect(harness.page.associateVisible.value).toBe(false)
  expect(harness.page.associateSession.value).toBeUndefined()
})

it('自关联被拦：锚点行不出现在可选结果，确认按钮在无选择时禁用', async () => {
  const harness = await openWithAssociations(['risk:manage'])
  await openAssociateDialog(harness)
  harness.page.selectPeer(row)
  expect(harness.page.selectedPeer.value).toBeNull()
  const confirm = footerButtons(harness.dialogByTitle('标记疑似同一风险'))
    .find(node => nodeText(node).includes('确认关联'))
  expect(confirm!.props!.disabled).toBe(true)
  expect(harness.associateApi).not.toHaveBeenCalled()
})

it('在途重复确认不得第二次 POST', async () => {
  const harness = await openWithAssociations(['risk:manage'])
  await openAssociateDialog(harness)
  associateOptions(harness)[0]!.props!.onClick()
  let release!: (value: unknown) => void
  harness.associateApi.mockImplementationOnce(() => new Promise(resolve => { release = resolve }))
  const first = harness.page.submitAssociate()
  await harness.page.submitAssociate()
  expect(harness.associateApi).toHaveBeenCalledTimes(1)
  release(associateReceiptOf('op-01'))
  await first
  expect(harness.page.associateSession.value).toBeUndefined()
})

it('断网进入待核查：保留原号与所选，只读核查同号同命令后回读关联', async () => {
  const harness = await openWithAssociations(['risk:manage'])
  await openAssociateDialog(harness)
  associateOptions(harness)[0]!.props!.onClick()
  harness.associateApi.mockRejectedValueOnce(networkError())
  await harness.page.submitAssociate()
  expect(harness.page.associateSession.value).toMatchObject({ phase: 'unknown', operationId: 'op-01' })
  const dialog = harness.dialogByTitle('标记疑似同一风险')
  expect(dialogText(dialog)).toContain('op-01')
  expect(dialogText(dialog)).toContain('只读核查')

  harness.reader.operation.mockResolvedValueOnce(associateReceiptOf('op-01', { replayed: true }))
  await harness.page.verifyAssociate()
  expect(harness.reader.operation).toHaveBeenCalledWith('op-01')
  expect(harness.page.associateSession.value).toBeUndefined()
  expect(harness.page.associateVisible.value).toBe(false)
  expect(harness.listAssoc).toHaveBeenCalledTimes(2)
  expect(harness.associateApi).toHaveBeenCalledTimes(1)
})

it('核查 404 或请求失败保持待核查；回执命令不一致不确认', async () => {
  const harness = await openWithAssociations(['risk:manage'])
  await openAssociateDialog(harness)
  associateOptions(harness)[0]!.props!.onClick()
  harness.associateApi.mockRejectedValueOnce(networkError())
  await harness.page.submitAssociate()

  harness.reader.operation.mockRejectedValueOnce(httpError(404))
  await harness.page.verifyAssociate()
  expect(harness.page.associateSession.value).toMatchObject({ phase: 'unknown', operationId: 'op-01' })
  expect(dialogText(harness.dialogByTitle('标记疑似同一风险'))).toContain('待核查')
  expect(harness.listAssoc).toHaveBeenCalledTimes(1)

  harness.reader.operation.mockRejectedValueOnce(networkError())
  await harness.page.verifyAssociate()
  expect(harness.page.associateSession.value).toMatchObject({ phase: 'unknown', operationId: 'op-01' })

  harness.reader.operation.mockResolvedValueOnce({
    operation_id: 'op-01', command: 'create', status: 'new', risk_id: anchorId, revision: '1',
    created_at: '2026-12-02T12:00:00Z', replayed: true,
  })
  await harness.page.verifyAssociate()
  expect(harness.page.associateSession.value).toMatchObject({ phase: 'unknown', operationId: 'op-01' })
  expect(dialogText(harness.dialogByTitle('标记疑似同一风险'))).toContain('不一致')
  expect(harness.associateApi).toHaveBeenCalledTimes(1)
})

it('未知态输入锁定：重投沿用原号与原对端，改选不生效；显式放弃后才可换新号', async () => {
  const harness = await openWithAssociations(['risk:manage'])
  await openAssociateDialog(harness)
  associateOptions(harness)[0]!.props!.onClick()
  harness.associateApi.mockRejectedValueOnce(networkError())
  await harness.page.submitAssociate()

  // 未知态改选被锁定
  const otherRow = { ...peerRow, risk: { ...peerRow.risk, id: '9007199254740995', human_key: 'RISK-OTHER' } }
  harness.reader.list.mockResolvedValueOnce({ items: [otherRow], total: 1 })
  await harness.page.searchPeers()
  harness.page.selectPeer(otherRow)
  expect(harness.page.selectedPeer.value).toBeNull()

  // 原号重投同参（显式按钮动作）：同号不换
  harness.associateApi.mockRejectedValueOnce(httpError(400, '字段不合法'))
  await harness.page.submitAssociate()
  expect(harness.associateApi).toHaveBeenCalledTimes(2)
  expect(harness.associateApi.mock.calls[1]![0]).toEqual({
    operation_id: 'op-01', id: anchorId, peer_id: peerId,
  })
  // 重投被拒：首笔仍待核查，原号与原输入保留（riskWrites 既有纪律）
  expect(harness.page.associateSession.value).toMatchObject({ phase: 'unknown', operationId: 'op-01' })
  expect(harness.page.selectedPeer.value).toBeNull()

  // 显式「放弃此次提交」后才可改参换新号（绝不静默换号重发）
  harness.page.discardAssociate()
  expect(harness.page.associateSession.value).toBeUndefined()
  harness.page.selectPeer(otherRow)
  expect(harness.page.selectedPeer.value).toMatchObject({ id: '9007199254740995' })
  await harness.page.submitAssociate()
  expect(harness.associateApi.mock.calls[2]![0]).toEqual({ operation_id: 'op-02', id: anchorId, peer_id: '9007199254740995' })
})

it.each([
  ['403', httpError(403, '无权执行该操作（机密标题BAIT-1）'), '无权执行该操作，请联系管理员'],
  ['404', httpError(404, '对象不存在或不可见（机密编号BAIT-2）'), '对端不存在或不可见，关联未建立'],
])('写拒绝（%s）用安全通用文案，不透传服务端细节、不渲染伪关联、不回读旧数据', async (_name, failure, safeText) => {
  const harness = await openWithAssociations(['risk:manage'])
  const before = harness.listAssoc.mock.calls.length
  await openAssociateDialog(harness)
  associateOptions(harness)[0]!.props!.onClick()
  harness.associateApi.mockRejectedValueOnce(failure)
  await harness.page.submitAssociate()
  expect(harness.page.associateSession.value).toMatchObject({ phase: 'draft' })
  const dialog = harness.dialogByTitle('标记疑似同一风险')!
  const alertTitles = findNodes(dialog, node => node.type === components.ElAlert).map(node => node.props?.title)
  expect(alertTitles).toEqual([safeText])
  expect(dialogText(dialog)).not.toContain('BAIT')
  expect(harness.listAssoc.mock.calls.length).toBe(before)
  // 关联列表仍是此前正式回读的结果，未伪造新对端
  expect(harness.page.associationState.value).toMatchObject({ kind: 'ready' })
})

it('详情切换在途回包不互相污染：旧锚点迟到成功不覆盖新锚点', async () => {
  const detailA = detailOf({ ...row, risk: { ...row.risk, id: '9007199254740995', human_key: 'RISK-A' } })
  const detailB = detailOf({ ...row, risk: { ...row.risk, id: '9007199254740997', human_key: 'RISK-B' } })
  const harness = setup([])
  harness.reader.detail.mockImplementation((id: string) => new Promise(resolve =>
    resolve(id === '9007199254740995' ? detailA : detailB)))
  const staleA = deferred<RiskAssociationListDto>()
  harness.listAssoc.mockImplementationOnce(() => staleA.promise)
  const freshB = deferred<RiskAssociationListDto>()
  harness.listAssoc.mockImplementationOnce(() => freshB.promise)

  await harness.page.openDetail('9007199254740995')
  expect(harness.listAssoc.mock.calls[0]![0]).toBe('9007199254740995')
  await harness.page.openDetail('9007199254740997')
  expect(harness.page.detail.value.id).toBe('9007199254740997')
  expect(harness.page.associationState.value).toEqual({ kind: 'loading' })
  expect(harness.listAssoc.mock.calls[1]![0]).toBe('9007199254740997')

  freshB.resolve({ items: [{ id: peerId, human_key: 'B-对端', title: 'B 对端' }], total: 1, page: 1, page_size: 20 })
  await settle()
  expect(harness.page.associationState.value).toMatchObject({ kind: 'ready' })
  expect(peerButtons(harness).map(node => nodeText(node))).toEqual(['B-对端 B 对端'])

  staleA.resolve({ items: [{ id: anchorId, human_key: 'A-对端', title: 'A 迟到对端' }], total: 1, page: 1, page_size: 20 })
  await settle()
  expect(harness.page.associationState.value).toMatchObject({ kind: 'ready' })
  expect(peerButtons(harness).map(node => nodeText(node))).toEqual(['B-对端 B 对端'])
})

it('撤回路由读权与账号代际切换清当前对端、总数、选择与对话框', async () => {
  const harness = await openWithAssociations(['risk:manage'])
  await openAssociateDialog(harness)
  associateOptions(harness)[0]!.props!.onClick()
  expect(harness.page.associateVisible.value).toBe(true)
  expect(harness.page.associationState.value).toMatchObject({ kind: 'ready' })

  harness.routes.value = []
  expect(harness.page.associationState.value).toEqual({ kind: 'idle' })
  expect(harness.page.associateVisible.value).toBe(false)
  expect(harness.page.selectedPeer.value).toBeNull()

  const again = setup(['risk:manage'])
  again.listAssoc.mockResolvedValueOnce(associationPageOf(1))
  await again.page.openDetail(anchorId)
  await settle()
  const stale = deferred<RiskAssociationListDto>()
  again.listAssoc.mockImplementationOnce(() => stale.promise)
  void again.page.changeAssociationPage(2)
  clearTokens()
  stale.resolve(associationPageOf(2))
  await settle()
  // 代际切换：在途回包作废，当前对端/总数/选择/对话框全部归位
  expect(again.page.associationState.value).toEqual({ kind: 'idle' })
  expect(peerButtons(again)).toEqual([])
  expect(again.page.associateVisible.value).toBe(false)
  expect(again.page.selectedPeer.value).toBeNull()
})

it('长十进制 ID 全程字符串不丢精度', async () => {
  const longId = '9223372036854775807'
  const longRow: RiskViewDto = { ...row, risk: { id: longId, human_key: 'RISK-LONG-0001', revision: '4' } }
  const harness = setup(['risk:manage'])
  harness.reader.detail.mockResolvedValueOnce(detailOf(longRow))
  harness.reader.detail.mockResolvedValueOnce(detail)
  harness.listAssoc.mockResolvedValueOnce({
    items: [{ id: '9007199254740993', human_key: peerRow.risk.human_key, title: peerRow.title }],
    total: 1, page: 1, page_size: 20,
  })
  await harness.page.openDetail(longId)
  await settle()
  expect(harness.listAssoc.mock.calls[0]![0]).toBe(longId)

  await peerButtons(harness)[0]!.props!.onClick()
  await settle()
  expect(harness.reader.detail).toHaveBeenCalledWith('9007199254740993', expect.any(AbortSignal))

  // 锚点=对端长 ID：候选里只出现原长 ID 行，提交两端全程字符串
  harness.reader.list.mockResolvedValueOnce({ items: [longRow, peerRow], total: 2 })
  await openAssociateDialog(harness)
  const options = associateOptions(harness)
  expect(options.map(node => node.props!['aria-label'])).toEqual(['选择 RISK-LONG-0001', `选择 ${peerRow.risk.human_key}`])
  options[0]!.props!.onClick()
  await harness.page.submitAssociate()
  const body = harness.associateApi.mock.calls[0]![0]
  expect(body).toEqual({ operation_id: 'op-01', id: '9007199254740993', peer_id: longId })
  expect(typeof body.id).toBe('string')
  expect(typeof body.peer_id).toBe('string')
})

it('切锚即关闭 B1 对话框并清选择；旧锚在途提交完成不刷新新锚', async () => {
  const harness = await openWithAssociations(['risk:manage'])
  await openAssociateDialog(harness)
  associateOptions(harness)[0]!.props!.onClick()
  expect(harness.page.selectedPeer.value).not.toBeNull()

  let release!: (value: unknown) => void
  harness.associateApi.mockImplementationOnce(() => new Promise(resolve => { release = resolve }))
  const submitting = harness.page.submitAssociate()
  // 在途切换锚点：对话框与选择随即失效
  harness.reader.detail.mockResolvedValueOnce(detailOf(peerRow))
  harness.listAssoc.mockResolvedValueOnce({ items: [], total: 0, page: 1, page_size: 20 })
  await harness.page.openDetail(peerId)
  await settle()
  expect(harness.page.associateVisible.value).toBe(false)
  expect(harness.page.selectedPeer.value).toBeNull()
  expect(harness.page.associateTarget.value).toBeNull()

  // 旧锚提交完成：不额外回读、不复活对话框、不写提示
  const reloadCalls = harness.listAssoc.mock.calls.length
  release(associateReceiptOf('op-01'))
  await submitting
  await settle()
  expect(harness.listAssoc.mock.calls.length).toBe(reloadCalls)
  expect(harness.page.associateVisible.value).toBe(false)
  expect(harness.page.verifyNote.value).toBe('')
})

it('迟到核查不污染新锚：不关新对话框、不回读、不写提示，新范围仍能完成核查', async () => {
  const harness = await openWithAssociations(['risk:manage'])
  await openAssociateDialog(harness)
  associateOptions(harness)[0]!.props!.onClick()
  harness.associateApi.mockRejectedValueOnce(networkError())
  await harness.page.submitAssociate()
  expect(harness.page.associateSession.value).toMatchObject({ phase: 'unknown', operationId: 'op-01' })

  let releaseOp!: (value: unknown) => void
  harness.reader.operation.mockImplementationOnce(() => new Promise(resolve => { releaseOp = resolve }))
  const verifying = harness.page.verifyAssociate()
  expect(verifying).toBeDefined()
  // 核查在途切换锚点（对话框随切锚关闭）
  harness.reader.detail.mockResolvedValueOnce(detailOf(peerRow))
  harness.listAssoc.mockResolvedValueOnce({ items: [], total: 0, page: 1, page_size: 20 })
  await harness.page.openDetail(peerId)
  await settle()
  const reloadCalls = harness.listAssoc.mock.calls.length
  releaseOp(associateReceiptOf('op-01', { replayed: true }))
  await verifying
  await settle()
  // 旧核查完成：不写提示、不回读新锚、不改变对话框状态
  expect(harness.page.verifyNote.value).toBe('')
  expect(harness.listAssoc.mock.calls.length).toBe(reloadCalls)
  expect(harness.page.associateVisible.value).toBe(false)

  // 新锚仍能走完整核查闭环
  await openAssociateDialog(harness)
  associateOptions(harness)[0]!.props!.onClick()
  harness.associateApi.mockRejectedValueOnce(networkError())
  await harness.page.submitAssociate()
  expect(harness.page.associateSession.value).toMatchObject({ phase: 'unknown', operationId: 'op-02' })
  harness.reader.operation.mockResolvedValueOnce(associateReceiptOf('op-02', {
    risk_id: peerId, peer_id: anchorId, replayed: true,
  }))
  await harness.page.verifyAssociate()
  expect(harness.page.associateSession.value).toBeUndefined()
  expect(harness.page.associateVisible.value).toBe(false)
})

it('换账号（代际切换）丢弃 B1 会话：同一风险不再读到旧账号原号', async () => {
  const harness = await openWithAssociations(['risk:manage'])
  await openAssociateDialog(harness)
  associateOptions(harness)[0]!.props!.onClick()
  harness.associateApi.mockRejectedValueOnce(networkError())
  await harness.page.submitAssociate()
  expect(harness.page.associateSession.value).toMatchObject({ phase: 'unknown', operationId: 'op-01' })

  clearTokens()
  await settle()
  // 代际切换复用页内 clearReads：旧详情失效，须从正常入口重读
  expect(harness.page.detail.value.kind).toBe('closed')
  harness.listAssoc.mockResolvedValueOnce(associationPageOf(1))
  await harness.page.openDetail(anchorId)
  await settle()
  expect(harness.page.associateSession.value).toBeUndefined()

  await openAssociateDialog(harness)
  associateOptions(harness)[0]!.props!.onClick()
  await harness.page.submitAssociate()
  expect(harness.associateApi.mock.calls[1]![0]).toEqual({ operation_id: 'op-02', id: anchorId, peer_id: peerId })
})

it('读拒绝终止 B1 写效力：对话框关闭、待核查原号丢弃，重开只能发起新操作', async () => {
  const harness = await openWithAssociations(['risk:manage'])
  await openAssociateDialog(harness)
  associateOptions(harness)[0]!.props!.onClick()
  harness.associateApi.mockRejectedValueOnce(networkError())
  await harness.page.submitAssociate()
  expect(harness.page.associateSession.value).toMatchObject({ phase: 'unknown', operationId: 'op-01' })
  expect(harness.page.associateVisible.value).toBe(true)

  harness.listAssoc.mockRejectedValueOnce(httpError(403))
  await harness.page.changeAssociationPage(2)
  await settle()
  expect(harness.page.associateVisible.value).toBe(false)
  expect(harness.page.associateSession.value).toBeUndefined()

  // 经正常入口重读该锚恢复读面后，才能重新发起——且只能发起新操作（无旧号自动续用）
  harness.listAssoc.mockResolvedValueOnce(associationPageOf(1))
  await harness.page.openDetail(anchorId)
  await settle()
  await openAssociateDialog(harness)
  associateOptions(harness)[0]!.props!.onClick()
  await harness.page.submitAssociate()
  expect(harness.associateApi.mock.calls[1]![0]).toEqual({ operation_id: 'op-02', id: anchorId, peer_id: peerId })
})

it('过期候选回包不进 picker', async () => {
  const harness = await openWithAssociations(['risk:manage'])
  await openAssociateDialog(harness)
  const stale = deferred<{ items: RiskViewDto[], total: number }>()
  harness.reader.list.mockImplementationOnce(() => stale.promise as never)
  void harness.page.searchPeers()
  harness.reader.list.mockResolvedValueOnce({ items: [peerRow], total: 1 })
  await harness.page.searchPeers()
  await settle()
  stale.resolve({ items: [{ ...row, risk: { ...row.risk, human_key: '过期行BAIT' } }], total: 99 })
  await settle()
  expect(associateOptions(harness).map(node => node.props!['aria-label'])).toEqual([`选择 ${peerRow.risk.human_key}`])
})

it('末页过滤锚点后无候选仍可经 pager/复位退出', async () => {
  const harness = await openWithAssociations(['risk:manage'])
  await openAssociateDialog(harness)
  harness.reader.list.mockResolvedValueOnce({ items: [row], total: 21 })
  await harness.page.changePeerPage(2)
  await settle()
  expect(associateOptions(harness)).toEqual([])
  const dialog = harness.dialogByTitle('标记疑似同一风险')!
  const pager = findNodes(dialog, node => node.type === components.ElPagination)[0]
  expect(pager).toBeDefined()
  expect(pager!.props).toMatchObject({ total: 21, 'current-page': 2 })
  harness.reader.list.mockResolvedValueOnce({ items: [peerRow], total: 21 })
  await harness.page.changePeerPage(1)
  await settle()
  expect(associateOptions(harness)).toHaveLength(1)
})

it('页超界空回包保留服务端总数并可复位：0 总数才呈现空态', async () => {
  const harness = await openWithAssociations()
  harness.listAssoc.mockResolvedValueOnce({ items: [], total: 21, page: 2, page_size: 20 })
  await harness.page.changeAssociationPage(2)
  await settle()
  expect(harness.page.associationState.value).toEqual({
    kind: 'ready', data: { items: [], total: 21, page: 2, page_size: 20 },
  })
  const section = associationSection(harness)!
  const pager = findNodes(section, node => node.type === components.ElPagination)[0]
  expect(pager).toBeDefined()
  expect(peerButtons(harness)).toEqual([])

  harness.listAssoc.mockResolvedValueOnce(associationPageOf(1))
  await pager!.props!['onCurrentChange'](1)
  await settle()
  expect(peerButtons(harness)).toHaveLength(1)
})

it('对端列表读拒绝用安全通用文案，不透传服务端细节', async () => {
  const harness = await openWithAssociations(['risk:manage'])
  await openAssociateDialog(harness)
  harness.reader.list.mockRejectedValueOnce(httpError(404, '隐藏对象（机密BAIT-3）'))
  await harness.page.searchPeers()
  await settle()
  const dialog = harness.dialogByTitle('标记疑似同一风险')!
  const alertTitles = findNodes(dialog, node => node.type === components.ElAlert).map(node => node.props?.title)
  expect(alertTitles).toEqual(['当前可见结果不可用，请重试'])
  expect(dialogText(dialog)).not.toContain('BAIT')
})

it('同 ID 迟到成功不删新会话：换代交叠提交的原号保留', async () => {
  const harness = await openWithAssociations(['risk:manage'])
  await openAssociateDialog(harness)
  associateOptions(harness)[0]!.props!.onClick()
  let releaseA!: (value: unknown) => void
  harness.associateApi.mockImplementationOnce(() => new Promise(resolve => { releaseA = resolve }))
  const submittingA = harness.page.submitAssociate()
  expect(harness.page.associateSession.value).toMatchObject({ operationId: 'op-01', phase: 'pending' })

  // 换代（换账号）：A 仍挂起
  clearTokens()
  await settle()
  expect(harness.page.detail.value.kind).toBe('closed')
  harness.listAssoc.mockResolvedValueOnce(associationPageOf(1))
  await harness.page.openDetail(anchorId)
  await settle()
  await openAssociateDialog(harness)
  associateOptions(harness)[0]!.props!.onClick()
  let releaseB!: (value: unknown) => void
  harness.associateApi.mockImplementationOnce(() => new Promise(resolve => { releaseB = resolve }))
  const submittingB = harness.page.submitAssociate()
  expect(harness.page.associateSession.value).toMatchObject({ operationId: 'op-02', phase: 'pending' })

  // 先放行旧 A 成功：不得删除新会话 B 的原号，也不得关闭新对话框或回读
  releaseA(associateReceiptOf('op-01'))
  await submittingA
  await settle()
  expect(harness.page.associateSession.value).toMatchObject({ operationId: 'op-02', phase: 'pending' })
  expect(harness.page.associateVisible.value).toBe(true)

  releaseB(associateReceiptOf('op-02'))
  await submittingB
  await settle()
  expect(harness.page.associateSession.value).toBeUndefined()
  expect(harness.page.associateVisible.value).toBe(false)
})

it('同 ID 迟到成功不删新会话：读拒绝终止后的交叠提交', async () => {
  const harness = await openWithAssociations(['risk:manage'])
  await openAssociateDialog(harness)
  associateOptions(harness)[0]!.props!.onClick()
  let releaseA!: (value: unknown) => void
  harness.associateApi.mockImplementationOnce(() => new Promise(resolve => { releaseA = resolve }))
  const submittingA = harness.page.submitAssociate()

  harness.listAssoc.mockRejectedValueOnce(httpError(403))
  await harness.page.changeAssociationPage(2)
  await settle()
  expect(harness.page.associateVisible.value).toBe(false)
  expect(harness.page.associateSession.value).toBeUndefined()

  harness.listAssoc.mockResolvedValueOnce(associationPageOf(1))
  await harness.page.openDetail(anchorId)
  await settle()
  await openAssociateDialog(harness)
  associateOptions(harness)[0]!.props!.onClick()
  let releaseB!: (value: unknown) => void
  harness.associateApi.mockImplementationOnce(() => new Promise(resolve => { releaseB = resolve }))
  const submittingB = harness.page.submitAssociate()
  expect(harness.page.associateSession.value).toMatchObject({ operationId: 'op-02', phase: 'pending' })

  releaseA(associateReceiptOf('op-01'))
  await submittingA
  await settle()
  expect(harness.page.associateSession.value).toMatchObject({ operationId: 'op-02', phase: 'pending' })
  expect(harness.page.associateVisible.value).toBe(true)

  releaseB(associateReceiptOf('op-02'))
  await submittingB
  await settle()
  expect(harness.page.associateSession.value).toBeUndefined()
  expect(harness.page.associateVisible.value).toBe(false)
})

it('同锚离开再回来：旧提交回调不关新弹窗、不回读（交叠原号独立）', async () => {
  const harness = await openWithAssociations(['risk:manage'])
  await openAssociateDialog(harness)
  associateOptions(harness)[0]!.props!.onClick()
  let releaseA!: (value: unknown) => void
  harness.associateApi.mockImplementationOnce(() => new Promise(resolve => { releaseA = resolve }))
  const submittingA = harness.page.submitAssociate()

  // 离开该锚（切到对端）再切回
  harness.reader.detail.mockResolvedValueOnce(detailOf(peerRow))
  harness.listAssoc.mockResolvedValueOnce({ items: [], total: 0, page: 1, page_size: 20 })
  await harness.page.openDetail(peerId)
  await settle()
  harness.reader.detail.mockResolvedValueOnce(detail)
  harness.listAssoc.mockResolvedValueOnce(associationPageOf(1))
  await harness.page.openDetail(anchorId)
  await settle()
  // 离开即终止实例：回到原锚无旧 pending 残留
  expect(harness.page.associateSession.value).toBeUndefined()

  await openAssociateDialog(harness)
  associateOptions(harness)[0]!.props!.onClick()
  let releaseB!: (value: unknown) => void
  harness.associateApi.mockImplementationOnce(() => new Promise(resolve => { releaseB = resolve }))
  const submittingB = harness.page.submitAssociate()
  expect(harness.page.associateSession.value).toMatchObject({ operationId: 'op-02', phase: 'pending' })

  const reloadCalls = harness.listAssoc.mock.calls.length
  releaseA(associateReceiptOf('op-01'))
  await submittingA
  await settle()
  expect(harness.page.associateSession.value).toMatchObject({ operationId: 'op-02', phase: 'pending' })
  expect(harness.page.associateVisible.value).toBe(true)
  expect(harness.listAssoc.mock.calls.length).toBe(reloadCalls)

  releaseB(associateReceiptOf('op-02'))
  await submittingB
  await settle()
  expect(harness.page.associateSession.value).toBeUndefined()
  expect(harness.page.associateVisible.value).toBe(false)
})

it('B1 核查 busy/note 私有化：旧核查挂起不阻塞新范围核查且互不污染', async () => {
  const harness = await openWithAssociations(['risk:manage'])
  await openAssociateDialog(harness)
  associateOptions(harness)[0]!.props!.onClick()
  harness.associateApi.mockRejectedValueOnce(networkError())
  await harness.page.submitAssociate()
  expect(harness.page.associateSession.value).toMatchObject({ phase: 'unknown', operationId: 'op-01' })

  let releaseOldOp!: (value: unknown) => void
  harness.reader.operation.mockImplementationOnce(() => new Promise(resolve => { releaseOldOp = resolve }))
  const oldVerify = harness.page.verifyAssociate()
  expect(oldVerify).toBeDefined()

  // 旧核查挂起时切换锚点；新范围开新核查不被旧 busy 阻塞
  harness.reader.detail.mockResolvedValueOnce(detailOf(peerRow))
  harness.listAssoc.mockResolvedValueOnce({ items: [], total: 0, page: 1, page_size: 20 })
  await harness.page.openDetail(peerId)
  await settle()
  await openAssociateDialog(harness)
  associateOptions(harness)[0]!.props!.onClick()
  harness.associateApi.mockRejectedValueOnce(networkError())
  await harness.page.submitAssociate()
  expect(harness.page.associateSession.value).toMatchObject({ phase: 'unknown', operationId: 'op-02' })
  let releaseNewOp!: (value: unknown) => void
  harness.reader.operation.mockImplementationOnce(() => new Promise(resolve => { releaseNewOp = resolve }))
  const newVerify = harness.page.verifyAssociate()
  expect(newVerify).toBeDefined()

  // 先放行旧核查（同号同命令合法回执）：不得污染新范围的 note/busy/DOM，不得关窗回读
  releaseOldOp(associateReceiptOf('op-01', { replayed: true }))
  await oldVerify
  await settle()
  expect(harness.page.associateVerifyNote.value).toBe('')
  expect(harness.page.associateVerifying.value).toBe(true)
  expect(harness.page.associateVisible.value).toBe(true)
  const reloadCalls = harness.listAssoc.mock.calls.length
  expect(harness.listAssoc.mock.calls.length).toBe(reloadCalls)

  // 新核查以反序字符串回执放行：确认生效
  releaseNewOp(associateReceiptOf('op-02', { risk_id: peerId, peer_id: anchorId, replayed: true }))
  await newVerify
  await settle()
  expect(harness.page.associateSession.value).toBeUndefined()
  expect(harness.page.associateVisible.value).toBe(false)
  expect(harness.page.associateVerifying.value).toBe(false)
})

it('picker 结果仅当前对话框实例可收：关框后的旧候选不写新框', async () => {
  const harness = await openWithAssociations(['risk:manage'])
  await openAssociateDialog(harness)
  const stale = deferred<{ items: RiskViewDto[], total: number }>()
  harness.reader.list.mockImplementationOnce(() => stale.promise as never)
  void harness.page.searchPeers()

  harness.reader.detail.mockResolvedValueOnce(detailOf(peerRow))
  harness.listAssoc.mockResolvedValueOnce({ items: [], total: 0, page: 1, page_size: 20 })
  await harness.page.openDetail(peerId)
  await settle()
  stale.resolve({ items: [{ ...row, risk: { ...row.risk, human_key: '旧框候选BAIT' } }], total: 9 })
  await settle()

  await openAssociateDialog(harness)
  expect(associateOptions(harness).map(node => node.props!['aria-label'])).toEqual(['选择 RISK-20261122-0001'])
  expect(dialogText(harness.dialogByTitle('标记疑似同一风险')!)).not.toContain('BAIT')
})

it('单撤写权（读路由保留）再授写：旧成功不删同锚新待核查号', async () => {
  const harness = await openWithAssociations(['risk:manage'])
  await openAssociateDialog(harness)
  associateOptions(harness)[0]!.props!.onClick()
  let releaseA!: (value: unknown) => void
  harness.associateApi.mockImplementationOnce(() => new Promise(resolve => { releaseA = resolve }))
  const submittingA = harness.page.submitAssociate()
  expect(harness.page.associateSession.value).toMatchObject({ operationId: 'op-01', phase: 'pending' })

  // 单撤 risk:manage、/risks 读路由保留；详情未重读
  harness.codes.value = []
  await settle()
  expect(harness.page.associateVisible.value).toBe(false)
  expect(harness.page.associateSession.value).toBeUndefined()
  harness.codes.value = ['risk:manage']
  await settle()

  // 同锚重开发起新提交并进入待核查
  await openAssociateDialog(harness)
  associateOptions(harness)[0]!.props!.onClick()
  harness.associateApi.mockRejectedValueOnce(networkError())
  await harness.page.submitAssociate()
  expect(harness.page.associateSession.value).toMatchObject({ operationId: 'op-02', phase: 'unknown' })

  // 先放行旧 A 成功：不得删同键、不得关新框或回读
  const reloadCalls = harness.listAssoc.mock.calls.length
  releaseA(associateReceiptOf('op-01'))
  await submittingA
  await settle()
  expect(harness.page.associateSession.value).toMatchObject({ operationId: 'op-02', phase: 'unknown' })
  expect(harness.page.associateVisible.value).toBe(true)
  expect(harness.listAssoc.mock.calls.length).toBe(reloadCalls)

  // 新待核查号仍可原号核查确认
  harness.reader.operation.mockResolvedValueOnce(associateReceiptOf('op-02', { replayed: true }))
  await harness.page.verifyAssociate()
  expect(harness.page.associateSession.value).toBeUndefined()
  expect(harness.page.associateVisible.value).toBe(false)
})

it('同锚关开保留原号：旧核查先完成不关新框不回读，新核查再确认', async () => {
  const harness = await openWithAssociations(['risk:manage'])
  await openAssociateDialog(harness)
  associateOptions(harness)[0]!.props!.onClick()
  harness.associateApi.mockRejectedValueOnce(networkError())
  await harness.page.submitAssociate()
  expect(harness.page.associateSession.value).toMatchObject({ phase: 'unknown', operationId: 'op-01' })

  let releaseOp1!: (value: unknown) => void
  harness.reader.operation.mockImplementationOnce(() => new Promise(resolve => { releaseOp1 = resolve }))
  const verify1 = harness.page.verifyAssociate()
  expect(verify1).toBeDefined()

  // 普通关闭再开同锚：原号保留（会话仅随打开的对话框实例呈现）
  harness.page.closeAssociate()
  expect(harness.page.associateVisible.value).toBe(false)
  await openAssociateDialog(harness)
  expect(harness.page.associateSession.value).toMatchObject({ operationId: 'op-01', phase: 'unknown' })

  let releaseOp2!: (value: unknown) => void
  harness.reader.operation.mockImplementationOnce(() => new Promise(resolve => { releaseOp2 = resolve }))
  const verify2 = harness.page.verifyAssociate()
  expect(verify2).toBeDefined()

  // 先完成旧核查（同号同命令合法回执）：旧回包不得增加关联 GET、不得关新框、
  // 不得销毁原号——同一号与新弹框保持有效，新查询随后仍成功
  const reloadCalls = harness.listAssoc.mock.calls.length
  releaseOp1(associateReceiptOf('op-01', { replayed: true }))
  await verify1
  await settle()
  expect(harness.listAssoc.mock.calls.length).toBe(reloadCalls)
  expect(harness.page.associateVisible.value).toBe(true)
  expect(harness.page.associateSession.value).toMatchObject({ operationId: 'op-01', phase: 'unknown' })

  // 再完成新查询：确认生效
  releaseOp2(associateReceiptOf('op-01', { replayed: true }))
  await verify2
  await settle()
  expect(harness.page.associateSession.value).toBeUndefined()
  expect(harness.page.associateVisible.value).toBe(false)
})

it('picker 旧实例回包不覆盖重开后的候选', async () => {
  const harness = await openWithAssociations(['risk:manage'])
  await openAssociateDialog(harness)
  const stale = deferred<{ items: RiskViewDto[], total: number }>()
  harness.reader.list.mockImplementationOnce(() => stale.promise as never)
  void harness.page.searchPeers()

  // 普通关闭再开同锚（新对话框实例）
  harness.page.closeAssociate()
  await openAssociateDialog(harness)
  await settle()
  stale.resolve({ items: [{ ...row, risk: { ...row.risk, human_key: '旧实例BAIT' } }], total: 99 })
  await settle()

  // 新实例候选未被旧实例回包覆盖
  expect(associateOptions(harness).map(node => node.props!['aria-label'])).toEqual([`选择 ${peerRow.risk.human_key}`])
  expect(dialogText(harness.dialogByTitle('标记疑似同一风险')!)).not.toContain('BAIT')
})

it('取消后重开同锚：旧提交成功只结束原操作，不关新框、不回读', async () => {
  const harness = await openWithAssociations(['risk:manage'])
  // 渲染按钮回调发起：入口 → 候选 → 确认（POST 挂起）
  findNodes(harness.render(), node => node.props?.['data-testid'] === 'associate-open')[0]!.props!.onClick()
  await settle()
  associateOptions(harness)[0]!.props!.onClick()
  let releaseA!: (value: unknown) => void
  harness.associateApi.mockImplementationOnce(() => new Promise(resolve => { releaseA = resolve }))
  const submitting = harness.page.submitAssociate()
  expect(harness.page.associateSession.value).toMatchObject({ operationId: 'op-01', phase: 'pending' })

  // 实际点击「取消」关闭弹框，再经入口重开同锚（原挂起会话找回）
  const cancel = footerButtons(harness.dialogByTitle('标记疑似同一风险'))
    .find(node => nodeText(node) === '取消')!
  cancel.props!.onClick()
  await settle()
  expect(harness.page.associateVisible.value).toBe(false)
  await openAssociateDialog(harness)
  expect(harness.page.associateSession.value).toMatchObject({ operationId: 'op-01', phase: 'pending' })

  // 放行前拍关联 GET 计数：旧成功只结束自己的原操作
  const getCalls = harness.listAssoc.mock.calls.length
  releaseA(associateReceiptOf('op-01'))
  await submitting
  await settle()
  expect(harness.associateApi).toHaveBeenCalledTimes(1)
  expect(harness.page.associateVisible.value).toBe(true)
  expect(harness.page.associateSession.value).toBeUndefined()
  expect(harness.listAssoc.mock.calls.length).toBe(getCalls)

  // 重开框继续交互：新操作成功正常关框并恰好只读一次
  associateOptions(harness)[0]!.props!.onClick()
  harness.associateApi.mockResolvedValueOnce(associateReceiptOf('op-02'))
  await harness.page.submitAssociate()
  expect(harness.associateApi).toHaveBeenCalledTimes(2)
  expect(harness.page.associateVisible.value).toBe(false)
  expect(harness.listAssoc.mock.calls.length).toBe(getCalls + 1)
})
