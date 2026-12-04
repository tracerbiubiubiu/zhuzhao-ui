/**
 * ticket 域 API（P4-W4 工单域）
 *
 * 列表搜索严格对齐端点（无假搜索项）：type_code/status/priority/assignee=me/
 * created_by=me/keyword/created_from/to（2026-10-08 批——priority 存量即支持，
 * keyword/时间/me 为本批后端同补；keyword=标题 ILIKE 子串，纯数字 OR 工单 ID）。
 * Ticket 行无 version（乐观锁三件套=用户/组织/角色，工单除外）。
 */
import type { AxiosRequestConfig } from 'axios'
import request from '@vea/request'
import type { components, paths } from '@/api/__generated__/schema'
import { compareInt64Desc } from '@/utils/int64'
import type { TransitionInstanceInput } from './instanceActions'

/** 工单行（= model.Ticket 的 JSON 投影；assigned_to 可空——创建即未分派；
 * created_by_name/assignee_name 为 W4 后端回填字段（03 S9——real_name 优先/空回退
 * username/软删不回填），缺省时调用方降级显 ID；*_no 为工号消歧独立字段
 * （2026-10-13 展示统一批），UserNameText 统一渲染「人名(工号)」） */
export interface TicketRow {
  id: string
  type_code: string
  title: string
  description: string
  priority: number
  status: string
  created_by: string
  created_by_name?: string
  created_by_no?: string
  assigned_to?: string
  assignee_name?: string
  assignee_no?: string
  org_id: string
  org_path: string
  custom_data?: unknown
  sla_due_at?: string
  /** 进入当前状态时刻（S10 B10-4——超时扫描数据源） */
  status_changed_at?: string
  /** 催办上级·人工指定（S10 B10-4——dd §31 基线档；展示富化走 escalation_supervisor_name） */
  escalation_supervisor_id?: string
  created_at: string
  updated_at: string
}

/** 搜索参数严格对齐 GET /tickets（03 W4：状态筛选可列六态；assignee/created_by 仅支持
 * me（字面量，其余后端 400）；keyword 最长 50 字符；created_from/to=YYYY-MM-DD UTC 切日） */
export interface TicketListQuery {
  type_code?: string
  status?: string
  /** 多状态集合，逗号分隔，与 status/exclude_statuses 互斥。 */
  statuses?: string
  /** 排除状态集合；角标非终态含自定义状态，列表与导出同源过滤。 */
  exclude_statuses?: string
  priority?: number
  assignee?: 'me'
  created_by?: 'me'
  keyword?: string
  /** 标签筛选（S10 B10-2——精确匹配；可见性由后端 GetFilter 管线约束） */
  tag?: string
  created_from?: string
  created_to?: string
}

export async function listTicketsApi(
  params: { page: number; page_size: number } & TicketListQuery,
  config?: Pick<AxiosRequestConfig, '_silentError'>,
): Promise<{ list: TicketRow[]; total: number }> {
  const data = await request.get('/api/v1/tickets', { params, ...config })
  return data as unknown as { list: TicketRow[]; total: number }
}

type TicketDetailWire = NonNullable<
  paths['/api/v1/tickets/{id}']['get']['responses'][200]['content']['application/json']['data']
>
type TicketTaskRunWire = NonNullable<TicketDetailWire['task_runs']>[number]

export type TicketTaskRun = Required<Pick<TicketTaskRunWire,
  'operation_id' | 'task_id' | 'action' | 'ticket_revision' | 'definition_hash' | 'node' | 'status' | 'created_at'
>> & Pick<TicketTaskRunWire, 'reason' | 'completed_at'> & {
  result?: {
    report_profile: string
    submitted_field_count: number
    has_comment: boolean
  } | {
    document_revision: string
    noop: boolean
  }
}

export interface TicketDetail extends TicketRow {
  task_runs?: TicketTaskRun[]
}

/** 工单详情（静态路由 /tickets/:id 消费——W4 详情批扩评论/备注/流转） */
export async function getTicketApi(id: string, config?: Pick<AxiosRequestConfig, '_silentError'>): Promise<TicketDetail> {
  const data = await request.get(`/api/v1/tickets/${id}`, config)
  return data as unknown as TicketDetail
}

/** 工单类型（列表筛选下拉/发起表单 schema 拉取——operator 经 ticket_list 页面行共享 GET） */
export interface TicketTypeRow {
  id: string
  code: string
  name: string
  description: string
  default_sla_hours: number
  has_custom_fields: boolean
}

