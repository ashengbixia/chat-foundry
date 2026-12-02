import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import test from 'node:test'
import { createSSRApp } from 'vue'
import { renderToString } from '@vue/server-renderer'
import { parse, compileScript } from '@vue/compiler-sfc'
import ts from 'typescript'
import { createTypeScriptLoader } from './helpers/loadTypeScript.mjs'

const utils = createTypeScriptLoader()('src/utils/toolOutput.ts') // 测试实际的记录解析方法
test('仅入口网页展示真实安全链接并区别于正文和资料充分', () => {
  const raw = JSON.stringify({ status: 'navigation_only', links: [{ title: '电影频道', url: 'https://example.com/movies' }, { title: '非法链接', url: 'javascript:alert(1)' }], notice: '尚未取得正文' })
  assert.equal(utils.getNavigationPreview(raw).links.length, 1)
  assert.equal(utils.getToolStatus({ result: raw }, 'completed'), '仅取得入口链接')
  assert.equal(utils.getToolStatus({ result: '{"outcome":"insufficient_evidence"}' }, 'completed'), '执行结束 · 资料不足')
})
const call = (id, name = 'get_current_time') => ({ type: 'function_call', call_id: id, name, arguments: '{}' })
const result = (id, output = '{"timezone":"Asia/Shanghai"}') => ({ type: 'function_call_output', call_id: id, output })
function component(filename, mocks) { // 在内存编译真实 Vue 组件，用服务端渲染检查最终 HTML
  const source = readFileSync(new URL(`../src/components/chat/${filename}`, import.meta.url), 'utf8')
  const { descriptor } = parse(source)
  const script = compileScript(descriptor, { id: filename, inlineTemplate: true })
  const code = ts.transpileModule(script.content, { compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022, esModuleInterop: true } }).outputText
  const module = { exports: {} }
  const require = createRequire(import.meta.url)
  new Function('require', 'module', 'exports', code)((name) => mocks[name] ?? (name === '../AppIcon.vue' ? component('../AppIcon.vue', {}) : require(name)), module, module.exports)
  return module.exports.default
}
const processUtils = createTypeScriptLoader()('src/utils/messageProcess.ts')
const FileToolPreview = component('FileToolPreview.vue', {})
const ToolCallList = component('ToolCallList.vue', { '../../utils/toolOutput': utils, '../../utils/messageProcess': processUtils, './SubagentTasks.vue': { render: () => null }, './FileToolPreview.vue': FileToolPreview })
const MessageProcess = component('MessageProcess.vue', { '../../utils/toolOutput': utils, '../../utils/messageProcess': processUtils, '../../utils/markdown': createTypeScriptLoader()('src/utils/markdown.ts'), './ToolCallList.vue': ToolCallList })
const loader = createTypeScriptLoader()
const MessageAnswer = component('MessageAnswer.vue', { '../../utils/markdown': loader('src/utils/markdown.ts'), '../../utils/citations': loader('src/utils/citations.ts'), '../../utils/dialog': loader('src/utils/dialog.ts'), '../../api/files': loader('src/api/files.ts'), '../../api/errors': loader('src/api/errors.ts') })
const UserQuestionCard = component('UserQuestionCard.vue', {})
const MessageList = component('MessageList.vue', { '../../api/files': loader('src/api/files.ts'), '../../stores/site': loader('src/stores/site.ts'), './MessageProcess.vue': MessageProcess, '../../utils/messageProcess': processUtils, './MessageAnswer.vue': MessageAnswer, './FileToolPreview.vue': FileToolPreview, '../../utils/toolOutput': utils, './UserQuestionCard.vue': UserQuestionCard, './FollowUps.vue': { render: () => null }, '../../utils/userQuestions': loader('src/utils/userQuestions.ts') })
const MessageInput = component('MessageInput.vue', { '../../api/files': loader('src/api/files.ts'), './ComposerResourceMenu.vue': component('ComposerResourceMenu.vue', { '../../api/files': loader('src/api/files.ts'), '../../api/knowledge': loader('src/api/knowledge.ts') }) })

