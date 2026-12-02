<script setup lang="ts">
import { computed, onUnmounted, ref, watch } from 'vue'
import type { DisplayMessage } from '../../types/chat'
import { formatDuration, messageDuration, processParts, records } from '../../utils/messageProcess'
import { getToolCalls } from '../../utils/toolOutput'
import { renderMarkdown } from '../../utils/markdown'
import ToolCallList from './ToolCallList.vue'
import AppIcon from '../AppIcon.vue'

const props = defineProps<{ message: DisplayMessage }>()
const emit = defineEmits<{ updated: [chatId: string] }>()
const parts = computed(() => processParts(props.message.output))
const copiedFromBranch = computed(() => props.message.output.some(item => item && typeof item === 'object' && 'type' in item && item.type === 'branch_snapshot'))
const calls = computed(() => getToolCalls(props.message.output))
const timingLabels: Record<string, string> = {
  history_query_ms: '读取会话历史',
  history_replay_ms: '恢复历史工具结果',
  compaction_ms: '生成历史摘要',
  context_budget_ms: '检查与裁剪上下文',
  model_queue_ms: '本地模型排队（累计）',
  first_model_output_ms: '首次模型请求发出到首个输出',
  answer_first_text_ms: '开始处理到最终正文出现',
  answer_stream_ms: '最终正文出现到模型请求结束',
}
function formatTiming(ms: number): string {
  return ms < 1000 ? `${Math.round(ms)} 毫秒` : `${(ms / 1000).toFixed(1)} 秒`
}
const diagnostics = computed(() => {
  const meta = records(props.message.output).find(item => item.type === 'turn_metadata')
  if (!meta || typeof meta.termination !== 'string') return
  const endLabels: Record<string, string> = {
    completed: '回答完成', awaiting_user: '等待用户回答', tool_limit_summary: '达到工具执行上限后汇总',
    failed: '执行失败', task_cancelled: '已取消', stream_closed: '连接已结束',
  }
  const phases: Record<string, string> = {
    prepare_context: '准备上下文', input_budget: '输入预算', model_request: '模型请求', model_response: '模型响应',
    model_output: '模型输出', tool_execution: '工具执行', final_synthesis: '最终汇总', database: '数据库', database_save: '保存回答',
  }
  const phase = meta.error_stage ?? (meta.error_info as { phase?: unknown } | undefined)?.phase
  const timings = meta.timings && typeof meta.timings === 'object' ? meta.timings as Record<string, unknown> : {}
  const timingRows = Object.entries(timingLabels).flatMap(([key, label]) => {
    const ms = timings[key]
    return typeof ms === 'number' && Number.isFinite(ms) && ms >= 0 ? [{ label, duration: formatTiming(ms) }] : []
  })
  return {
    end: endLabels[meta.termination],
    phase: typeof phase === 'string' ? phases[phase] : undefined,
    modelCalls: typeof meta.model_request_count === 'number' ? meta.model_request_count : undefined,
    toolCalls: typeof meta.tool_call_count === 'number' ? meta.tool_call_count : undefined,
    timingRows,
    modelDuration: typeof meta.model_duration_ms === 'number' ? formatDuration(meta.model_duration_ms) : undefined,
    visibleSources: typeof meta.visible_source_count === 'number' ? meta.visible_source_count : undefined,
    limitedSources: typeof meta.limited_source_count === 'number' ? meta.limited_source_count : 0,
    unavailable: Array.isArray(meta.unavailable_citations) ? meta.unavailable_citations.filter(Number.isSafeInteger).map(id => `[${id}]`).join(' ') : '',
  }
})
const hasReasoning = computed(() => parts.value.some(part => part.kind === 'reasoning'))
const now = ref(Date.now())
let timer: ReturnType<typeof setInterval> | undefined
watch(() => props.message.status, status => {
  clearInterval(timer)
  if (status === 'generating') timer = setInterval(() => { now.value = Date.now() }, 1000)
}, { immediate: true })
onUnmounted(() => clearInterval(timer))
const elapsed = computed(() => props.message.status === 'generating' ? now.value - (props.message.created_at ?? now.value / 1000) * 1000 : messageDuration(props.message))
const label = computed(() => props.message.status === 'generating' ? (hasReasoning.value && !calls.value.length ? '正在思考' : '正在处理') : props.message.status === 'cancelled' ? '已停止' : props.message.status === 'failed' ? '处理未完成' : hasReasoning.value ? '已思考' : '处理过程')
</script>

