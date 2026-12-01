import request from '@vea/request'
import type { paths } from '@/api/__generated__/schema'
import type { RiskPostBody } from './contracts'

export interface DispatchPlanInput {
  items: { risk_id: string; expected_revision: string }[]
  target_org_id: string
  target_type_code: string
}

export type DispatchInput = RiskPostBody<'/api/v1/risk-items/dispatch'>

/** 仅后端确认当前仍有读权时出现；缺省时不可推断原票存在性。 */
export interface TicketReference {
  id: string
  ref: string
}

export interface DispatchPlanItem {
  risk_id: string
  revision: string
  human_key: string
  title: string
}

export interface DispatchPlanGroup {
  group_key: string
  owner_user_id: string
  ticket?: TicketReference
  items: DispatchPlanItem[]
}

export interface DispatchPlanBlock {
  risk_id: string
  reason: string
}

export interface DispatchPlan {
  plan_id: string
  plan_hash: string
  expires_at: string
  groups: DispatchPlanGroup[]
  blocked: DispatchPlanBlock[]
}

export type DispatchItemResult = 'created' | 'linked' | 'already_linked' | 'denied' | 'invalid' | 'conflict'

export interface DispatchItemOutcome {
  risk_id: string
  result: DispatchItemResult
  ticket?: TicketReference
  reason?: string
}

export interface DispatchGroupOutcome {
  group_key: string
  group_operation_id?: string
  status: 'completed' | 'failed'
  ticket?: TicketReference
  owner_user_id?: string
  owner_org_at_dispatch?: string
  items: DispatchItemOutcome[]
}

/** parent 状态：completed=全部组确定完成；failed=全部组确定失败（B2 P1 新增）；
 * partial=既有成功与确定失败混合；pending=尚有缺失组（缺失组结果未知） */
export interface DispatchResult {
  operation_id: string
  plan_id: string
  status: 'pending' | 'partial' | 'completed' | 'failed'
  groups: DispatchGroupOutcome[]
}

type DispatchPlanWire = Omit<DispatchPlan, 'groups' | 'blocked'> & {
  groups: (Omit<DispatchPlanGroup, 'items'> & { items: DispatchPlanItem[] | null })[] | null
  blocked?: DispatchPlanBlock[] | null
}

type DispatchResultWire = Omit<DispatchResult, 'groups'> & {
  groups: (Omit<DispatchGroupOutcome, 'items'> & { items: DispatchItemOutcome[] | null })[] | null
}

function assertDecimalInt64(value: unknown, allowZero: boolean): asserts value is string {
  if (typeof value !== 'string' || !/^(0|[1-9]\d*)$/.test(value)
    || (!allowZero && value === '0') || BigInt(value) > 9223372036854775807n) {
    throw new Error('风险、组织和版本必须为有效的十进制字符串')
  }
}

function normalizeList<T>(items: T[] | null): T[] {
  if (items === null) return [] // Go nil slice 的合法空集合。
  if (!Array.isArray(items)) throw new Error('派单响应不完整，请重新核对')
  return items
}

function assertResponseStrings(...values: unknown[]): void {
  if (values.some(value => typeof value !== 'string' || !value.trim())) {
    throw new Error('派单响应不完整，请重新核对')
  }
}

function validateTicket(ticket?: TicketReference): void {
  if (ticket === undefined) return
  assertDecimalInt64(ticket.id, false)
  assertResponseStrings(ticket.ref)
}

/** 预览只提交具名风险版本及目标配置，所有 int64 保持十进制字符串。 */
export async function planDispatch(input: DispatchPlanInput): Promise<DispatchPlan> {
  assertDecimalInt64(input.target_org_id, false)
  const items = input.items.map(item => {
    assertDecimalInt64(item.risk_id, false)
    assertDecimalInt64(item.expected_revision, true)
    return { risk_id: item.risk_id, expected_revision: item.expected_revision }
  })
  const data = await request.post('/api/v1/risk-items/dispatch-plan', {
    items, target_org_id: input.target_org_id, target_type_code: input.target_type_code,
  } satisfies RiskPostBody<'/api/v1/risk-items/dispatch-plan'>, { _silentError: true }) as unknown as DispatchPlanWire
  assertResponseStrings(data.plan_id, data.plan_hash, data.expires_at)
  if (!/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:Z|[+-]\d{2}:\d{2})$/.test(data.expires_at)
    || Number.isNaN(Date.parse(data.expires_at))) throw new Error('派单预览有效期无效，请重新核对')
  return {
    ...data,
    groups: normalizeList(data.groups).map(group => {
      assertResponseStrings(group.group_key)
      assertDecimalInt64(group.owner_user_id, false)
      validateTicket(group.ticket)
      const items = normalizeList(group.items)
      for (const item of items) {
        assertDecimalInt64(item.risk_id, false)
        assertDecimalInt64(item.revision, true)
      }
      return { ...group, items }
    }),
    blocked: (data.blocked === undefined ? [] : normalizeList(data.blocked)).map(block => {
      assertDecimalInt64(block.risk_id, false)
      assertResponseStrings(block.reason)
      return block
    }),
  }
}

