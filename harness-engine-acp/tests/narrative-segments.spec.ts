/** Unit coverage for ACP narrative segmentation (thoughts, progress narration, trailing answer); rig and subprocess coverage live in harness-engine-acp.spec.ts. */
import { describe, expect, it } from 'vitest'
import type { SessionUpdate } from '@agentclientprotocol/sdk'
import type { HarnessEngineEvent, HarnessEngineTurnRequest } from '../../harness/src/types.ts'
import { clearNarrativeState, forwardUpdate } from '../src/conversation.ts'
import { AcpTurnNarrative } from '../src/narrative.ts'

function recorder(): { request: HarnessEngineTurnRequest; events: HarnessEngineEvent[] } {
  const events: HarnessEngineEvent[] = []
  const request = {
    emit: (event: HarnessEngineEvent) => { events.push(event) },
  } as unknown as HarnessEngineTurnRequest
  return { request, events }
}

describe('AcpTurnNarrative', () => {
  it('buffers streamed message chunks and settles the open run as the trailing answer', () => {
    const narrative = new AcpTurnNarrative()
    expect(narrative.thought('先想想')).toEqual([{ channel: 'reasoning', text: '先想想' }])
    expect(narrative.message('答案')).toEqual([])
    expect(narrative.message('')).toEqual([])
    expect(narrative.message('第一段。')).toEqual([])
    expect(narrative.message('第二段。')).toEqual([])
    expect(narrative.settle()).toEqual([{ channel: 'answer', text: '答案第一段。第二段。' }])
    // Settling twice keeps the answer single: content is neither lost nor duplicated.
    expect(narrative.settle()).toEqual([])
  })

  it('closes narration at a tool interrupt and keeps the prose after it for the answer', () => {
    const narrative = new AcpTurnNarrative()
    narrative.message('正在读取目录…')
    expect(narrative.toolInterrupt()).toEqual([{ channel: 'commentary', text: '正在读取目录…' }])
    expect(narrative.toolInterrupt()).toEqual([])
    expect(narrative.message('读取失败，总结如下。')).toEqual([])
    expect(narrative.settle()).toEqual([{ channel: 'answer', text: '读取失败，总结如下。' }])
  })

  it('a different explicit messageId closes the interrupted run without a tool call between', () => {
    const narrative = new AcpTurnNarrative()
    expect(narrative.message('旁白开始', 'm1')).toEqual([])
    expect(narrative.message('旁白继续', 'm1')).toEqual([])
    expect(narrative.message('最终回答', 'm2')).toEqual([{ channel: 'commentary', text: '旁白开始旁白继续' }])
    expect(narrative.settle()).toEqual([{ channel: 'answer', text: '最终回答' }])

    // Absent ids carry no boundary: chunks without one join the run they arrive in.
    const plain = new AcpTurnNarrative()
    plain.message('a', 'm1')
    plain.message('b')
    plain.message('c', 'm1')
    expect(plain.settle()).toEqual([{ channel: 'answer', text: 'abc' }])

    // A run opened without an id adopts the first explicit id; a later different id closes it.
    const adopt = new AcpTurnNarrative()
    adopt.message('一')
    adopt.message('二', 'm2')
    expect(adopt.message('三', 'm3')).toEqual([{ channel: 'commentary', text: '一二' }])
    expect(adopt.settle()).toEqual([{ channel: 'answer', text: '三' }])
  })

  it('thoughts stream immediately and never split the open message run', () => {
    const narrative = new AcpTurnNarrative()
    expect(narrative.message('答案开头')).toEqual([])
    expect(narrative.thought('补充思考')).toEqual([{ channel: 'reasoning', text: '补充思考' }])
    expect(narrative.message('答案结尾')).toEqual([])
    expect(narrative.settle()).toEqual([{ channel: 'answer', text: '答案开头答案结尾' }])
  })
})