export interface ListTicketTypesOptions {
  includeInactive?: boolean
}

export function listTicketTypesApi(): Promise<TicketTypeRow[]>
export function listTicketTypesApi(options: ListTicketTypesOptions): Promise<TicketTypeRow[]>
export async function listTicketTypesApi(options?: ListTicketTypesOptions): Promise<TicketTypeRow[]> {
  // 响应为 {types:[...]} 包装（gin.H——与其他裸数组端点不同）
  const url = options?.includeInactive === true
    ? '/api/v1/ticket-types?include_inactive=true'
    : '/api/v1/ticket-types'
  const data = await request.get(url)
  return ((data as unknown as { types?: TicketTypeRow[] })?.types ?? [])
}

/** 类型管理行（S12 三件套——= model.TicketType 全量投影；states/transitions 为
 * JSONB 原文（配置即代码，管理页 JSON 源码模式），version 供 CAS 回传；
 * transition_meta=节点超时/催办策略（S10 B10-4——表单化编辑面数据源） */
export interface TicketTypeFullRow extends TicketTypeRow {
  states?: unknown
  transitions?: unknown
  transition_meta?: unknown
  is_active: boolean
  version: number
}

/** transition_meta 单节点段（S10 B10-4——表单化编辑面行模型） */
export interface TransitionMetaRow {
  state: string
  timeout_minutes?: number
  notify?: string[]
  reminder_interval_minutes?: number
  max_reminders?: number
}

/** 字段定义输入（ReplaceTypeFields——选项值和文件 MIME 白名单按字段类型传递） */
export interface TicketTypeFieldInput {
  field_key: string
  field_label: string
  field_type: 'input' | 'textarea' | 'number' | 'date' | 'select' | 'multi_select' | 'tips' | 'richtext' | 'radio' | 'rating' | 'file'
  field_options?: unknown
  /** B1-3 formula/extension 元数据（附录 A.2 方案 b）——`{"formula":"price*qty"}` */
  field_meta?: Record<string, unknown>
  required: boolean
  validate_regex?: string
  sort_order: number
}

export async function createTicketTypeApi(input: {
  code: string
  name: string
  description?: string
  is_active?: boolean
}): Promise<void> {
  await request.post('/api/v1/ticket-types', input, { _silentError: true })
}

/** 更新类型（patch；code 不可改入 body；states/transitions/transition_meta 传
 * JSONB 原文；version 可选 CAS——nil 保持旧 patch 行为，管理页应带上收 10006 内联） */
export async function updateTicketTypeApi(input: {
  id?: string
  code: string
  name?: string
  description?: string
  states?: unknown
  transitions?: unknown
  transition_meta?: unknown
  is_active?: boolean
  version?: number
}): Promise<{ version?: number } | undefined> {
  // Core 成功响应 data=更新后类型（response.OK(c, t)）——携带新版本，供工作区并发核定；
  // 旧调用方忽略返回值不受影响
  const data: unknown = await request.post('/api/v1/ticket-types/update', input, { _silentError: true })
  const version = (data as { version?: unknown } | null)?.version
  if (typeof version === 'number' && Number.isSafeInteger(version)) return { version }
  if (typeof version === 'string' && /^\d+$/.test(version)) return { version: Number(version) }
  return undefined
}

/** 删除类型（有工单禁删 → 409+10005） */
export async function deleteTicketTypeApi(input: string | { code: string; id: string; version: number }): Promise<void> {
  await request.post('/api/v1/ticket-types/delete', typeof input === 'string' ? { code: input } : input, { _silentError: true })
}

/** 字段全量替换（S12/S23：危险确认弹窗是前端硬要求——整组替换语义） */
export async function replaceTicketTypeFieldsApi(input: {
  id?: string
  code: string
  fields: TicketTypeFieldInput[]
  version?: number
}): Promise<void> {
  await request.post('/api/v1/ticket-types/fields/replace', input, { _silentError: true })
}

// ===== S12：模板管理（GET 共享行挂页、写挂 ticket:type:manage——000031 词表重排） =====

/** 模板行（= model.TicketTemplate 的 JSON 投影） */
export interface TicketTemplateRow {
  id: string
  code: string
  name: string
  type_code: string
  default_priority: number
  default_fields?: unknown
  default_sla_minutes?: number
  version: number
  org_id: string
  created_at: string
}

