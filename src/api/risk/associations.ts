/**
 * 疑似同一风险 HTTP 适配（固定 Core 候选 a3c98e47 真实合同）：
 * - GET  /api/v1/risk-items/{id}/associations  分页只读（page/page_size，1..100；
 *   data=RiskAssociationList，total 为服务端可见总数，404 与锚点不可见同形）
 * - POST /api/v1/risk-items/associate          无序对写入（body 仅字符串
 *   operation_id/id/peer_id；data 直包 RiskReceipt，command='associate'——与旧
 *   create/assess/assign 的 Mutation 信封不同；同号同参幂等，同号异参 409）
 *
 * 路由与写授权沿冻结种子风险面（与 assess 同族的服务端 POST 判定）；
 * __generated__/schema 尚无此二路径（固定 Core 未上 main），DTO 沿风险模块本地契约
 * 手写（./contracts），Core 合入 main 后再经 pnpm codegen 补 RiskPostBody 校验，
 * 不改共享生成工具、不整仓刷新类型。
 */
import request from '@vea/request'
import {
  validateAssociations, validateAssociateResult, type RiskAssociateCommand,
  type RiskAssociationListDto, type RiskId, type RiskReceiptDto,
} from './contracts'

const silent = { _silentError: true }

export interface RiskAssociationPageParams {
  page: number
  page_size: number
}

/** 当前锚点可见的疑似同一风险（服务端按可见性过滤对端并给出可见总数） */
export async function listRiskAssociationsApi(id: RiskId, params: RiskAssociationPageParams, signal?: AbortSignal): Promise<RiskAssociationListDto> {
  const data: unknown = await request.get(`/api/v1/risk-items/${id}/associations`, { params, ...silent, signal })
  return validateAssociations(data, params.page, params.page_size)
}

/** 人工标记跨来源、跨指纹的疑似同一风险；回执两端按服务端规范化 (low,high) 返回，
 * 与请求绑定无序两端（顺序相反合法，异对端拒绝） */
export async function associateRisksApi(input: RiskAssociateCommand): Promise<RiskReceiptDto> {
  const data: unknown = await request.post('/api/v1/risk-items/associate', input, silent)
  return validateAssociateResult(data, input.operation_id, input)
}