describe('forwardUpdate narrative projection', () => {
  it('flushes narration ahead of each tool event and settles the trailing answer as text', () => {
    const { request, events } = recorder()
    forwardUpdate({ sessionUpdate: 'agent_thought_chunk', content: { type: 'text', text: '思考' } }, request)
    forwardUpdate({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: '旁白' } }, request)
    forwardUpdate({ sessionUpdate: 'tool_call', toolCallId: 't1', title: 'Run', kind: 'execute', status: 'in_progress' }, request)
    forwardUpdate({ sessionUpdate: 'tool_call_update', toolCallId: 't1', status: 'completed' }, request)
    forwardUpdate({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: '完成总结' } }, request)
    // The answer is still buffered while the turn runs; nothing classified it yet.
    expect(events.map(event => event.kind)).toEqual(['reasoning', 'reasoning', 'tool', 'tool'])
    expect(events[0]).toEqual({ kind: 'reasoning', text: '思考' })
    // Narration collapses into the reasoning stream (user decision 1A): thinking-like message-channel
    // working notes must not render as answer body text. The host's RoundWriter merges adjacent reasoning.
    expect(events[1]).toEqual({ kind: 'reasoning', text: '旁白' })
    // A settled turn flushes the open run as the trailing answer.
    clearNarrativeState(request)
    expect(events.map(event => event.kind)).toEqual(['reasoning', 'reasoning', 'tool', 'tool', 'text'])
    expect(events[4]).toEqual({ kind: 'text', text: '完成总结', phase: 'answer' })
  })

  it('a messageId boundary flushes narration without any tool event around it', () => {
    const { request, events } = recorder()
    forwardUpdate({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: '进度：' }, messageId: 'm1' }, request)
    forwardUpdate({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: '结论。' }, messageId: 'm2' }, request)
    // The interrupted run is classified at the boundary; the new message stays buffered for settle.
    expect(events).toEqual([{ kind: 'reasoning', text: '进度：' }])
    clearNarrativeState(request)
    expect(events).toEqual([
      { kind: 'reasoning', text: '进度：' },
      { kind: 'text', text: '结论。', phase: 'answer' },
    ])
  })

  it('interleaved thoughts and narration emit only reasoning; only the settle run is answer text', () => {
    const { request, events } = recorder()
    forwardUpdate({ sessionUpdate: 'agent_thought_chunk', content: { type: 'text', text: '思考一' } }, request)
    forwardUpdate({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: '旁白一' } }, request)
    forwardUpdate({ sessionUpdate: 'tool_call', toolCallId: 't1', title: 'Run', kind: 'execute', status: 'in_progress' }, request)
    forwardUpdate({ sessionUpdate: 'agent_thought_chunk', content: { type: 'text', text: '思考二' } }, request)
    forwardUpdate({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: '旁白二' } }, request)
    forwardUpdate({ sessionUpdate: 'tool_call', toolCallId: 't2', title: 'Run again', kind: 'execute', status: 'in_progress' }, request)
    forwardUpdate({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: '最终总结。' } }, request)
    // Every prose segment before the trailing answer emits as reasoning: real thoughts and collapsed
    // commentary alike. The host's RoundWriter continues same-type blocks, so each thought+commentary
    // pair merges into one coherent reasoning block instead of fragmenting per segment. The final run
    // stays buffered until the turn settles.
    expect(events.map(event => event.kind)).toEqual(['reasoning', 'reasoning', 'tool', 'reasoning', 'reasoning', 'tool'])
    expect(events.filter(event => event.kind === 'reasoning').map(event => event.text)).toEqual(['思考一', '旁白一', '思考二', '旁白二'])
    clearNarrativeState(request)
    expect(events.at(-1)).toEqual({ kind: 'text', text: '最终总结。', phase: 'answer' })
  })

  it('late updates for a closed call never reclassify the post-tool answer', () => {
    const { request, events } = recorder()
    forwardUpdate({ sessionUpdate: 'tool_call', toolCallId: 't1', title: 'Build', kind: 'execute', status: 'in_progress' }, request)
    forwardUpdate({ sessionUpdate: 'tool_call_update', toolCallId: 't1', status: 'failed', rawOutput: { exitCode: 2 } }, request)
    forwardUpdate({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: '构建失败，原因是缺少模块。' } }, request)
    // Late repeated and downgrading updates for the closed call are ignored and keep the answer open.
    forwardUpdate({ sessionUpdate: 'tool_call_update', toolCallId: 't1', status: 'in_progress', rawOutput: { exitCode: 0 } }, request)
    forwardUpdate({ sessionUpdate: 'tool_call', toolCallId: 't1', title: 'Build again', kind: 'execute', status: 'pending' }, request)
    expect(events.map(event => event.kind)).toEqual(['tool', 'tool'])
    clearNarrativeState(request)
    expect(events.at(-1)).toEqual({ kind: 'text', text: '构建失败，原因是缺少模块。', phase: 'answer' })
  })

  it('ignores non-text content and empty prose, and a straggling chunk is flushed, never dropped', () => {
    const { request, events } = recorder()
    forwardUpdate({ sessionUpdate: 'agent_message_chunk', content: { type: 'image', data: 'AA==', mimeType: 'image/png' } } as unknown as SessionUpdate, request)
    forwardUpdate({ sessionUpdate: 'agent_thought_chunk', content: { type: 'image', data: 'AA==', mimeType: 'image/png' } } as unknown as SessionUpdate, request)
    forwardUpdate({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: '' } }, request)
    expect(events).toEqual([])
    // Prose that straggles in after the settled flush is still flushed as answer prose by the turn cleanup.
    forwardUpdate({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: '尾随的一句。' } }, request)
    clearNarrativeState(request)
    expect(events).toEqual([{ kind: 'text', text: '尾随的一句。', phase: 'answer' }])
    // The tracker is dropped with the turn: the next turn starts empty.
    forwardUpdate({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: '新回合' } }, request)
    expect(events).toHaveLength(1)
    clearNarrativeState(request)
    expect(events.at(-1)).toEqual({ kind: 'text', text: '新回合', phase: 'answer' })
  })
})