export async function listTicketTemplatesApi(): Promise<TicketTemplateRow[]> {
  // 响应为 {templates:[...]} 包装（gin.H 同款）
  const data = await request.get('/api/v1/ticket-templates')
  return ((data as unknown as { templates?: TicketTemplateRow[] })?.templates ?? [])
}

export async function createTicketTemplateApi(input: {
  code: string
  name: string
  type_code: string
  default_priority?: number
  default_fields?: unknown
  default_sla_minutes?: number
  org_id: string
}): Promise<void> {
  await request.post('/api/v1/ticket-templates', input, { _silentError: true })
}

/** 更新模板（patch；code/type_code/org 不可改；version 可选 CAS） */
export async function updateTicketTemplateApi(input: {
  id?: string
  code: string
  name?: string
  default_priority?: number
  default_fields?: unknown
  default_sla_minutes?: number
  version?: number
}): Promise<void> {
  await request.post('/api/v1/ticket-templates/update', input, { _silentError: true })
}

export async function deleteTicketTemplateApi(input: string | { code: string; id: string; version: number }): Promise<void> {
  await request.post('/api/v1/ticket-templates/delete', typeof input === 'string' ? { code: input } : input, { _silentError: true })
}

/** 自定义字段定义（= model.TicketTypeField 投影；field_type 七枚举） */
export interface TicketTypeFieldDef {
  id: string
  type_code: string
  field_key: string
  field_label: string
  field_type: 'input' | 'textarea' | 'number' | 'date' | 'select' | 'multi_select' | 'tips' | 'richtext' | 'radio' | 'rating' | 'file'
  /** select/multi_select 的选项（JSON——[{value,label}] 或字符串数组，渲染时归一） */
  field_options?: unknown
  field_meta?: Record<string, unknown> | null
  required: boolean
  validate_regex?: string
  sort_order: number
}

export async function getTicketTypeFieldsApi(typeCode: string, config?: Pick<AxiosRequestConfig, '_silentError'>): Promise<TicketTypeFieldDef[]> {
  // 响应为 {fields:[...]} 包装（gin.H——与 types 端点同款）
  const data = await request.get(`/api/v1/ticket-types/${typeCode}/fields`, config)
  const fields = (data as unknown as { fields?: TicketTypeFieldDef[] | null })?.fields
  if (fields === null) return []
  if (!Array.isArray(fields)) throw new Error('工单字段响应不完整，请重试')
  return fields
}

type GeneratedCreateTicketInput = components['schemas']['github_com_tracerbiubiubiu_zhuzhao_internal_model.CreateTicketRequest']

/** 发起沿generated契约；仍不暴露assigned_to。Swag无additionalProperties的
 * RawMessage object生成Record<string,never>，只此自由字段做窄适配，不放宽其他schema。 */
export type CreateTicketInput = Omit<GeneratedCreateTicketInput, 'assigned_to' | 'custom_data'> & {
  custom_data?: Record<string, unknown>
}

/** 创建成功返回完整 Ticket 对象（含 id/status/org_path 等——非 {id} 窄形，调用方按需解构） */
export async function createTicketApi(input: CreateTicketInput): Promise<TicketRow> {
  const data = await request.post('/api/v1/tickets', input, { _silentError: true })
  return data as unknown as TicketRow
}

/** 常见状态筛选标签。Phase5 S3a已提供配置流转入口；实际可执行动作由后端
 * available-transitions按类型图、权限、条件与校验器决定。审批节点仍属S3b。 */
export const TICKET_STATUSES: Array<{ value: string; label: string }> = [
  { value: 'open', label: '待处理' },
  { value: 'assigned', label: '已分派' },
  { value: 'in_progress', label: '进行中' },
  { value: 'pending_verify', label: '待验证' },
  { value: 'closed', label: '已关闭' },
  { value: 'cancelled', label: '已撤回' },
  { value: 'rejected', label: '已驳回' },
]

export const STATUS_LABEL: Record<string, string> = Object.fromEntries(
  TICKET_STATUSES.map((s) => [s.value, s.label]),
)

// ===== W4 详情批：评论/备注/关联/流转（S10/S11——按钮码 ticket:comment/note/relation/close/assign/update/delete） =====

/** 评论/备注行（= model.TicketComment 投影；作者为裸 user_id——comments 姓名回填
 * 属后续后端批，前端暂显 ID，勿 N+1 逐条反查） */
