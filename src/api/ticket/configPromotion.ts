import request from '@vea/request'
import type { TicketTypeFieldInput } from './index'

export const configPromotionImportPermission = 'ticket:type:import'
export const configPromotionManagePermission = 'ticket:type:manage'

export const TICKET_PROMOTION_MAX_BUNDLE_BYTES = 2 * 1024 * 1024
export const TICKET_PROMOTION_MAX_ENTITIES = 32
export const PROTECTED_PROMOTION_TYPE_CODES = new Set(['incident', 'request', 'risk_remediation'])
export const CHANGE_REF_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._-]{0,79}$/

export interface PromotionType {
  code: string
  name: string
  description: string
  states: unknown
  transitions: unknown
  transition_meta: unknown
  default_sla_hours: number
  fields: TicketTypeFieldInput[]
}

export interface PromotionTemplate {
  code: string
  type_code: string
  org_code: string
  name: string
  default_priority: number
  default_sla_minutes: number | null
  default_fields: unknown
}

export interface PromotionBundle {
  format: number
  types: PromotionType[]
  templates: PromotionTemplate[]
}

export interface PromotionEntity {
  kind: string
  code: string
}

export interface PromotionDifference {
  field: string
  before: unknown
  after: unknown
}

export interface PromotionTypeState {
  code: string
  active: boolean
  definition: {
    type_code: string
    definition_version: string
    definition_hash: string
  } | null
}

export interface PromotionChange extends PromotionEntity {
  action: 'create' | 'publish' | 'update' | 'unchanged' | string
  baseline_sha256: string
  differences: PromotionDifference[]
  current?: PromotionTypeState
}

export interface PromotionReference {
  kind: string
  code: string
  sha256: string
  options?: string[]
}

export interface PromotionPlan {
  target: string
  bundle_sha256: string
  plan_sha256: string
  changes: PromotionChange[]
  references: PromotionReference[]
}

export interface PromotionApplyRequest {
  bundle: PromotionBundle
  target: string
  bundle_sha256: string
  plan_sha256: string
  change_ref?: string
}

export interface PromotionResult extends PromotionEntity {
  before_sha256: string
  after_sha256: string
  changed: boolean
}

export interface PromotionReceipt {
  operation_id: string
  target: string
  bundle_sha256: string
  plan_sha256: string
  change_ref?: string
  results: PromotionResult[]
}

export interface PromotionInspection {
  bundle: PromotionBundle
  types: PromotionTypeState[]
  references: PromotionReference[]
}

function asRecord(value: unknown, errorMessage: string): Record<string, unknown> {
  if (value && typeof value === 'object' && !Array.isArray(value)) {
    return value as Record<string, unknown>
  }
  throw new Error(errorMessage)
}

export function utf8ByteLength(text: string): number {
  return new TextEncoder().encode(text).length
}

/** 构造重复键 Query URL（禁带 `[]`，避免 Gin QueryArray 取空）。 */
export function buildPromotionQueryUrl(basePath: string, typeCodes: string[], templateCodes: string[] = []): string {
  const params = new URLSearchParams()
  for (const code of typeCodes) {
    const trimmed = code.trim()
    if (trimmed) params.append('type', trimmed)
  }
  for (const code of templateCodes) {
    const trimmed = code.trim()
    if (trimmed) params.append('template', trimmed)
  }
  const query = params.toString()
  return query ? `${basePath}?${query}` : basePath
}

const ALLOWED_BUNDLE_KEYS = new Set(['format', 'types', 'templates'])

/** 预检并解析导入配置包（拦截非法 JSON、信封/回读产物、未知顶层字段及 >2 MiB 载荷）。 */
export function parseAndValidatePromotionBundle(rawText: string): PromotionBundle {
  const trimmed = rawText.trim()
  if (!trimmed) {
    throw new Error('请先上传或粘贴配置包 JSON')
  }
  let parsed: unknown
  try {
    parsed = JSON.parse(trimmed)
  } catch {
    throw new Error('配置包不是合法的 JSON 格式')
  }
  const obj = asRecord(parsed, '配置包根节点必须为 JSON 对象')

  if ('code' in obj && 'data' in obj && ('message' in obj || 'request_id' in obj)) {
    throw new Error('检测到接口响应信封对象，请提供导出的配置包（PromotionBundle）JSON')
  }
  if ('bundle' in obj && ('types' in obj || 'references' in obj)) {
    throw new Error('检测到回读核对产物（PromotionInspection），请上传导出的配置包（PromotionBundle）JSON')
  }
  const unknownKeys = Object.keys(obj).filter(key => !ALLOWED_BUNDLE_KEYS.has(key))
  if (unknownKeys.length > 0) {
    throw new Error(`配置包包含不允许的顶层字段：${unknownKeys.join('、')}`)
  }
  if (typeof obj.format !== 'number' || !Number.isInteger(obj.format) || obj.format < 1) {
    throw new Error('配置包缺少有效的 format 版本号')
  }
  if (!Array.isArray(obj.types) || !Array.isArray(obj.templates)) {
    throw new Error('配置包必须包含 types 与 templates 数组')
  }
  const totalEntities = obj.types.length + obj.templates.length
  if (totalEntities === 0) {
    throw new Error('配置包至少需包含 1 个工单类型或模板')
  }
  if (totalEntities > TICKET_PROMOTION_MAX_ENTITIES) {
    throw new Error(`配置包实体总数（${totalEntities}）超过上限 ${TICKET_PROMOTION_MAX_ENTITIES}`)
  }

  const bundle: PromotionBundle = {
    format: obj.format,
    types: obj.types as PromotionType[],
    templates: obj.templates as PromotionTemplate[],
  }
  const compactBytes = utf8ByteLength(JSON.stringify(bundle))
  if (compactBytes > TICKET_PROMOTION_MAX_BUNDLE_BYTES) {
    throw new Error(`配置包紧凑序列化后为 ${compactBytes} 字节，超过 2 MiB（${TICKET_PROMOTION_MAX_BUNDLE_BYTES} 字节）上限`)
  }
  return bundle
}