function normalizeDispatchResult(data: DispatchResultWire, operationId: string): DispatchResult {
  assertResponseStrings(data.operation_id, data.plan_id)
  if (data.operation_id !== operationId) throw new Error('派单响应操作号不一致，请按原操作号核对')
  if (!['pending', 'partial', 'completed', 'failed'].includes(data.status)) throw new Error('派单结果状态无效，请按原操作号核对')
  return {
    ...data,
    groups: normalizeList(data.groups).map(group => {
      assertResponseStrings(group.group_key)
      if (!['completed', 'failed'].includes(group.status)) throw new Error('派单组状态无效，请按原操作号核对')
      if (group.group_operation_id !== undefined) assertResponseStrings(group.group_operation_id)
      if (group.owner_user_id !== undefined) assertDecimalInt64(group.owner_user_id, false)
      if (group.owner_org_at_dispatch !== undefined) assertDecimalInt64(group.owner_org_at_dispatch, false)
      validateTicket(group.ticket)
      const items = normalizeList(group.items)
      for (const item of items) {
        assertDecimalInt64(item.risk_id, false)
        if (!['created', 'linked', 'already_linked', 'denied', 'invalid', 'conflict'].includes(item.result)) {
          throw new Error('派单项结果无效，请按原操作号核对')
        }
        validateTicket(item.ticket)
        if (item.reason !== undefined) assertResponseStrings(item.reason)
      }
      return { ...group, items }
    }),
  }
}

/** 按原三元组提交或恢复，不添加业务覆盖字段，不自行重试或换号。 */
export async function applyDispatch(input: DispatchInput): Promise<DispatchResult> {
  const data = await request.post('/api/v1/risk-items/dispatch', {
    operation_id: input.operation_id, plan_id: input.plan_id, plan_hash: input.plan_hash,
  } satisfies DispatchInput, { _silentError: true }) as unknown as DispatchResultWire
  return normalizeDispatchResult(data, input.operation_id)
}

/** 只读取原操作已提交的结果；404 与丢响应原样拒绝，不续建、不回退提交。 */
export async function getDispatchOperation(operationId: string): Promise<DispatchResult> {
  const data = await request.get(`/api/v1/risk-items/dispatch-operations/${encodeURIComponent(operationId)}`, {
    _silentError: true,
  }) as unknown as DispatchResultWire
  return normalizeDispatchResult(data, operationId)
}

/** ─── 部门派单统计（GET /risk-items/dispatch-statistics，第 20 项 D13-M）───
 * wire 契约来自冻结源码 internal/service/riskdispatch/dept_stats.go：
 * int64 恒为十进制字符串；dept_id=0 表示未归属（现势无主部门/主体软删，或派单时
 * 未归属）；owner_name 软删主体为空串（冻结行不消失）。行集由服务端按当前主体
 * 工单可见性过滤后聚合，前端逐行显示——不重分桶、不合并 0/null 同投影键、不做
 * 客户端权限过滤替代服务端双重授权。 */

export interface DeptTodoStatRow {
  /** 责任人现主部门（0 = 未归属） */
  dept_id: string
  dept_name: string
  /** 在办工单数（同票计一次） */
  open_tickets: number
  /** 组内 distinct 风险条目数（资产/项口径，不是设备计数） */
  open_risks: number
  overdue_open_risks?: number
  open_risks_without_deadline?: number
}

export interface DeptHistoryStatRow {
  /** 派单成功时冻结的责任人 */
  owner_user_id: string
  /** 软删主体为空串（冻结行不消失） */
  owner_name: string
  /** owner_org_at_dispatch（0 = 派单时未归属） */
  dept_id: string
  dept_name: string
  dept_unrecorded?: boolean
  /** 派单成功组数 */
  dispatches: number
  /** 涉及工单数（组票 1:1，同票单口径计一次） */
  tickets: number
  /** 涉及风险关联数（重提重链不双计） */
  risks: number
}

export interface DispatchDeptStats {
  as_of?: string
  current: DeptTodoStatRow[]
  history: DeptHistoryStatRow[]
}

const deptStatsPath = '/api/v1/risk-items/dispatch-statistics'
type DeptStatsOperation = paths[typeof deptStatsPath]['get']
type DeptStatsWire = NonNullable<DeptStatsOperation['responses'][200]['content']['application/json']['data']>
type DeptStatsQuery = NonNullable<DeptStatsOperation['parameters']['query']>