export interface TicketCommentRow {
  id: string
  ticket_id: string
  user_id: string
  content: string
  is_internal: boolean
  created_at: string
  /** 作者回填（2026-10-13 展示统一批）：姓名+工号独立字段，UserNameText 渲染 */
  created_by_name?: string
  created_by_no?: string
  evidence_version?: string
}

/** 评论列表（无分页——01 §8-W4：详情页「全部展示+条数上限提示」，勿假设 page/total） */
export async function getTicketCommentsApi(id: string): Promise<TicketCommentRow[]> {
  const data = await request.get(`/api/v1/tickets/${id}/comments`)
  return ((data as unknown as { comments?: TicketCommentRow[] })?.comments ?? [])
}

/** 发表公开评论（POST /tickets/comments） */
export async function createTicketCommentApi(ticketId: string, content: string): Promise<void> {
  await request.post('/api/v1/tickets/comments', { ticket_id: ticketId, content }, { _silentError: true })
}

/** 抄送行（S10 B10-1——「人名(工号)」富化同 TicketRow 口径；软删用户保留 ID 行） */
export interface TicketCCRow {
  user_id: string
  name?: string
  employee_no?: string
  role: string
  created_at: string
}

/** 抄送列表（GET /tickets/:id/cc——L2 read 面，不可见单 404 同形） */
export async function listTicketCCApi(id: string): Promise<TicketCCRow[]> {
  const data = await request.get(`/api/v1/tickets/${id}/cc`)
  return ((data as unknown as { cc?: TicketCCRow[] })?.cc ?? [])
}

/** 添加抄送（POST /tickets/cc——仅本人=读可见；含他人=update 权；幂等；ID数组元素保持精确字符串） */
export async function addTicketCCApi(input: { ticket_id: string; user_ids: string[] }): Promise<TicketCCRow[]> {
  const data = await request.post('/api/v1/tickets/cc', input, { _silentError: true })
  return ((data as unknown as { cc?: TicketCCRow[] })?.cc ?? [])
}

/** 标签行（S10 B10-2——默认共享+挂载人留痕富化） */
export interface TagRow {
  tag: string
  created_by: string
  created_by_name?: string
  created_by_no?: string
  created_at: string
}

/** 工单标签列表（GET /tickets/:id/tags——读可见面） */
export async function listTicketTagsApi(id: string): Promise<TagRow[]> {
  const data = await request.get(`/api/v1/tickets/${id}/tags`)
  return ((data as unknown as { tags?: TagRow[] })?.tags ?? [])
}

/** 添加标签（POST /tickets/tags——读可见面协作动作；单次 ≤20 个/单个 ≤50 字符；幂等） */
export async function addTicketTagsApi(input: { ticket_id: string; tags: string[] }): Promise<TagRow[]> {
  const data = await request.post('/api/v1/tickets/tags', input, { _silentError: true })
  return ((data as unknown as { tags?: TagRow[] })?.tags ?? [])
}

/** 移除标签（POST /tickets/tags/remove——自摘=读可见；摘他人挂的=update 权） */
export async function removeTicketTagApi(input: { ticket_id: string; tag: string }): Promise<void> {
  await request.post('/api/v1/tickets/tags/remove', input, { _silentError: true })
}

/** 统一转换执行（S3a B3-1——POST /tickets/transition；condition/validator 服务端判） */
export async function transitionTicketApi(input: TransitionInstanceInput, operationId?: string): Promise<TicketRow> {
  const data = await request.post('/api/v1/tickets/transition', input, {
    _silentError: true,
    ...(operationId ? { headers: { 'Idempotency-Key': operationId } } : {}),
  })
  return data as unknown as TicketRow
}

/** 当前用户可执行的转换列表（S3a B3-1——Jira condition 语义按用户过滤；前端按钮渲染依据） */
export async function listAvailableTransitionsApi(id: string, config?: Pick<AxiosRequestConfig, '_silentError'>): Promise<string[]> {
  const data = await request.get(`/api/v1/tickets/${id}/transitions/available`, config)
  const transitions = (data as unknown as { transitions?: string[] | null })?.transitions
  // 旧接口在流程没有出边时序列化 Go nil slice 为 null。
  if (transitions === null) return []
  if (!Array.isArray(transitions) || !transitions.every(to => typeof to === 'string' && to.trim())) {
    throw new Error('可用转换响应不完整，请刷新工单')
  }
  return transitions
}

/** 分派规则行（S3a B3-2——自动分派管理面） */
export interface AssignmentRuleRow {
  id: string
  type_code: string
  priority: number
  keyword?: string
  target_org: string
  target_user?: string
  enabled: boolean
  created_by: string
  created_at: string
}