test('来源只从配对工具结果恢复，快照定位兼容中文及emoji', () => {
  const citations = loader('src/utils/citations.ts')
  const snapshot = { file_id: 'f1', filename: '资料.txt', citation_id: 1, offset: 2, text_content: '原文😀' }
  const output = [call('a', 'read_uploaded_file'), result('a', JSON.stringify(snapshot)), result('orphan', JSON.stringify({ ...snapshot, citation_id: 99 }))]
  const sources = citations.getCitationSources(output)
  assert.equal(sources.length, 1)
  assert.equal(sources[0].endOffset, 5)
  assert.deepEqual(citations.locateCitation('中😀原文😀后文', sources[0]), { before: '中😀', quote: '原文😀', after: '后文', matches: true })
  assert.equal(citations.locateCitation('已变化的正文', sources[0]).matches, false)
})

test('网页引用从已保存快照恢复URL和读取时间，拒绝不安全链接', () => {
  const citations = loader('src/utils/citations.ts')
  const chunk = { source_type: 'web', url: 'https://example.com/article', title: '网页文章', content: '原文😀', start_offset: 3, citation_id: 1, retrieved_at: 100 }
  const sources = citations.getCitationSources([call('w', 'read_webpage'), result('w', JSON.stringify({ chunks: [chunk] }))])
  assert.equal(sources[0].sourceType, 'web')
  assert.equal(sources[0].url, chunk.url)
  assert.equal(sources[0].retrievedAt, 100)
  assert.equal(sources[0].endOffset, 6)
  for (const url of ['javascript:alert(1)', 'file:///private', 'https://user:password@example.com']) {
    assert.equal(citations.getCitationSources([call('w', 'read_webpage'), result('w', JSON.stringify({ chunks: [{ ...chunk, url }] }))]).length, 0)
  }
})

test('搜索候选显示摘要卡片且不冒充已读来源，不安全地址不生成链接', async () => {
  const data = { status: 'ok', query: 'Python 文档', provider: 'bing', results: [{ title: '官方文档', url: 'https://example.com/docs', snippet: '搜索摘要' }, { title: '非法地址', url: 'javascript:alert(1)', snippet: '不应显示' }] }
  const output = [call('search', 'search_web'), result('search', JSON.stringify(data))]
  const parsed = utils.getSearchPreview(JSON.stringify(data))
  assert.equal(parsed.results.length, 1)
  assert.equal(loader('src/utils/citations.ts').getCitationSources(output).length, 0)
  const html = await renderToString(createSSRApp(ToolCallList, { output }))
  assert.match(html, /尚未读取网页原文/)
  assert.match(html, /https:\/\/example.com\/docs/)
  assert.ok(!html.includes('href="javascript:'))
})

test('历史来源保留原回答信息，分段总结显示覆盖范围并以原文生成引用', async () => {
  const citations = loader('src/utils/citations.ts')
  const historical = { file_id: 'f1', filename: '历史资料.txt', citation_id: 1, start_offset: 3, content: '真正的原文', historical: true, origin_message_id: 'answer-before', origin_created_at: 100 }
  const sources = citations.getCitationSources([call('h', 'read_history_sources'), result('h', JSON.stringify({ chunks: [historical] }))])
  assert.equal(sources[0].historical, true)
  assert.equal(sources[0].originMessageId, 'answer-before')
  const summary = { chunks: [{ ...historical, historical: false, summary: '模型生成的归纳' }], total_files: 3, complete_files: 1, complete: false }
  assert.equal(citations.getCitationSources([call('s', 'summarize_uploaded_files'), result('s', JSON.stringify(summary))])[0].content, '真正的原文')
  const html = await renderToString(createSSRApp(ToolCallList, { output: [call('s', 'summarize_uploaded_files'), result('s', JSON.stringify(summary))] }))
  assert.match(html, /完整覆盖 1\/3 份/)
  assert.match(html, /其余未完整读取/)
})

