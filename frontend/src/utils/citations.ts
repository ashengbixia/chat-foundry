import { getToolCalls } from './toolOutput'

export interface CitationSource { // 从后端工具结果恢复来源快照，不从模型正文猜测文件或编号
  id: number
  fileId: string
  filename: string
  content: string
  startOffset: number
  endOffset: number
  historical?: boolean
  originMessageId?: string
  originCreatedAt?: number
  sourceType?: 'web'
  url?: string
  retrievedAt?: number
  truncated?: boolean
  contextLimited?: boolean
}
function safeWebUrl(value: unknown): value is string {
  if (typeof value !== 'string' || /[\x00-\x20\x7f]/.test(value)) return false
  try { const url = new URL(value); return ['http:', 'https:'].includes(url.protocol) && !!url.hostname && !url.username && !url.password && ['', '80', '443'].includes(url.port) } catch { return false }
}
export function getCitationSources(output: unknown): CitationSource[] { // 历史和流式消息使用相同的来源数据
  const sources = new Map<number, CitationSource>() // 同一段原文重复检索时只展示一次
  const cached = Array.isArray(output) ? output.filter(item => item?.type === 'context_sources').map(item => ({ name: 'read_history_sources', failed: false, result: JSON.stringify({ chunks: item.chunks }) })) : []
  const final = Array.isArray(output) ? output.find(item => item?.type === 'turn_metadata' && Array.isArray(item.answer_sources)) : undefined
  const calls = final ? [{ name: 'read_history_sources', failed: false, result: JSON.stringify({ chunks: final.answer_sources }) }] : [...getToolCalls(output), ...cached]
  for (const call of calls) {
    if (call.failed || call.result === null || !['search_uploaded_files', 'read_uploaded_file', 'read_history_sources', 'summarize_uploaded_files', 'read_webpage', 'delegate_task', 'get_subagent_task', 'query_knowledge_files', 'grep_knowledge_files', 'view_knowledge_file', 'kb_exec', 'display_file', 'view_file', 'grep_chat_files', 'view_account_file'].includes(call.name)) continue
    try {
      const data = JSON.parse(call.result)
      const items = call.name === 'read_uploaded_file' ? [data] : data?.chunks
      if (!Array.isArray(items)) continue
      for (const item of items) {
        if (!item || !Number.isSafeInteger(item.citation_id) || item.citation_id < 1 || sources.has(item.citation_id)) continue
        const content = call.name === 'read_uploaded_file' ? item.text_content : item.content
        const start = call.name === 'read_uploaded_file' ? item.offset : item.start_offset
        const coverage = { truncated: item.truncated === true, contextLimited: item.context_limited === true }
        if (['read_webpage', 'read_history_sources', 'delegate_task', 'get_subagent_task'].includes(call.name) && item.source_type === 'web') {
          if (typeof content !== 'string' || !content.trim() || !Number.isSafeInteger(start) || start < 0 || !safeWebUrl(item.url) || typeof item.title !== 'string') continue
          sources.set(item.citation_id, { id: item.citation_id, fileId: '', filename: item.title || item.url, content, startOffset: start, endOffset: start + Array.from(content).length, sourceType: 'web', url: item.url, retrievedAt: typeof item.retrieved_at === 'number' ? item.retrieved_at : undefined, ...coverage, ...(item.historical === true ? { historical: true, originMessageId: typeof item.origin_message_id === 'string' ? item.origin_message_id : undefined, originCreatedAt: typeof item.origin_created_at === 'number' ? item.origin_created_at : undefined } : {}) })
          continue
        }
        if (typeof content !== 'string' || !content.trim() || typeof item.file_id !== 'string' || typeof item.filename !== 'string' || !Number.isSafeInteger(start) || start < 0) continue
        sources.set(item.citation_id, { id: item.citation_id, fileId: item.file_id, filename: item.filename, content, startOffset: start, endOffset: start + Array.from(content).length, ...coverage, ...(item.historical === true ? { historical: true, originMessageId: typeof item.origin_message_id === 'string' ? item.origin_message_id : undefined, originCreatedAt: typeof item.origin_created_at === 'number' ? item.origin_created_at : undefined } : {}) })
      }
    } catch { /* 损坏的旧记录不生成来源链接 */ }
  }
  return [...sources.values()].sort((left, right) => left.id - right.id)
}
export function locateCitation(text: string, source: CitationSource) { // 后端按Unicode字符计数，不能直接用JS的UTF-16位置切片
  let position = 0, start = 0, end = 0 // 字符数与浏览器字符串位置分别累计
  for (const character of text) {
    if (position < source.startOffset) start += character.length
    if (position < source.endOffset) end += character.length
    else break
    position++
  }
  const quote = text.slice(start, end) // 只有快照与当前原文一致时才高亮
  return { before: text.slice(0, start), quote, after: text.slice(end), matches: quote === source.content }
}