/** 分派规则列表（S3a B3-2——GET /assignment-rules） */
export async function listAssignmentRulesApi(): Promise<AssignmentRuleRow[]> {
  const data = await request.get('/api/v1/assignment-rules')
  return ((data as unknown as { rules?: AssignmentRuleRow[] })?.rules ?? [])
}

/** 建分派规则（S3a B3-2——POST /assignment-rules；target_user 须属 target_org） */
export async function createAssignmentRuleApi(input: {
  type_code: string
  priority?: number
  keyword?: string
  target_org: string
  target_user?: string
  enabled?: boolean
}): Promise<AssignmentRuleRow> {
  const data = await request.post('/api/v1/assignment-rules', input, { _silentError: true })
  return data as unknown as AssignmentRuleRow
}

/** 删分派规则（S3a B3-2——POST /assignment-rules/delete） */
export async function deleteAssignmentRuleApi(id: string): Promise<void> {
  await request.post('/api/v1/assignment-rules/delete', { id }, { _silentError: true })
}

/** 启停分派规则（S3a B3-2——POST /assignment-rules/enabled） */
export async function updateAssignmentRuleEnabledApi(id: string, enabled: boolean): Promise<void> {
  await request.post('/api/v1/assignment-rules/enabled', { id, enabled }, { _silentError: true })
}

/** 工单导出（S10 B10-5——与列表同筛选参数/同可见性；xlsx blob 下载；>5 万行后端 400） */
export async function exportTicketsApi(params: TicketListQuery): Promise<Blob> {
  const clean: Record<string, string | number> = {}
  for (const [k, v] of Object.entries(params)) {
    if (v !== undefined && v !== '' && v !== null) clean[k] = v as string | number
  }
  const data = await request.get('/api/v1/tickets/export', { params: clean, responseType: 'blob', _silentError: true })
  return data as unknown as Blob
}

type TicketHandlingBody<K extends 'transfer' | 'withdraw'> =
  paths[`/api/v1/tickets/${K}`]['post']['requestBody']['content']['application/json']
type TicketHandlingResponse = components['schemas']['github_com_tracerbiubiubiu_zhuzhao_internal_model.TicketHandlingResult']

export type TicketHandlingCommand =
  | { kind: 'transfer'; body: TicketHandlingBody<'transfer'> }
  | { kind: 'withdraw'; body: TicketHandlingBody<'withdraw'> }

export async function handleTicketApi(command: TicketHandlingCommand, operationId: string): Promise<void> {
  const result = await request.post(`/api/v1/tickets/${command.kind}`, command.body, {
    _silentError: true, headers: { 'Idempotency-Key': operationId },
  }) as unknown as TicketHandlingResponse | null
  if (!result || result.id !== command.body.id || typeof result.revision !== 'string' || !/^[1-9]\d{0,18}$/.test(result.revision)
    || compareInt64Desc(result.revision, command.body.expected_revision) >= 0 || !result.status
    || (command.kind === 'transfer' ? result.assigned_to !== command.body.to_user_id : result.status !== 'cancelled')) {
    throw new Error('工单操作回执不完整，请按原操作核查')
  }
}

export type TicketStatsGroup = 'status' | 'priority' | 'type_code'
type GeneratedTicketStats = components['schemas']['github_com_tracerbiubiubiu_zhuzhao_internal_model.TicketStats']
type TicketStatsItem = NonNullable<GeneratedTicketStats['items']>[number]
export type TicketStats = Required<Omit<GeneratedTicketStats, 'items'>> & { items: Required<TicketStatsItem>[] }

export async function getTicketStatsApi(params: TicketListQuery & { group_by: TicketStatsGroup }, signal?: AbortSignal): Promise<TicketStats> {
  const data = await request.get('/api/v1/tickets/stats', { params, signal, _silentError: true })
  return data as unknown as TicketStats
}

/** 待办角标聚合（S10 B10-3——sections 开放 map；未知 section 前端忽略） */
export async function getBadgesApi(config?: Pick<AxiosRequestConfig, '_silentError'>): Promise<Record<string, number>> {
  const data = await request.get('/api/v1/badges', config)
  return ((data as unknown as { sections?: Record<string, number> })?.sections ?? {})
}