test('按 ID 配对工具，保留调用顺序并忽略孤立结果', () => {
  assert.deepEqual(utils.getToolCalls([call('a'), call('b'), result('b', '第二个结果'), result('a'), result('orphan')]), [
    { callId: 'a', name: 'get_current_time', arguments: '{}', result: '{"timezone":"Asia/Shanghai"}', failed: false },
    { callId: 'b', name: 'get_current_time', arguments: '{}', result: '第二个结果', failed: false },
  ])
})
test('缺少结果、错误结果和空结果应区分展示', () => {
  const calls = utils.getToolCalls([call('a'), call('b'), result('b', '{"error":"工具失败"}'), call('c'), result('c', '')])
  assert.equal(calls[0].result, null)
  assert.equal(calls[1].failed, true)
  assert.equal(calls[2].result, '')
})
test('旧消息和损坏记录不导致页面报错', () => {
  for (const output of [undefined, null, {}, 'bad', [null, 1, {}, { ...call('a'), arguments: 1 }, { type: 'message' }]]) assert.deepEqual(utils.getToolCalls(output), [])
  assert.equal(utils.formatToolValue('不是JSON'), '不是JSON')
  assert.equal(utils.formatToolValue('{"中文":1}'), '{\n  "中文": 1\n}')
})
test('工具记录实际渲染成可折叠区域，JSON 结果可读且文本被转义', async () => {
  const html = await renderToString(createSSRApp(ToolCallList, { output: [call('a'), result('a', '{"内容":"<script>alert(1)</script>"}')] }))
  assert.match(html, /<details/)
  assert.match(html, /<summary>/)
  assert.match(html, /查询当前时间/)
  assert.match(html, /get_current_time/)
  assert.match(html, /已返回结果/)
  assert.match(html, /&lt;script&gt;/)
  assert.ok(!html.includes('<script>'))
})
test('无结果和返回错误的历史记录不误报成功', async () => {
  const html = await renderToString(createSSRApp(ToolCallList, { output: [call('a'), call('b'), result('b', '{"error":"工具失败"}')] }))
  assert.match(html, /未记录结果/)
  assert.match(html, /返回错误/)
  assert.ok(!html.includes('已返回结果'))
})
test('消息列表保留助手正文，只有助手的工具记录会展示', async () => {
  const output = [call('a'), result('a')]
  const messages = [{ id: 'user', role: 'user', content: '用户正文', status: 'completed', error: null, output }, { id: 'assistant', role: 'assistant', content: '助手正文', status: 'completed', error: null, output }]
  const html = await renderToString(createSSRApp(MessageList, { messages }))
  assert.equal((html.match(/class="tool-call"/g) ?? []).length, 1)
  assert.match(html, /用户正文/)
  assert.match(html, /助手正文/)
})

test('压缩标记挂在原消息前且默认收起，摘要内容按普通文字展示', async () => {
  const messages = [{ id: 'anchor', role: 'user', content: '继续讨论', status: 'completed', output: [], context_summary: { text: '<script>旧目标</script>', through_sequence: 20 } }]
  const html = await renderToString(createSSRApp(MessageList, { messages }))
  assert.equal((html.match(/<article/g) ?? []).length, 1)
  assert.match(html, /此前对话已压缩/)
  assert.match(html, /&lt;script&gt;旧目标/)
  assert.ok(!html.includes('<details open'))
})

test('文件展示工具直接显示安全正文预览，新工具来源也能引用', async () => {
  const payload = { display_file: true, chunks: [{ file_id: 'f', filename: '规则.txt', content: '<script>原文</script>', start_offset: 4, citation_id: 1 }], has_more: true }
  const output = [call('preview', 'display_file'), result('preview', JSON.stringify(payload))]
  const html = await renderToString(createSSRApp(MessageList, { messages: [{ id: 'preview', role: 'assistant', content: '文件已展示', output, status: 'completed' }] }))
  assert.match(html, /提取正文预览/)
  assert.match(html, /&lt;script&gt;原文/)
  const sources = loader('src/utils/citations.ts').getCitationSources(output)
  assert.equal(sources[0].filename, '规则.txt')
  assert.equal(sources[0].startOffset, 4)
})