export async function exportTicketPromotionApi(typeCodes: string[], templateCodes: string[] = []): Promise<PromotionBundle> {
  if (!typeCodes.length) {
    throw new Error('请至少选择一个已发布工单类型')
  }
  const url = buildPromotionQueryUrl('/api/v1/ticket-types/config-promotion/export', typeCodes, templateCodes)
  const data: unknown = await request.get(url, { _silentError: true })
  const obj = asRecord(data, '导出配置包响应格式不正确')
  if (typeof obj.format !== 'number' || !Array.isArray(obj.types) || !Array.isArray(obj.templates)) {
    throw new Error('导出配置包响应缺少必要字段')
  }
  return {
    format: obj.format,
    types: obj.types as PromotionType[],
    templates: obj.templates as PromotionTemplate[],
  }
}

export async function planTicketPromotionApi(bundle: PromotionBundle): Promise<PromotionPlan> {
  const compactBytes = utf8ByteLength(JSON.stringify(bundle))
  if (compactBytes > TICKET_PROMOTION_MAX_BUNDLE_BYTES) {
    throw new Error(`配置包紧凑序列化后超过 2 MiB 上限`)
  }
  const data: unknown = await request.post('/api/v1/ticket-types/config-promotion/plan', bundle, { _silentError: true })
  const obj = asRecord(data, '导入预览响应格式不正确')
  if (
    typeof obj.target !== 'string' || !obj.target
    || typeof obj.bundle_sha256 !== 'string' || !obj.bundle_sha256
    || typeof obj.plan_sha256 !== 'string' || !obj.plan_sha256
    || !Array.isArray(obj.changes)
    || !Array.isArray(obj.references)
  ) {
    throw new Error('导入预览响应缺少必要字段')
  }
  return {
    target: obj.target,
    bundle_sha256: obj.bundle_sha256,
    plan_sha256: obj.plan_sha256,
    changes: obj.changes as PromotionChange[],
    references: obj.references as PromotionReference[],
  }
}

export async function applyTicketPromotionApi(input: PromotionApplyRequest, operationId: string): Promise<PromotionReceipt> {
  const key = operationId.trim()
  if (!key) {
    throw new Error('缺少操作号（Idempotency-Key）')
  }
  const payload: PromotionApplyRequest = {
    bundle: input.bundle,
    target: input.target,
    bundle_sha256: input.bundle_sha256,
    plan_sha256: input.plan_sha256,
    ...(input.change_ref?.trim() ? { change_ref: input.change_ref.trim() } : {}),
  }
  const compactBytes = utf8ByteLength(JSON.stringify(payload))
  if (compactBytes > TICKET_PROMOTION_MAX_BUNDLE_BYTES) {
    throw new Error(`导入请求体紧凑序列化后超过 2 MiB 上限`)
  }
  const data: unknown = await request.post('/api/v1/ticket-types/config-promotion/apply', payload, {
    _silentError: true,
    headers: { 'Idempotency-Key': key },
  })
  const obj = asRecord(data, '确认导入回执格式不正确')
  if (
    typeof obj.operation_id !== 'string' || !obj.operation_id
    || typeof obj.target !== 'string' || !obj.target
    || typeof obj.bundle_sha256 !== 'string' || !obj.bundle_sha256
    || typeof obj.plan_sha256 !== 'string' || !obj.plan_sha256
    || !Array.isArray(obj.results)
  ) {
    throw new Error('未能核实导入回执')
  }
  return {
    operation_id: obj.operation_id,
    target: obj.target,
    bundle_sha256: obj.bundle_sha256,
    plan_sha256: obj.plan_sha256,
    ...(typeof obj.change_ref === 'string' && obj.change_ref ? { change_ref: obj.change_ref } : {}),
    results: obj.results as PromotionResult[],
  }
}

export async function reviewTicketPromotionApi(typeCodes: string[], templateCodes: string[] = []): Promise<PromotionInspection> {
  if (!typeCodes.length) {
    throw new Error('缺少待核对的工单类型编码')
  }
  const url = buildPromotionQueryUrl('/api/v1/ticket-types/config-promotion/review', typeCodes, templateCodes)
  const data: unknown = await request.get(url, { _silentError: true })
  const obj = asRecord(data, '回读核对响应格式不正确')
  const bundleObj = asRecord(obj.bundle, '回读核对缺少配置包内容')
  if (
    typeof bundleObj.format !== 'number'
    || !Array.isArray(bundleObj.types)
    || !Array.isArray(bundleObj.templates)
    || !Array.isArray(obj.types)
    || !Array.isArray(obj.references)
  ) {
    throw new Error('回读核对响应缺少必要字段')
  }
  return {
    bundle: {
      format: bundleObj.format,
      types: bundleObj.types as PromotionType[],
      templates: bundleObj.templates as PromotionTemplate[],
    },
    types: obj.types as PromotionTypeState[],
    references: obj.references as PromotionReference[],
  }
}