/** 移除抄送（POST /tickets/cc/remove——自摘=读可见；摘他人=update 权；幂等） */
export async function removeTicketCCApi(input: { ticket_id: string; user_id: string }): Promise<void> {
  await request.post('/api/v1/tickets/cc/remove', input, { _silentError: true })
}

/** 发表内部备注（POST /tickets/notes——仅创建人/处理人/admin 可见，服务端过滤） */
export async function createTicketNoteApi(ticketId: string, content: string): Promise<void> {
  await request.post('/api/v1/tickets/notes', { ticket_id: ticketId, content }, { _silentError: true })
}

export type TicketRelationCandidate = Pick<TicketRow, 'id' | 'title' | 'status'>

export async function listTicketRelationCandidatesApi(sourceTicketId: string, keyword: string): Promise<TicketRelationCandidate[]> {
  const params = { relation_source_id: sourceTicketId, keyword } satisfies NonNullable<paths['/api/v1/tickets']['get']['parameters']['query']>
  const data: unknown = await request.get('/api/v1/tickets', { params, _silentError: true })
  if (!Array.isArray(data)) throw new Error('关联候选响应格式不匹配')
  return data as TicketRelationCandidate[]
}

/** 关联行（= model.TicketRelation 投影；deleted_at 软删不返回） */
export interface TicketRelationRow {
  id: string
  source_ticket_id: string
  target_ticket_id: string
  relation_type: string
  created_by: string
  created_at: string
}

/** 关联列表（正反向均返回——渲染按 source 是否为本单判方向） */
export async function getTicketRelationsApi(id: string): Promise<TicketRelationRow[]> {
  const data = await request.get(`/api/v1/tickets/${id}/relations`, { _silentError: true })
  return ((data as unknown as { relations?: TicketRelationRow[] })?.relations ?? [])
}

/** 建立关联（relation_type 缺省 related；自关联 400/正反向判重 409——调用方内联呈现） */
export async function createTicketRelationApi(
  sourceTicketId: string,
  targetTicketId: string,
  relationType?: string,
): Promise<void> {
  await request.post('/api/v1/tickets/relations', {
    source_ticket_id: sourceTicketId,
    target_ticket_id: targetTicketId,
    ...(relationType ? { relation_type: relationType } : {}),
  }, { _silentError: true })
}

/** 编辑工单（patch：title/description/priority——后端字段级 COALESCE，nil 不覆盖；
 * closed 后 409+90004） */
export async function updateTicketApi(
  id: string,
  patch: { title?: string; description?: string; priority?: number },
): Promise<void> {
  await request.post('/api/v1/tickets/update', { id, ...patch }, { _silentError: true })
}

/** 关闭工单（状态机校验；成功无响应体——调用方靠失效刷新，勿依赖返回值） */
export async function closeTicketApi(id: string, comment?: string): Promise<void> {
  await request.post('/api/v1/tickets/close', { id, ...(comment ? { comment } : {}) }, { _silentError: true })
}

type GeneratedAssignTicketInput = components['schemas']['github_com_tracerbiubiubiu_zhuzhao_internal_model.AssignTicketRequest']

/** Swagger2的nullable生成边界仅在assigned_to补null；supervisor完全沿generated。 */
export type AssignTicketInput = Omit<GeneratedAssignTicketInput, 'assigned_to'> & {
  assigned_to?: GeneratedAssignTicketInput['assigned_to'] | null
}

/** 分派/取消分派；assignedTo=null取消分派，open/assigned按后端状态机推进。 */
export async function assignTicketApi(
  id: AssignTicketInput['id'],
  assignedTo: NonNullable<AssignTicketInput['assigned_to']> | null,
  escalationSupervisorId?: AssignTicketInput['escalation_supervisor_id'],
): Promise<void> {
  const input = {
    id,
    ...(assignedTo ? { assigned_to: assignedTo } : { assigned_to: null }),
    ...(escalationSupervisorId ? { escalation_supervisor_id: escalationSupervisorId } : {}),
  } satisfies AssignTicketInput
  await request.post('/api/v1/tickets/assign', input, { _silentError: true })
}

/** 删除工单（软删） */
export async function deleteTicketApi(id: string): Promise<void> {
  await request.post('/api/v1/tickets/delete', { id }, { _silentError: true })
}

/** B5-4 richtext 渲染（服务端消毒 SSOT——goldmark+bluemonday） */
export async function renderRichtextApi(content: string): Promise<string> {
  const data = await request.post('/api/v1/tickets/richtext/render', { content })
  return ((data as unknown as { html?: string })?.html ?? '')
}