test('追问卡片展示选项与自由输入入口，不预先代替用户选择', async () => {
  const call = { callId: 'ask', status: 'awaiting_user', answers: {}, questions: [{ id: 'scope', question: '选择范围？', allow_other: true, options: [{ label: '基础', description: '常用流程' }, { label: '完整', description: '更多场景' }] }] }
  const html = await renderToString(createSSRApp(UserQuestionCard, { call, messageId: 'question', active: true }))
  assert.match(html, /提交并继续/)
  assert.match(html, /自己填写/)
  assert.match(html, /推荐/)
  assert.ok(!/<input[^>]*\schecked/.test(html))
  assert.match(html, /<button[^>]*disabled[^>]*>提交并继续/)
})

test('实时调用随消息结束状态切换，不会在取消或报错后继续转圈', async () => {
  for (const [status, label] of [['generating', '正在调用'], ['cancelled', '已停止，未收到结果'], ['failed', '调用中断，未收到结果'], ['completed', '未记录结果']]) {
    const html = await renderToString(createSSRApp(ToolCallList, { output: [call('a')], status }))
    assert.ok(html.includes(label))
    if (status !== 'generating') assert.ok(!html.includes('正在调用'))
  }
  const html = await renderToString(createSSRApp(ToolCallList, { output: [call('a'), result('a')], status: 'generating' }))
  assert.ok(html.includes('已返回结果'))
  assert.ok(!html.includes('正在调用'))
})

test('历史消息展示附件名称和大小，同名附件用 ID 区分', async () => {
  const messages = [{ id: 'user', role: 'user', content: '问题', status: 'completed', error: null, output: [], attachments: [{ file_id: 'abcdefgh-1', filename: '<资料>.txt', size: 12 }] }]
  const html = await renderToString(createSSRApp(MessageList, { messages }))
  assert.match(html, /消息附件/)
  assert.match(html, /&lt;资料&gt;\.txt/)
  assert.match(html, /12\s*字节/)
  assert.match(html, /abcdefgh/)
})

test('输入区展示待发送附件和移除按钮，忙碌时禁用', async () => {
  const html = await renderToString(createSSRApp(MessageInput, { modelValue: '问题', inputDisabled: true, sendDisabled: true, sending: true, attachments: [{ file_id: 'file-1', filename: '测试.txt', size: 10 }] }))
  assert.match(html, /本次问题的附件/)
  assert.match(html, /测试\.txt/)
  assert.match(html, /移除附件 测试\.txt/)
  assert.match(html, /<button[^>]*disabled[^>]*aria-label="移除附件 测试\.txt"/)
})

test('附件读取工具展示中文名称和实际正文片段', async () => {
  const html = await renderToString(createSSRApp(ToolCallList, { output: [call('read-1', 'read_uploaded_file'), result('read-1', '{"text_content":"附件中的正文","has_more":false}')], status: 'completed' }))
  assert.match(html, /读取附件正文/)
  assert.match(html, /附件中的正文/)
  assert.match(html, /已返回结果/)
})

test('已删除文件保留历史附件名称和大小，并显示删除标记', async () => {
  const messages = [{ id: 'user', role: 'user', content: '原问题', status: 'completed', error: null, output: [], attachments: [{ file_id: 'old-file', filename: '旧资料.txt', size: 12, deleted: true }] }]
  const html = await renderToString(createSSRApp(MessageList, { messages }))
  assert.match(html, /旧资料\.txt/)
  assert.match(html, /12\s*字节/)
  assert.match(html, /文件已删除/)
  assert.match(html, /原问题/)
})

