import { expect, expectTypeOf, it } from 'vitest'
import {
  ownerUnconfirmed, riskListParams, riskReceiptMatches, toRiskTablePage, validateRiskDetail,
  validateRiskReceipt, validateRiskRegistration, validateAssociations, validateAssociateResult,
  riskReceiptMatchesAssociate, validateAssignResult, validateAssessResult, validateCreateResult,
  type RiskDetailDto, type RiskReceiptDto, type RiskRegistrationDraft, type RiskViewDto,
} from './contracts'

const id = '9223372036854775807'
// 本轮候选 RiskView（交接清单 §3）——校验字段与后端 Response 对齐。
const row: RiskViewDto = {
  risk: { id, human_key: 'RISK-20261122-0001', revision: '2' },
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
// 候选详情实势：RiskDetailView.view 包裹列表行，另带 description/system_ref/evidence_refs
// （migrations 000089 后端实态，risk_item.go RiskDetailView）。
const detail: RiskDetailDto = {
  view: row,
  description: '合成说明',
  system_ref: 'core-ledger',
  evidence_refs: [{ provider: 'mock-scanner', external_id: 'EV-1' }],
  attributes: {},
  source_summary: null,
}
// 候选写回执实势：receipt_ref 为 RiskReceipt 对象（risk_item.go RiskMutationResult.Receipt）。
const receipt: RiskReceiptDto = {
  operation_id: 'op-1',
  command: 'create',
  status: 'new',
  risk_id: id,
  revision: '1',
  created_at: '2026-11-22T08:00:00Z',
  replayed: false,
}

it('分页转接保留相邻大 ID 与版本的完整字符串', () => {
  const other = { ...row, risk: { ...row.risk, id: '9223372036854775806' } }
  const page = toRiskTablePage({ items: [row, other], total: 2 })
  expect(page.list.map(item => item.risk.id)).toEqual([id, '9223372036854775806'])
  expect(page.list[0].risk.revision).toBe('2')
  expectTypeOf<RiskViewDto['risk']['id']>().toEqualTypeOf<string>()
  expectTypeOf<RiskViewDto['risk']['revision']>().toEqualTypeOf<string>()
  expectTypeOf<RiskViewDto['owner_user_id']>().toEqualTypeOf<string | null>()
  expectTypeOf<RiskDetailDto['view']['owner_user_id']>().toEqualTypeOf<string | null>()
  expectTypeOf<RiskReceiptDto['risk_id']>().toEqualTypeOf<string | undefined>()
  expectTypeOf<RiskRegistrationDraft['org_id']>().toEqualTypeOf<string>()
})

it.each([
  null,
  {},
  { items: [], total: null },
  { items: [row], total: 0 },
  { items: [{ ...row, risk: { ...row.risk, id: Number(id) } }], total: 1 },
  { items: [{ ...row, risk: { ...row.risk, revision: '9223372036854775808' } }], total: 1 },
  { items: [{ ...row, status: 'unknown-state' }], total: 1 },
  { items: [{ ...row, level: 'critical' }], total: 1 },
  { items: [{ ...row, org_id: '' }], total: 1 },
  { items: [{ ...row, dispatch_blockers: 'owner_unconfirmed' }], total: 1 },
])('损坏分页不得伪装成空页或有效记录 %#', value => {
  expect(() => toRiskTablePage(value)).toThrow('风险列表数据格式异常')
})

it.each([
  [undefined, false],
  [null, false],
  [[], false],
  [['owner_unconfirmed'], true],
] as const)('dispatch_blockers 空集序列化宽容，责任待确认按现势标记判断 %#', (blockers, expected) => {
  const parsed = toRiskTablePage({ items: [{ ...row, dispatch_blockers: blockers }], total: 1 })
  expect(ownerUnconfirmed(parsed.list[0])).toBe(expected)
  expect(ownerUnconfirmed(row)).toBe(true)
})

it('详情按 view 包裹读取并绑定请求 ID，旧扁平形状不作无损转换', () => {
  expect(validateRiskDetail({ ...detail, attributes: null, evidence_refs: null }, id)).toEqual({
    view: row, description: '合成说明', system_ref: 'core-ledger', evidence_refs: null, attributes: {}, source_summary: null,
  })
  expect(validateRiskDetail(detail, id).view.owner_user_id).toBeNull()
  for (const attributes of [['synthetic-tag'], 'synthetic-import', 2, false]) {
    expect(validateRiskDetail({ ...detail, attributes }, id).attributes).toEqual(attributes)
  }
  // 旧首片把列表行铺在 data 顶层（无 view 包裹）——形状漂移显式报错
  expect(() => validateRiskDetail({ ...row, description: '合成说明', attributes: {} }, id))
    .toThrow('风险详情数据格式异常')
  expect(() => validateRiskDetail({ ...detail, view: { ...row, risk: { ...row.risk, id: '9223372036854775806' } } }, id))
    .toThrow('风险详情数据格式异常')
  expect(() => validateRiskDetail({ ...detail, view: { ...row, owner_user_id: 9007199254740992 } }, id))
    .toThrow('风险详情数据格式异常')
  expect(() => validateRiskDetail({ ...detail, description: null }, id)).toThrow('风险详情数据格式异常')
  expect(() => validateRiskDetail({ ...detail, system_ref: 7 }, id)).toThrow('风险详情数据格式异常')
})

it.each([
  ['缺失 provider', [{ external_id: 'EV-1' }]],
  ['元素非对象', ['EV-1']],
  ['非数组', { provider: 'p', external_id: 'e' }],
])('详情 evidence_refs 形状漂移显式报错：%s', (_name, evidence) => {
  expect(() => validateRiskDetail({ ...detail, evidence_refs: evidence }, id)).toThrow('风险详情数据格式异常')
})

it('写回执 receipt_ref 为 RiskReceipt 对象并绑定本次操作号', () => {
  expect(validateCreateResult({ risk: row.risk, status: 'new', receipt_ref: receipt }, 'op-1'))
    .toEqual({ risk: row.risk, status: 'new', receipt_ref: receipt })
  // 旧首片的字符串回执号不再被接受（真实候选恒为对象）
  expect(() => validateCreateResult({ risk: row.risk, status: 'new', receipt_ref: 'rcpt-create-1' }, 'op-1'))
    .toThrow('登记回执数据格式异常')
  // 回执操作号与本次命令号不一致=形状漂移
  expect(() => validateCreateResult({ risk: row.risk, status: 'new', receipt_ref: { ...receipt, operation_id: 'op-x' } }, 'op-1'))
    .toThrow('登记回执数据格式异常')
  expect(() => validateCreateResult({ risk: { ...row.risk, id: Number(id) }, status: 'new', receipt_ref: receipt }, 'op-1'))
    .toThrow('登记回执数据格式异常')
})

it('核实回执校验状态、级别、期限空值与同号命令', () => {
  const assessReceipt: RiskReceiptDto = { ...receipt, command: 'assess', status: 'assessed', revision: '3' }
  const value = { risk: row.risk, status: 'assessed', level: 'high', deadline: null, receipt_ref: assessReceipt }
  expect(validateAssessResult(value, 'op-1')).toEqual(value)
  const omitted = { risk: value.risk, status: value.status, level: value.level, receipt_ref: value.receipt_ref }
  expect(validateAssessResult(omitted, 'op-1')).toEqual(value)
  expect(() => validateAssessResult({ ...omitted, deadline: 123 }, 'op-1')).toThrow('核实回执数据格式异常')
  expect(validateAssessResult({ ...value, deadline: '2026-11-22T17:00:00Z' }, 'op-1')).toEqual({
    ...value, deadline: '2026-11-22T17:00:00Z',
  })
  expect(() => validateAssessResult({ ...value, level: 'critical' }, 'op-1')).toThrow('核实回执数据格式异常')
  expect(() => validateAssessResult({ ...value, receipt_ref: { ...assessReceipt, command: 'create' } }, 'op-1'))
    .toThrow('核实回执数据格式异常')
})

it('责任确认回执校验风险引用与同号命令', () => {
  const assignReceipt: RiskReceiptDto = { ...receipt, command: 'assign', status: 'remediating' }
  expect(validateAssignResult({ risk: row.risk, receipt_ref: assignReceipt }, 'op-1'))
    .toEqual({ risk: row.risk, receipt_ref: assignReceipt })
  expect(() => validateAssignResult({ risk: row.risk }, 'op-1')).toThrow('责任确认回执数据格式异常')
})

it.each([
  ['回执缺操作号', { ...receipt, operation_id: '' }],
  ['回执缺命令', { ...receipt, command: 'unknown-command' }],
  ['回执缺状态', { ...receipt, status: 'unknown-status' }],
  ['回执缺发生时间', { ...receipt, created_at: ' ' }],
  ['replayed 非布尔', { ...receipt, replayed: 'yes' }],
  ['risk_id 数字漂移', { ...receipt, risk_id: 1 }],
  ['revision 越界', { ...receipt, revision: '9223372036854775808' }],
])('RiskReceipt 对象形状漂移显式报错：%s', (_name, drifted) => {
  expect(() => validateRiskReceipt(drifted)).toThrow('操作回执数据格式异常')
  expect(() => validateCreateResult({ risk: row.risk, status: 'new', receipt_ref: drifted }, 'op-1'))
    .toThrow('登记回执数据格式异常')
})

it('按原号查回的收据经形状校验，可选字段缺省宽容（Go omitempty）', () => {
  const replayed = { ...receipt, replayed: true }
  expect(validateRiskReceipt(replayed)).toEqual(replayed)
  const withoutRefs = { operation_id: 'op-2', command: 'assign', status: 'remediating', created_at: '2026-11-22T08:00:00Z', replayed: true }
  expect(validateRiskReceipt(withoutRefs)).toEqual(withoutRefs)
  expect(() => validateRiskReceipt('rcpt-1')).toThrow('操作回执数据格式异常')
  expect(() => validateRiskReceipt(null)).toThrow('操作回执数据格式异常')
})

it('只读核查按同号同命令匹配，跨命令与异号不匹配', () => {
  expect(riskReceiptMatches(receipt, 'op-1', 'create')).toBe(true)
  expect(riskReceiptMatches({ ...receipt, command: 'assess' }, 'op-1', 'create')).toBe(false)
  expect(riskReceiptMatches(receipt, 'op-2', 'create')).toBe(false)
})

it('只将生效的筛选与页码交给读取端口', () => {
  expect(riskListParams({ page: 3, page_size: 20 }, { q: ' 合成 ', level: 'high' }))
    .toEqual({ page: 3, page_size: 20, q: '合成', level: 'high' })
  expect(riskListParams({ page: 1, page_size: 20 }, { q: ' ', level: '' }))
    .toEqual({ page: 1, page_size: 20 })
})

it('登记保留大组织 ID，空的受影响组织与责任人不进入候选草稿', () => {
  const result = validateRiskRegistration({
    title: ' 合成漏洞 ', description: '合成说明', org_id: ` ${id} `, affected_org_id: ' ', owner_user_id: ' ',
  })
  expect(result).toEqual({
    draft: { title: '合成漏洞', description: '合成说明', org_id: id },
    errors: {},
  })
})

it('登记带出可选责任人与受影响组织', () => {
  const result = validateRiskRegistration({
    title: '合成漏洞', description: '', org_id: '91001',
    affected_org_id: ' 91002 ', owner_user_id: ' 92002 ',
  })
  expect(result.draft).toEqual({
    title: '合成漏洞', description: '', org_id: '91001',
    affected_org_id: '91002', owner_user_id: '92002',
  })
})

it('登记拦截空标题、超出 int64 的组织 ID 和非法责任人', () => {
  const result = validateRiskRegistration({
    title: ' ', description: '', org_id: '9223372036854775808', affected_org_id: '0', owner_user_id: 'abc',
  })
  expect(result.draft).toBeNull()
  expect(Object.keys(result.errors)).toEqual(['title', 'org_id', 'affected_org_id', 'owner_user_id'])
})

it('登记成对提交 finding_key 与资产引用（provider+external_id，含 trim）', () => {
  const result = validateRiskRegistration({
    title: '合成漏洞', description: '', org_id: '91001', affected_org_id: '', owner_user_id: '',
    finding_key: ' SYN-FINDING-001 ', asset_ref_provider: ' synthetic-cmdb ', asset_ref_external_id: ' asset-9 ',
  })
  expect(result.errors).toEqual({})
  expect(result.draft).toEqual({
    title: '合成漏洞', description: '', org_id: '91001',
    finding_key: 'SYN-FINDING-001', asset_ref: { provider: 'synthetic-cmdb', external_id: 'asset-9' },
  })
})

it('旧模式兼容：finding_key 与资产引用缺省或全空时不进入候选草稿', () => {
  const absent = validateRiskRegistration({
    title: '合成漏洞', description: '', org_id: '91001', affected_org_id: '', owner_user_id: '',
  })
  expect(absent.errors).toEqual({})
  expect(absent.draft).toEqual({ title: '合成漏洞', description: '', org_id: '91001' })
  expect(absent.draft).not.toHaveProperty('finding_key')
  expect(absent.draft).not.toHaveProperty('asset_ref')

  const blank = validateRiskRegistration({
    title: '合成漏洞', description: '', org_id: '91001', affected_org_id: '', owner_user_id: '',
    finding_key: ' ', asset_ref_provider: '', asset_ref_external_id: ' ',
  })
  expect(blank.errors).toEqual({})
  expect(blank.draft).toEqual({ title: '合成漏洞', description: '', org_id: '91001' })
})

it('发现键与资产引用不成对即拦截：缺发现键、缺资产或半填资产', () => {
  const base = { title: '合成漏洞', description: '', org_id: '91001', affected_org_id: '', owner_user_id: '' }
  const onlyFinding = validateRiskRegistration({ ...base, finding_key: 'SYN-FINDING-001' })
  expect(onlyFinding.draft).toBeNull()
  expect(Object.keys(onlyFinding.errors)).toEqual(['finding_key'])

  const onlyAsset = validateRiskRegistration({
    ...base, asset_ref_provider: 'synthetic-cmdb', asset_ref_external_id: 'asset-9',
  })
  expect(onlyAsset.draft).toBeNull()
  expect(Object.keys(onlyAsset.errors)).toEqual(['finding_key'])

  const halfAsset = validateRiskRegistration({
    ...base, finding_key: 'SYN-FINDING-001', asset_ref_provider: 'synthetic-cmdb',
  })
  expect(halfAsset.draft).toBeNull()
  expect(Object.keys(halfAsset.errors)).toEqual(['finding_key', 'asset_ref'])

  const externalOnly = validateRiskRegistration({
    ...base, asset_ref_external_id: 'asset-9',
  })
  expect(externalOnly.draft).toBeNull()
  expect(Object.keys(externalOnly.errors)).toEqual(['finding_key', 'asset_ref'])
})

// ─── 疑似同一风险（固定 Core a3c98e47 真实合同） ───
// associate 回执实势：直包 RiskReceipt，command='associate'、status 恒 'confirmed'
// （risk_operations.result_status 本命令定值，risk_association.go），携带规范两端
// risk_id（低端）/peer_id（高端），revision 不涉及（Go omitempty 缺省）。
const associateReceipt = (overrides: Record<string, unknown> = {}): Record<string, unknown> => ({
  operation_id: 'op-assoc-1',
  command: 'associate',
  status: 'confirmed',
  risk_id: '9007199254740993',
  peer_id: '9223372036854775807',
  created_at: '2026-12-02T12:00:00Z',
  replayed: false,
  ...overrides,
})

it('associate 回执精确通过：直包信封、status=confirmed、两端大 ID、revision 缺省', () => {
  const value = validateRiskReceipt(associateReceipt())
  expect(value).toMatchObject({
    command: 'associate', status: 'confirmed', risk_id: '9007199254740993', peer_id: '9223372036854775807',
  })
  expect(value.revision).toBeUndefined()
  expect(riskReceiptMatches(value, 'op-assoc-1', 'associate')).toBe(true)
  expect(validateAssociateResult(associateReceipt(), 'op-assoc-1').peer_id).toBe('9223372036854775807')
})

it.each([
  ['status 沿用旧状态集（confirmed 仅 associate 可用）', associateReceipt({ command: 'create' })],
  ['associate 带旧状态值', associateReceipt({ status: 'new' })],
  ['缺对端 peer_id', associateReceipt({ peer_id: undefined })],
  ['peer_id 数字漂移（int64 须字符串）', associateReceipt({ peer_id: 7 })],
  ['risk_id 空缺', associateReceipt({ risk_id: null })],
  ['对端 ID 越过 int64', associateReceipt({ peer_id: '9223372036854775808' })],
])('associate 回执漂移显式报错：%s', (_name, drifted) => {
  expect(() => validateAssociateResult(drifted, 'op-assoc-1')).toThrow()
})

it.each([['merge'], ['ASSOCIATE'], ['associate ']])('未知命令 %s 仍被拒收', command => {
  expect(() => validateRiskReceipt(associateReceipt({ command }))).toThrow('操作回执数据格式异常')
})

it('旧三命令保持原校验：状态按状态集，peer_id 出现即形状漂移', () => {
  expect(validateRiskReceipt({ ...receipt, peer_id: undefined }).command).toBe('create')
  expect(() => validateRiskReceipt({ ...receipt, peer_id: '91001' })).toThrow('操作回执数据格式异常')
  expect(() => validateRiskReceipt({ ...receipt, status: 'confirmed' })).toThrow('操作回执数据格式异常')
  expect(validateRiskReceipt({ ...receipt, command: 'assess' }).command).toBe('assess')
  expect(validateRiskReceipt({ ...receipt, command: 'assign', status: 'remediating' }).command).toBe('assign')
})

it('只读核查按同号同命令匹配 associate', () => {
  const value = validateRiskReceipt(associateReceipt({ replayed: true }))
  expect(riskReceiptMatches(value, 'op-assoc-1', 'associate')).toBe(true)
  expect(riskReceiptMatches(value, 'op-assoc-2', 'associate')).toBe(false)
  expect(riskReceiptMatches(value, 'op-assoc-1', 'assign')).toBe(false)
})

// 关联列表（GET /risk-items/{id}/associations）：data 为 RiskAssociationList，
// items 元素 id/human_key/title，total 为服务端可见总数，page/page_size 回显请求。
const associationList = (overrides: Record<string, unknown> = {}, items: unknown[] = [
  { id: '9007199254740993', human_key: 'RISK-20261122-0001', title: '合成漏洞' },
  { id: '9223372036854775807', human_key: 'RISK-20261201-0009', title: '合成对端漏洞' },
]): Record<string, unknown> => ({ items, total: items.length, page: 1, page_size: 20, ...overrides })

it('关联列表经投影校验并绑定请求分页，长 ID 保留字符串', () => {
  const value = validateAssociations(associationList(), 1, 20)
  expect(value.items.map(item => item.id)).toEqual(['9007199254740993', '9223372036854775807'])
  expect(value.items[1]).toEqual({ id: '9223372036854775807', human_key: 'RISK-20261201-0009', title: '合成对端漏洞' })
  expect(value.total).toBe(2)
  expect(value).toMatchObject({ page: 1, page_size: 20 })
})

it('超出末页：items 空而 total>0 是合法形态（服务端可见总数照显）', () => {
  expect(validateAssociations(associationList({ items: [], total: 2, page: 3 }), 3, 20))
    .toEqual({ items: [], total: 2, page: 3, page_size: 20 })
})

it.each([
  ['page 回显漂移', associationList({ page: 2 }), 1, 20],
  ['page_size 回显漂移', associationList({ page_size: 50 }), 1, 20],
  ['total 少于本页行数', associationList({ total: 1 }), 1, 20],
  ['total 非安全整数', associationList({ total: Number.MAX_SAFE_INTEGER + 1 }), 1, 20],
  ['items 元素 id 数字漂移', associationList({}, [{ id: 5, human_key: 'K', title: 'T' }]), 1, 20],
  ['items 元素 id 越过 int64', associationList({}, [{ id: '99999999999999999999', human_key: 'K', title: 'T' }]), 1, 20],
  ['items 元素缺标题类型', associationList({}, [{ id: '91001', human_key: 'K', title: 3 }]), 1, 20],
  ['items 非数组', associationList({ items: 'x' }), 1, 20],
  ['信封非对象', null, 1, 20],
])('关联列表漂移显式报错：%s', (_name, payload, page, size) => {
  expect(() => validateAssociations(payload, page, size)).toThrow('关联列表数据格式异常')
})

it('associate 回执按无序两端配对：顺序相反同认、异对端即误配', () => {
  const receipt = validateRiskReceipt(associateReceipt())
  // 固定 Core 规范化 (low,high)：请求顺序相反的合法回执同认（字符串逐字比较，不转数值）
  expect(riskReceiptMatchesAssociate(receipt, 'op-assoc-1', { id: '9223372036854775807', peer_id: '9007199254740993' })).toBe(true)
  expect(riskReceiptMatchesAssociate(receipt, 'op-assoc-1', { id: '9007199254740993', peer_id: '9223372036854775807' })).toBe(true)
  // 基线误配壮例：同号同命令但对端不同——不配对
  expect(riskReceiptMatchesAssociate(receipt, 'op-assoc-1', { id: '9007199254740993', peer_id: '9007199254740995' })).toBe(false)
  expect(riskReceiptMatchesAssociate(receipt, 'op-assoc-2', { id: '9007199254740993', peer_id: '9223372036854775807' })).toBe(false)
  // POST 边界绑定两端：同号同命令但异对端的回执显式拒绝
  expect(() => validateAssociateResult(
    associateReceipt({ peer_id: '9007199254740995' }), 'op-assoc-1',
    { operation_id: 'op-assoc-1', id: '9007199254740993', peer_id: '9223372036854775807' },
  )).toThrow('关联回执数据格式异常')
  expect(validateAssociateResult(
    { ...associateReceipt(), risk_id: '9223372036854775807', peer_id: '9007199254740993' }, 'op-assoc-1',
    { operation_id: 'op-assoc-1', id: '9007199254740993', peer_id: '9223372036854775807' },
  ).risk_id).toBe('9223372036854775807')
})
