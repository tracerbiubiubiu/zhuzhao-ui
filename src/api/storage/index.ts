/**
 * storage 域 API（phase5 S5——B5-1/B5-2/B5-3/B5-4 前端批）
 *
 * 端点面（05 号 A.4——全部走 @vea/request 信封）：
 * - presignUpload: 预签名直传（ticket 态必带 ticket_id——L2 在 handler 编排）
 * - confirm: 确认（HEAD 实测 + 翻 confirmed + ticket 态落绑）
 * - bindAvatar: 头像回写（B5-2）
 * - listAttachments / deleteAttachment: 工单附件区（B5-3）
 * - renderRichtext: 服务端 MD 白名单渲染（B5-4 渲染 SSOT）
 */

import request from '@vea/request'
import type { AxiosRequestConfig } from 'axios'
import type { components } from '@/api/__generated__/schema'

// ─── 类型 ───

export interface PresignResponse {
  upload_url: string
  method: string
  headers: Record<string, string>
  object_key: string
  expires_at: string
}

// Response fields follow the generated wire contract; the required keys below
// reflect fields always emitted by the Go models (Swagger marks them optional).
type FileObjectSchema = components['schemas']['github_com_tracerbiubiubiu_zhuzhao_internal_model.FileObject']
type AttachmentSchema = components['schemas']['github_com_tracerbiubiubiu_zhuzhao_internal_model.TicketAttachmentView']

export type ConfirmResponse = FileObjectSchema & Required<Pick<FileObjectSchema,
  'id' | 'bucket' | 'object_key' | 'purpose' | 'status' | 'file_name' | 'mime_type' | 'created_by' | 'created_at'
>>

export type AttachmentView = AttachmentSchema & Required<Pick<AttachmentSchema,
  'id' | 'ticket_id' | 'object_key' | 'file_name' | 'mime_type' | 'uploaded_by' | 'created_at'
>> & {
  uploaded_by_name?: string // 展示回填可缺省，未回填时降级为 uploaded_by
}

export type PresignPurpose =
  | 'avatar' | 'avatar_create'
  | 'ticket_attachment' | 'attachment_create'
  | 'ticket_richtext' | 'richtext_create'

// ─── API 调用 ───

/** 预签名直传（POST /storage/presign/upload——登录态自服务+L2 ticket 态 handler 编排） */
export async function presignUpload(data: {
  purpose: PresignPurpose
  file_name: string
  mime_type: string
  size_bytes: string
  ticket_id?: string
}, ...config: [AxiosRequestConfig?]): Promise<PresignResponse> {
  const res = await request.post('/api/v1/storage/presign/upload', data, ...config)
  return res as unknown as PresignResponse
}

/** 确认上传（POST /tickets/attachments/confirm——HEAD 实测+翻 confirmed+ticket 态落绑） */
export async function confirmUpload(data: { object_key: string; ticket_id?: string }, ...config: [AxiosRequestConfig?]): Promise<ConfirmResponse> {
  const res = await request.post('/api/v1/tickets/attachments/confirm', data, ...config)
  return res as unknown as ConfirmResponse
}

/** 头像回写（POST /storage/avatar/bind——本人 confirmed avatar 对象→users.avatar） */
export async function bindAvatar(data: { object_key: string }, ...config: [AxiosRequestConfig?]): Promise<ConfirmResponse> {
  const res = await request.post('/api/v1/storage/avatar/bind', data, ...config)
  return res as unknown as ConfirmResponse
}

/** 工单附件列表（GET /tickets/:id/attachments——L2 read 面） */
export async function listAttachments(ticketId: string): Promise<AttachmentView[]> {
  const res = await request.get(`/api/v1/tickets/${ticketId}/attachments`)
  return res as unknown as AttachmentView[]
}

/** 删除附件（POST /tickets/attachments/delete——L2 update 面，删关联+GC） */
export async function deleteAttachment(data: { ticket_id: string; object_key: string }): Promise<void> {
  await request.post('/api/v1/tickets/attachments/delete', data)
}

/** 服务端 MD 渲染（POST /tickets/richtext/render——白名单 HTML 出站） */
export async function renderRichtext(data: { content: string }): Promise<{ html: string }> {
  const res = await request.post('/api/v1/tickets/richtext/render', data)
  return res as unknown as { html: string }
}

// ─── 直传辅助（presign→PUT→confirm 三步封装） ───

/**
 * uploadAndConfirm 三步直传：
 * ① presign 拿 upload_url+headers → ② PUT 原生 fetch 直传（不带 auth——签名已钉）
 * → ③ confirm HEAD 实测翻 confirmed（ticket 态自动落绑）
 * 返回 confirm 后的 FileObject（含 object_key/status/etag 等）。
 */
export async function uploadAndConfirm(
  file: File,
  purpose: PresignPurpose,
  ticketId?: string,
  scope?: { assertCurrent: () => void; requestConfig: AxiosRequestConfig },
): Promise<ConfirmResponse> {
  const config: [AxiosRequestConfig?] = scope ? [scope.requestConfig] : []
  scope?.assertCurrent()
  const pre = await presignUpload({
    purpose,
    file_name: file.name,
    mime_type: file.type,
    size_bytes: String(file.size),
    ...(ticketId ? { ticket_id: ticketId } : {}),
  }, ...config)
  scope?.assertCurrent()
  // PUT 直传（原生 fetch——不带 Authorization，签名已含 Content-Type）
  const resp = await fetch(pre.upload_url, {
    method: pre.method,
    headers: pre.headers as Record<string, string>,
    body: file,
  })
  scope?.assertCurrent()
  if (!resp.ok) {
    throw new Error(`直传失败 HTTP ${resp.status}`)
  }
  return confirmUpload({
    object_key: pre.object_key,
    ...(ticketId ? { ticket_id: ticketId } : {}),
  }, ...config)
}