const retrievalResult = { status: 'ok', query: '住宿上限', chunks: [{ file_id: 'file-1', filename: '<规定>.txt', chunk_id: 'chunk-1', chunk_index: 2, start_offset: 1700, end_offset: 1710, content: '住宿上限437元。<script>alert(1)</script>', distance: 0.18, truncated: false }], unavailable_files: [], notice: '候选片段不代表全文，距离不是正确率。', truncated: false }

test('检索来源卡片展示文件名、块序号、原文位置和正文，文本仍转义', async () => {
  const html = await renderToString(createSSRApp(ToolCallList, { output: [call('s1', 'search_uploaded_files'), result('s1', JSON.stringify(retrievalResult))], status: 'completed' }))
  for (const text of ['检索附件内容', '1 个片段', '&lt;规定&gt;.txt', '片段 3', '1700', '1710', '住宿上限437元', '查看原始调用数据']) assert.ok(html.includes(text), text)
  assert.ok(!html.includes('<script>'))
  assert.match(html, /&lt;script&gt;/)
})

test('索引不可用与没有命中分别提示，长度截断和部分文件失败可见', async () => {
  const unavailable = { ...retrievalResult, status: 'unavailable', chunks: [], unavailable_files: [{ file_id: 'file-1', filename: '规定.txt', message: '请先建立索引' }] }
  const html = await renderToString(createSSRApp(ToolCallList, { output: [call('s1', 'search_uploaded_files'), result('s1', JSON.stringify(unavailable))] }))
  assert.match(html, /索引不可用/)
  assert.match(html, /请先建立索引/)
  const empty = await renderToString(createSSRApp(ToolCallList, { output: [call('s2', 'search_uploaded_files'), result('s2', JSON.stringify({ ...unavailable, status: 'no_matches', unavailable_files: [] }))] }))
  assert.match(empty, /没有找到可用的候选片段/)
  const truncated = utils.getRetrievalPreview(JSON.stringify({ ...retrievalResult, truncated: true, chunks: [{ ...retrievalResult.chunks[0], truncated: true }] }))
  assert.equal(truncated.truncated, true)
  assert.equal(truncated.chunks[0].truncated, true)
})

test('异常检索结果回退原始展示，非法片段不会渲染为来源卡片', async () => {
  for (const value of [null, 'bad-json', '[]', '{"error":"失败"}', '{"status":"ok","chunks":{}}']) assert.equal(utils.getRetrievalPreview(value), null)
  const parsed = utils.getRetrievalPreview(JSON.stringify({ ...retrievalResult, chunks: [null, {}, { ...retrievalResult.chunks[0], start_offset: -1 }, { ...retrievalResult.chunks[0], content: {} }, retrievalResult.chunks[0]] }))
  assert.equal(parsed.chunks.length, 1)
  const html = await renderToString(createSSRApp(ToolCallList, { output: [call('s1', 'search_uploaded_files'), result('s1', '损坏的旧结果')] }))
  assert.match(html, /损坏的旧结果/)
  assert.match(html, /调用 ID/)
})


test('知识库正文展示实际检索方式，向量失败降级与精确查找不冒充混合检索', async () => {
  const chunk = { file_id: 'f', filename: '说明.md', chunk_id: 'part', chunk_index: 0, start_offset: 0, end_offset: 2, content: '原文', match_type: 'semantic', distance: 0.2 }
  const raw = JSON.stringify({ status: 'ok', retrieval_method: 'hybrid', chunks: [chunk] })
  const html = await renderToString(createSSRApp(ToolCallList, { output: [call('kb', 'query_knowledge_files'), result('kb', raw)], status: 'completed' }))
  assert.match(html, /混合检索/)
  assert.match(html, /向量命中/)
  assert.match(html, /0.200/)
  assert.equal(utils.getRetrievalMethod(JSON.stringify({ retrieval_method: 'keyword_fallback' })), '仅关键词 · 向量不可用')
  assert.equal(utils.getRetrievalMethod(JSON.stringify({ retrieval_method: 'exact' })), '精确查找')
  assert.equal(utils.getRetrievalMethod(JSON.stringify({ chunks: [] })), '')
})