export type DeptStatsDetailKind = NonNullable<DeptStatsQuery['detail']>
export type DeptStatsDetailQuery = DeptStatsQuery & {
  detail: DeptStatsDetailKind
  dept_id: string
  page: number
  page_size: number
}

export type DeptStatsDetailPage = Required<NonNullable<DeptStatsWire['detail']>> & {
  list: { id: string, title: string }[]
}

function isStatObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function statIncomplete(): Error {
  return new Error('部门统计响应不完整，请重新核对')
}

/** 与 assertDecimalInt64 同一规则（十进制字符串、允许 0、int64 上界），文案统一为
 * 统计响应不完整——服务端 int64 恒为字符串（dept_stats.go json tag `,string`）。 */
function assertStatId(value: unknown): asserts value is string {
  if (typeof value !== 'string' || !/^(0|[1-9]\d*)$/.test(value)
    || BigInt(value) > 9223372036854775807n) {
    throw statIncomplete()
  }
}

function assertStatCount(value: unknown): number {
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 0) throw statIncomplete()
  return value
}

function assertStatString(value: unknown): string {
  if (typeof value !== 'string') throw statIncomplete()
  return value
}

/** Core 固定契约：服务端以非 nil 数组返回（dept_stats.go `out := []Row{}`）。
 * 缺键/null/非数组属形状漂移，必须可感知拒绝而非伪空表。 */
function assertStatArray(value: unknown): unknown[] {
  if (!Array.isArray(value)) throw statIncomplete()
  return value
}

function toDeptTodoRow(value: unknown): DeptTodoStatRow {
  if (!isStatObject(value)) throw statIncomplete()
  assertStatId(value.dept_id)
  const deptName = assertStatString(value.dept_name)
  return {
    dept_id: value.dept_id, dept_name: deptName,
    open_tickets: assertStatCount(value.open_tickets), open_risks: assertStatCount(value.open_risks),
    ...(value.overdue_open_risks === undefined && value.open_risks_without_deadline === undefined ? {} : {
      overdue_open_risks: assertStatCount(value.overdue_open_risks),
      open_risks_without_deadline: assertStatCount(value.open_risks_without_deadline),
    }),
  }
}

function toDeptHistoryRow(value: unknown): DeptHistoryStatRow {
  if (!isStatObject(value)) throw statIncomplete()
  assertStatId(value.owner_user_id)
  const ownerName = assertStatString(value.owner_name)
  assertStatId(value.dept_id)
  const deptName = assertStatString(value.dept_name)
  const unrecorded = value.dept_unrecorded
  if (unrecorded !== undefined && (typeof unrecorded !== 'boolean' || (unrecorded && value.dept_id !== '0'))) {
    throw statIncomplete()
  }
  return {
    ...(unrecorded === undefined ? {} : { dept_unrecorded: unrecorded }),
    owner_user_id: value.owner_user_id, owner_name: ownerName, dept_id: value.dept_id, dept_name: deptName,
    dispatches: assertStatCount(value.dispatches), tickets: assertStatCount(value.tickets), risks: assertStatCount(value.risks),
  }
}

/** 读取部门派单统计：行级授权与聚合全在服务端（stats 路由策略 + 工单可见性谓词
 * fail-closed），浏览器侧只证明 UI 处理与请求上下文，不做任何客户端权限过滤。 */
export async function getDispatchStatisticsApi(signal?: AbortSignal): Promise<DispatchDeptStats> {
  const data = await request.get(deptStatsPath, {
    _silentError: true, signal,
  }) as unknown as DeptStatsWire
  if (data.as_of !== undefined && (typeof data.as_of !== 'string' || !Number.isFinite(Date.parse(data.as_of)))) {
    throw statIncomplete()
  }
  return {
    ...(data.as_of === undefined ? {} : { as_of: data.as_of }),
    current: assertStatArray(data.current).map(toDeptTodoRow),
    history: assertStatArray(data.history).map(toDeptHistoryRow),
  }
}


export async function getDispatchStatisticsDetailApi(query: DeptStatsDetailQuery, signal?: AbortSignal): Promise<DeptStatsDetailPage> {
  const data = await request.get(deptStatsPath, {
    params: query, _silentError: true, signal,
  }) as unknown as DeptStatsWire
  const page = data.detail
  if (!page || page.page !== query.page || page.page_size !== query.page_size) throw statIncomplete()
  const total = assertStatCount(page.total)
  const list = assertStatArray(page.list).map((item) => {
    if (!isStatObject(item)) throw statIncomplete()
    assertStatId(item.id)
    if (item.id === '0') throw statIncomplete()
    return { id: item.id, title: assertStatString(item.title) }
  })
  if (list.length > query.page_size || list.length > total) throw statIncomplete()
  return { list, total, page: page.page, page_size: page.page_size }
}