<template>
  <details v-if="parts.length || diagnostics" class="message-process" :open="message.status === 'generating'">
    <summary><AppIcon name="chevron" :size="12" /><span>{{ label }}</span><span v-if="elapsed !== undefined">· {{ formatDuration(elapsed) }}</span><span v-if="calls.length">· {{ calls.length }} 项工具</span><span v-if="calls.some(call => call.failed)" class="process-warning">有调用未成功</span></summary>
    <div class="process-body"><small v-if="copiedFromBranch">从原对话复制的历史过程；子任务详情请切回原版本查看。</small>
      <template v-for="(part, index) in parts" :key="index">
        <ToolCallList v-if="part.kind === 'tools'" :output="part.output ?? []" :status="message.status" :chat-id="copiedFromBranch ? undefined : message.chat_id" @updated="emit('updated', $event)" />
        <details v-else-if="part.kind === 'reasoning'" class="reasoning-section">
          <summary>模型思考 <small>展开查看</small></summary>
          <div class="process-text" v-html="renderMarkdown(part.text ?? '')"></div>
        </details>
        <div v-else class="process-text commentary" v-html="renderMarkdown(part.text ?? '')"></div>
      </template>
      <details v-if="diagnostics" class="reasoning-section">
        <summary>运行详情</summary>
        <div class="process-text">
          <div v-if="diagnostics.modelCalls !== undefined">模型请求 {{ diagnostics.modelCalls }} 次<span v-if="diagnostics.modelDuration"> · 请求阶段 {{ diagnostics.modelDuration }}</span></div>
          <div v-if="diagnostics.toolCalls !== undefined">工具实际调用 {{ diagnostics.toolCalls }} 次</div>
          <dl v-if="diagnostics.timingRows.length" class="run-timings">
            <template v-for="row in diagnostics.timingRows" :key="row.label">
              <dt>{{ row.label }}</dt><dd>{{ row.duration }}</dd>
            </template>
          </dl>
          <div v-if="diagnostics.visibleSources">最终请求收到 {{ diagnostics.visibleSources }} 段来源<span v-if="diagnostics.limitedSources"> · {{ diagnostics.limitedSources }} 段因预算截短</span></div>
          <div v-if="diagnostics.unavailable" class="process-warning">本次回答无法对应的引用 {{ diagnostics.unavailable }}</div>
          <div>{{ diagnostics.end }}<span v-if="diagnostics.phase"> · {{ diagnostics.phase }}</span></div>
        </div>
      </details>
    </div>
  </details>
</template>

<style scoped>
.message-process { margin: 0 0 16px; color: #92969c; font-size: 12px; white-space: normal; }
.message-process > summary { display: flex; align-items: center; flex-wrap: wrap; gap: 6px; width: fit-content; cursor: pointer; list-style: none; padding: 3px 0; }
summary::-webkit-details-marker { display: none; }
.message-process[open] > summary svg { transform: rotate(90deg); }
.process-body { margin-top: 12px; padding: 2px 0 2px 14px; border-left: 1px solid #e9eaec; max-height: 360px; overflow-y: auto; scrollbar-width: thin; }
.process-text { color: #7e848b; font-size: 13px; line-height: 1.8; overflow-wrap: anywhere; }
.process-text :deep(p) { margin: 5px 0 12px; }.process-text :deep(pre) { overflow-x: auto; padding: 9px; background: #f6f7f8; }.process-text :deep(a) { color: #668575; }
.reasoning-section { margin: 3px 0 12px; }.reasoning-section > summary { cursor: pointer; color: #8d939a; }.reasoning-section small { font-size: 10px; margin-left: 6px; color: #a5a9af; }
.process-warning { color: #ab8b69; font-size: 10px; margin-left: 4px; }
.run-timings { display: grid; grid-template-columns: minmax(0, 1fr) auto; column-gap: 12px; max-width: 380px; margin: 4px 0; }
.run-timings dd { margin: 0; font-variant-numeric: tabular-nums; }
</style>
