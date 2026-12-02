import { createApiError } from './errors'
import formats from '../../../backend/app/files/formats.json'
import type { FileContent, FileInfo } from '../types/file'

// 格式、大小与提示来自后端解析器使用的同一份清单。
export const MAX_UPLOAD_SIZE = formats.max_upload_bytes
const extensions = formats.groups.flatMap(group => group.extensions)
const imageExtensions = Object.keys(formats.chat_image_types)
export const UPLOAD_ACCEPT = extensions.join(',')
export const CHAT_UPLOAD_ACCEPT = [...extensions, ...imageExtensions].join(',')
export function isChatImage(filename: string): boolean {
  return imageExtensions.some(extension => filename.toLowerCase().endsWith(extension))
}
export function originalFileUrl(fileId: string): string {
  return '/api/files/' + encodeURIComponent(fileId) + '/original'
}
export const UPLOAD_FORMATS_LABEL = formats.summary
export async function deleteFile(fileId: string, signal?: AbortSignal): Promise<void> { // 删除成功返回204，不读取空响应正文
  const response = await fetch(`/api/files/${encodeURIComponent(fileId)}`, { method: 'DELETE', signal })
  if (!response.ok) throw await createApiError(response, '删除文件失败')
}
export async function listFiles(signal?: AbortSignal): Promise<FileInfo[]> { // 页面打开或手动刷新时读取全部文件基本信息
  const response = await fetch('/api/files', { headers: { Accept: 'application/json' }, signal })
  if (!response.ok) throw await createApiError(response, '读取文件列表失败')
  return await response.json()
}
export function validateTextFile(file: Pick<File, 'name' | 'size'>): string { // 前端提前提示，后端仍需实际校验
  if (!file.name || file.name.length > 255) return '文件名不能为空，且不能超过255个字符'
  if (file.name.lastIndexOf('.') < 1 || !extensions.some(extension => file.name.toLowerCase().endsWith(extension))) return formats.unsupported_message
  if (file.size === 0) return '不能上传空文件'
  if (file.size > MAX_UPLOAD_SIZE) return '文件大小不能超过5MB'
  return ''
}
export function validateChatAttachment(file: Pick<File, 'name' | 'size'>): string {
  if (!isChatImage(file.name)) return validateTextFile(file)
  if (file.name.length > 255 || file.name.lastIndexOf('.') < 1) return '图片文件名不合法'
  if (file.size === 0) return '不能上传空图片'
  if (file.size > MAX_UPLOAD_SIZE) return '图片大小不能超过5MB'
  return ''
}
export async function uploadFile(file: File, signal?: AbortSignal, options?: { chatAttachment?: boolean }): Promise<FileInfo> {
  const error = (options?.chatAttachment ? validateChatAttachment : validateTextFile)(file) // 避免无效文件发起网络请求
  if (error) throw new Error(error)
  const form = new FormData() // 浏览器自动生成 multipart 请求头与分隔符
  form.append('file', file)
  const response = await fetch('/api/files', { method: 'POST', body: form, signal })
  if (!response.ok) throw await createApiError(response, '上传文件失败')
  return await response.json()
}
export async function getFile(fileId: string, signal?: AbortSignal): Promise<FileInfo> { // 查询最新处理状态
  const response = await fetch(`/api/files/${encodeURIComponent(fileId)}`, { headers: { Accept: 'application/json' }, signal })
  if (!response.ok) throw await createApiError(response, '读取文件信息失败')
  return await response.json()
}
export async function rebuildFileIndex(fileId: string, signal?: AbortSignal): Promise<FileInfo> { // 202表示已安排后台任务，之后手动刷新状态
  const response = await fetch(`/api/files/${encodeURIComponent(fileId)}/index`, { method: 'POST', headers: { Accept: 'application/json' }, signal })
  if (!response.ok) throw await createApiError(response, '建立文件索引失败')
  return await response.json()
}
export async function getFileContent(fileId: string, signal?: AbortSignal): Promise<FileContent> { // 点击预览时才查询正文
  const response = await fetch(`/api/files/${encodeURIComponent(fileId)}/content`, { headers: { Accept: 'application/json' }, signal })
  if (!response.ok) throw await createApiError(response, '读取文件正文失败')
  return await response.json()
}
