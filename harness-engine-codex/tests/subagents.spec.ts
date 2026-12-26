import { describe, expect, it } from 'vitest'
import type { HarnessSubagentSessionEvent } from 'dsh-harness'
import { CodexSubagents } from '../src/subagents.ts'

type ToolEvent = Extract<HarnessSubagentSessionEvent, { kind: 'tool' }>

describe('CodexSubagents', () => {
  it('records timing, role, model, tokens and activity from real metadata without private text', () => {
    let clock = 1000
    const agents = new CodexSubagents(() => clock)
    agents.thread('parent', 'thread/started', {
      thread: {
        id: 'child', parentThreadId: 'parent', agentNickname: 'Ada', agentRole: 'general-purpose', model: 'gpt-5-codex',
        preview: 'PRIVATE PROMPT', background: true, status: { type: 'active', activeFlags: [] },
      },
    })
    expect(agents.snapshot()).toEqual([{
      id: 'child', name: 'Ada', status: 'running', role: 'general-purpose', model: 'gpt-5-codex',
      parentId: 'parent', startedAt: 1000, background: true,
    }])

    clock = 1100
    agents.thread('parent', 'thread/status/changed', { threadId: 'child', status: { type: 'active', activeFlags: ['waitingOnApproval'] } })
    expect(agents.snapshot()).toEqual([{
      id: 'child', name: 'Ada', status: 'waiting', role: 'general-purpose', model: 'gpt-5-codex',
      parentId: 'parent', startedAt: 1000, lastActivity: '等待审批', background: true,
    }])

    agents.thread('parent', 'thread/tokenUsage/updated', { threadId: 'child', tokenUsage: { total: { inputTokens: 120, outputTokens: 30 } } })
    expect(agents.snapshot()[0]).toMatchObject({ status: 'waiting', tokens: 150, startedAt: 1000, lastActivity: '等待审批' })
    agents.thread('parent', 'thread/tokenUsage/updated', { threadId: 'child', tokenUsage: { total: { inputTokens: 120, outputTokens: 30, totalTokens: 160 } } })
    expect(agents.snapshot()[0]).toMatchObject({ tokens: 160 })

    clock = 1250
    agents.item('parent', {
      type: 'collabAgentToolCall', id: 'call', senderThreadId: 'parent', status: 'completed', receiverThreadIds: ['child'],
      prompt: 'PRIVATE CHILD PROMPT', agentsStates: { child: { status: 'errored', message: 'PRIVATE CHILD REPLY' } },
    })
    expect(agents.snapshot()).toEqual([{
      id: 'child', name: 'Ada', status: 'failed', role: 'general-purpose', model: 'gpt-5-codex',
      parentId: 'parent', startedAt: 1000, finishedAt: 1250, durationMs: 250, tokens: 160, background: true,
    }])

    // Settled timing is retained across repeated notifications and late token updates.
    clock = 1400
    agents.item('parent', {
      type: 'collabAgentToolCall', id: 'call-2', senderThreadId: 'parent', status: 'completed', receiverThreadIds: ['child'],
      prompt: 'PRIVATE LATER', agentsStates: { child: { status: 'errored', message: 'PRIVATE LATER' } },
    })
    agents.thread('parent', 'thread/tokenUsage/updated', { threadId: 'child', tokenUsage: { total: { inputTokens: 200, outputTokens: 50 } } })
    expect(agents.snapshot()).toEqual([{
      id: 'child', name: 'Ada', status: 'failed', role: 'general-purpose', model: 'gpt-5-codex',
      parentId: 'parent', startedAt: 1000, finishedAt: 1250, durationMs: 250, tokens: 250, background: true,
    }])
    const serialized = JSON.stringify(agents.snapshot())
    expect(serialized).not.toContain('PRIVATE')
    expect(serialized).not.toContain('PROMPT')
    expect(serialized).not.toContain('REPLY')
  })

  it('keeps active-before-recent order and recovers role, model and parent from spawn metadata', () => {
    let clock = 10
    const agents = new CodexSubagents(() => clock)
    agents.thread('parent', 'thread/started', {
      thread: {
        id: 'a',
        source: { subAgent: { thread_spawn: { parent_thread_id: 'parent', agent_path: '/root/reviewer', agent_nickname: 'R', agent_role: 'explorer', model: 'o3' } } },
      },
    })
    expect(agents.snapshot()).toEqual([{
      id: 'a', name: 'reviewer', status: 'starting', role: 'explorer', model: 'o3', parentId: 'parent', startedAt: 10,
    }])

    clock = 20
    agents.item('parent', { type: 'subAgentActivity', agentThreadId: 'b', agentPath: '/root/worker', kind: 'started' })
    expect(agents.snapshot().map(agent => agent.id)).toEqual(['a', 'b'])
    expect(agents.snapshot()[1]).toMatchObject({ id: 'b', name: 'worker', status: 'running', parentId: 'parent', startedAt: 20 })

    clock = 30
    agents.item('parent', {
      type: 'collabAgentToolCall', id: 'call', senderThreadId: 'parent', status: 'completed', receiverThreadIds: ['a'],
      prompt: 'PRIVATE', agentsStates: { a: { status: 'completed', message: 'PRIVATE' } }, model: 'gpt-5-codex',
    })
    expect(agents.snapshot().map(agent => ({ id: agent.id, status: agent.status }))).toEqual([
      { id: 'b', status: 'running' }, { id: 'a', status: 'completed' },
    ])
    expect(agents.snapshot()[1]).toMatchObject({
      id: 'a', role: 'explorer', model: 'gpt-5-codex', parentId: 'parent', startedAt: 10, finishedAt: 30, durationMs: 20,
    })

    agents.item('parent', { type: 'subAgentActivity', agentThreadId: 'b', agentPath: '/root/worker', kind: 'interrupted' })
    expect(agents.snapshot().map(agent => ({ id: agent.id, status: agent.status }))).toEqual([
      { id: 'a', status: 'completed' }, { id: 'b', status: 'stopped' },
    ])
    expect(agents.snapshot()[1]).toMatchObject({ finishedAt: 30, durationMs: 10 })
  })

  it('starts a new flight when a settled child runs again and ignores invalid token totals', () => {
    let clock = 100
    const agents = new CodexSubagents(() => clock)
    agents.item('parent', { type: 'subAgentActivity', agentThreadId: 'c', agentPath: '/root/worker', kind: 'started' })
    agents.thread('parent', 'thread/tokenUsage/updated', { threadId: 'c', tokenUsage: { total: { inputTokens: -1, outputTokens: 5 } } })
    expect(agents.snapshot()[0]).not.toHaveProperty('tokens')
    clock = 150
    agents.item('parent', { type: 'subAgentActivity', agentThreadId: 'c', agentPath: '/root/worker', kind: 'completed' })
    expect(agents.snapshot()).toEqual([{
      id: 'c', name: 'worker', status: 'completed', parentId: 'parent', startedAt: 100, finishedAt: 150, durationMs: 50,
    }])
    clock = 200
    agents.thread('parent', 'turn/started', { threadId: 'c' })
    expect(agents.snapshot()).toEqual([{
      id: 'c', name: 'worker', status: 'running', parentId: 'parent', startedAt: 200,
    }])
  })

  it('routes child item events into fixed coarse activity labels without exposing payloads or reopening settled children', () => {
    let clock = 1000
    const agents = new CodexSubagents(() => clock)
    const childTools: ToolEvent[] = []
    agents.subscribe(event => { if (event.kind === 'tool') childTools.push(event) })
    agents.thread('parent', 'thread/started', {
      thread: { id: 'a', parentThreadId: 'parent', agentNickname: 'Ada', status: { type: 'active', activeFlags: [] } },
    })
    agents.thread('parent', 'thread/started', {
      thread: { id: 'b', parentThreadId: 'parent', agentNickname: 'Bo', status: { type: 'active', activeFlags: [] } },
    })
    // Unknown children, missing thread ids and non-item payloads are ignored.
    agents.childEvent('stranger', 'item/started', { item: { type: 'commandExecution', command: 'private' } })
    agents.childEvent(undefined, 'item/agentMessage/delta', { delta: 'private' })
    agents.childEvent('a', 'item/started', {})
    expect(agents.snapshot()).toEqual([
      { id: 'a', name: 'Ada', status: 'running', parentId: 'parent', startedAt: 1000 },
      { id: 'b', name: 'Bo', status: 'running', parentId: 'parent', startedAt: 1000 },
    ])

    clock = 1100
    // Parallel children keep independent labels; the parent-visible label is only the coarse tool kind.
    agents.childEvent('a', 'item/started', { item: { type: 'commandExecution', id: 'c1', command: 'npm test -- --token PRIVATE_CMD\nle secret', cwd: '/w/PRIVATE_CWD', status: 'inProgress' } })
    agents.childEvent('b', 'item/reasoning/summaryTextDelta', { threadId: 'b', delta: 'PRIVATE THOUGHT' })
    expect(agents.snapshot().map(agent => [agent.id, agent.status, agent.lastActivity])).toEqual([
      ['a', 'running', '执行命令'], ['b', 'running', '思考中'],
    ])
    // The isolated child channel still receives the real structured tool card and its arguments.
    expect(childTools).toHaveLength(1)
    expect(childTools[0]).toMatchObject({ subagentId: 'a', callId: 'c1', title: '执行命令', detail: { name: 'commandExecution', input: { command: 'npm test -- --token PRIVATE_CMD\nle secret', cwd: '/w/PRIVATE_CWD' } } })
    agents.childEvent('a', 'item/agentMessage/delta', { threadId: 'a', delta: 'PRIVATE REPLY' })
    expect(agents.snapshot()[0]!.lastActivity).toBe('回复中')
    agents.childEvent('a', 'item/completed', { item: { type: 'mcpToolCall', id: 'm1', server: 'github', tool: 'search' } })
    agents.childEvent('b', 'item/completed', { item: { type: 'fileChange', changes: [
      { path: 'src/a.ts' }, { path: 'src/b.ts' }, { path: 'src/c.ts' }, { path: 'src/d.ts' },
    ] } })
    expect(agents.snapshot().map(agent => agent.lastActivity)).toEqual(['调用 MCP 工具', '修改文件'])
    // Every other child tool kind also shows only a fixed category: no server/tool name, query, path or argument.
    for (const [item, label] of [
      [{ type: 'webSearch', id: 'w1', query: 'PRIVATE_WEB_QUERY', action: { type: 'search', query: 'PRIVATE_WEB_QUERY' } }, '搜索网页'],
      [{ type: 'imageView', id: 'i1', path: 'C:/tmp/PRIVATE_IMAGE.png' }, '查看图片'],
      [{ type: 'dynamicToolCall', id: 'd1', tool: 'PRIVATE_TOOL_NAME', arguments: { id: 'PRIVATE_ARG' } }, '调用工具'],
      [{ type: 'mcpToolCall', id: 'm2', server: 'github', tool: 'PRIVATE_SERVER_TOOL', arguments: { query: 'PRIVATE_MCP_QUERY' } }, '调用 MCP 工具'],
    ] as const) {
      agents.childEvent('b', 'item/completed', { item })
      expect(agents.snapshot()[1]!.lastActivity).toBe(label)
    }
    const coarse = JSON.stringify(agents.snapshot())
    expect(coarse).not.toMatch(/PRIVATE|github|secret|npm|le secret|\/w\/|src\/a\.ts|C:\/tmp|PRIVATE_TOOL_NAME/u)
    // Activity never reopens or settles a child; statuses stay owned by lifecycle events.
    expect(agents.snapshot().map(agent => agent.status)).toEqual(['running', 'running'])

    clock = 1200
    agents.thread('parent', 'turn/completed', { threadId: 'a', turn: { id: 't', status: 'completed' } })
    expect(agents.snapshot().map(agent => [agent.id, agent.status, agent.lastActivity])).toEqual([
      ['b', 'running', '调用 MCP 工具'], ['a', 'completed', undefined],
    ])
    // Late child items after settling are ignored.
    agents.childEvent('a', 'item/started', { item: { type: 'commandExecution', id: 'c2', command: 'late private' } })
    expect(agents.snapshot().map(agent => agent.lastActivity)).toEqual(['调用 MCP 工具', undefined])
    const serialized = JSON.stringify(agents.snapshot())
    expect(serialized).not.toContain('PRIVATE')
    expect(serialized).not.toContain('le secret')
    expect(serialized).not.toContain('late private')
    expect(serialized).not.toContain('src/d.ts')
  })

  it('keeps at most eight recent settled children', () => {
    const agents = new CodexSubagents(() => 0)
    for (let index = 0; index < 10; index += 1) {
      agents.item('parent', { type: 'subAgentActivity', agentThreadId: `c${index}`, kind: 'started' })
      agents.item('parent', { type: 'subAgentActivity', agentThreadId: `c${index}`, kind: 'completed' })
    }
    expect(agents.snapshot().map(agent => agent.id)).toEqual(['c2', 'c3', 'c4', 'c5', 'c6', 'c7', 'c8', 'c9'])
  })
})

describe('CodexSubagents transcript events', () => {
  function watch(agents: CodexSubagents): HarnessSubagentSessionEvent[] {
    const events: HarnessSubagentSessionEvent[] = []
    agents.subscribe(event => { events.push(event) })
    return events
  }

  it('streams each child content only to observers, in its own thread, once per item and never as reasoning', () => {
    let clock = 100
    const agents = new CodexSubagents(() => clock)
    const events = watch(agents)
    agents.thread('parent', 'thread/started', { thread: {
      id: 'a', parentThreadId: 'parent', preview: 'PRIVATE PROMPT', agentNickname: 'Ada', agentRole: 'worker', model: 'gpt-5-codex',
      status: { type: 'active', activeFlags: [] },
    } })
    expect(events).toEqual([
      { kind: 'start', subagentId: 'a', name: 'Ada', role: 'worker', model: 'gpt-5-codex', startedAt: 100 },
      { kind: 'prompt', subagentId: 'a', text: 'PRIVATE PROMPT' },
    ])
    // The spawn call repeats the same prompt: it is not a second user turn.
    agents.item('parent', { type: 'collabAgentToolCall', id: 'spawn', tool: 'spawnAgent', senderThreadId: 'parent', status: 'completed', receiverThreadIds: ['a'], prompt: 'PRIVATE PROMPT', agentsStates: { a: { status: 'running' } } })
    expect(events.filter(event => event.kind === 'prompt')).toHaveLength(1)

    // Unrelated threads and grandchildren are not direct children of this conversation.
    agents.thread('parent', 'thread/started', { thread: { id: 'other', parentThreadId: 'other', preview: 'PRIVATE OTHER' } })
    agents.thread('parent', 'thread/started', { thread: { id: 'grand', parentThreadId: 'a', preview: 'PRIVATE GRAND' } })
    agents.childEvent('other', 'item/agentMessage/delta', { itemId: 'm', delta: 'PRIVATE OTHER TEXT' })
    agents.childEvent('grand', 'item/agentMessage/delta', { itemId: 'm', delta: 'PRIVATE GRAND TEXT' })
    agents.childEvent('missing', 'item/agentMessage/delta', { itemId: 'm', delta: 'PRIVATE MISSING TEXT' })
    expect(events).toHaveLength(2)

    agents.childEvent('a', 'item/started', { item: { id: 'r1', type: 'reasoning', summary: [], content: [] } })
    agents.childEvent('a', 'item/reasoning/summaryTextDelta', { itemId: 'r1', summaryIndex: 0, delta: 'PRIVATE THOUGHT' })
    // Raw reasoning deltas are not part of the public summary stream.
    agents.childEvent('a', 'item/reasoning/textDelta', { itemId: 'r1', contentIndex: 0, delta: 'PRIVATE RAW DELTA' })
    agents.childEvent('a', 'item/completed', { item: { id: 'r1', type: 'reasoning', summary: ['PRIVATE THOUGHT'], content: ['PRIVATE RAW'] } })

    agents.childEvent('a', 'item/started', { item: { id: 'c1', type: 'agentMessage', phase: 'commentary', text: '' } })
    agents.childEvent('a', 'item/agentMessage/delta', { itemId: 'c1', delta: 'PRIVATE NOTE ' })
    agents.childEvent('a', 'item/agentMessage/delta', { itemId: 'c1', delta: 'CHECKING' })
    agents.childEvent('a', 'item/completed', { item: { id: 'c1', type: 'agentMessage', phase: 'commentary', text: 'PRIVATE NOTE CHECKING' } })
    agents.childEvent('a', 'item/completed', { item: { id: 'c2', type: 'agentMessage', phase: 'commentary', text: 'PRIVATE SILENT COMMENTARY' } })
    agents.childEvent('a', 'item/completed', { item: { id: 'p1', type: 'agentMessage', phase: 'partial_answer', text: 'PRIVATE PARTIAL' } })
    agents.childEvent('a', 'item/completed', { item: { id: 'u1', type: 'agentMessage', text: 'PRIVATE UNPHASED' } })
    agents.childEvent('a', 'item/started', { item: { id: 'f1', type: 'agentMessage', phase: 'final_answer', text: '' } })
    agents.childEvent('a', 'item/agentMessage/delta', { itemId: 'f1', delta: 'PRIVATE FINAL ' })
    agents.childEvent('a', 'item/agentMessage/delta', { itemId: 'f1', delta: 'ANSWER' })
    agents.childEvent('a', 'item/completed', { item: { id: 'f1', type: 'agentMessage', phase: 'final_answer', text: 'PRIVATE FINAL ANSWER' } })

    expect(events.slice(2)).toEqual([
      { kind: 'reasoning', subagentId: 'a', text: 'PRIVATE THOUGHT' },
      { kind: 'text', subagentId: 'a', text: 'PRIVATE NOTE ', phase: 'commentary' },
      { kind: 'text', subagentId: 'a', text: 'CHECKING', phase: 'commentary' },
      { kind: 'text', subagentId: 'a', text: 'PRIVATE SILENT COMMENTARY', phase: 'commentary' },
      { kind: 'text', subagentId: 'a', text: 'PRIVATE PARTIAL' },
      { kind: 'text', subagentId: 'a', text: 'PRIVATE UNPHASED' },
      { kind: 'text', subagentId: 'a', text: 'PRIVATE FINAL ', phase: 'answer' },
      { kind: 'text', subagentId: 'a', text: 'ANSWER', phase: 'answer' },
    ])
    // No child text ever leaked into the parent log; the snapshot stays coarse.
    expect(events.every(event => event.subagentId === 'a')).toBe(true)
    expect(JSON.stringify(agents.snapshot())).not.toContain('PRIVATE')
    expect(events.some(event => event.kind === 'reasoning' && event.text.includes('NOTE'))).toBe(false)
  })

  it('keeps a completed turn resumable and ends only on a terminal outcome, then ignores late events', () => {
    let clock = 100
    const agents = new CodexSubagents(() => clock)
    const events = watch(agents)
    agents.thread('parent', 'thread/started', { thread: { id: 'a', parentThreadId: 'parent', preview: 'PRIVATE PROMPT', agentNickname: 'Ada', status: { type: 'active', activeFlags: [] } } })
    agents.thread('parent', 'thread/started', { thread: { id: 'b', parentThreadId: 'parent', preview: 'PRIVATE B PROMPT', agentNickname: 'Bo' } })
    // A child userMessage carrying the previewed prompt is the same message.
    clock = 110
    agents.childEvent('a', 'item/completed', { item: { type: 'userMessage', id: 'u1', content: [{ type: 'text', text: 'PRIVATE PROMPT', text_elements: [] }] } })
    expect(events.filter(event => event.kind === 'prompt').map(event => [event.subagentId, event.text])).toEqual([
      ['a', 'PRIVATE PROMPT'], ['b', 'PRIVATE B PROMPT'],
    ])
    // A new follow-up prompt is a genuine second user message, delivered only to its receiver.
    agents.item('parent', { type: 'collabAgentToolCall', id: 'follow', tool: 'sendInput', senderThreadId: 'parent', status: 'completed', receiverThreadIds: ['a'], prompt: 'PRIVATE FOLLOWUP', agentsStates: { a: { status: 'running' } } })
    agents.childEvent('a', 'item/completed', { item: { type: 'userMessage', id: 'u2', content: [{ type: 'text', text: 'PRIVATE FOLLOWUP' }] } })
    expect(events.filter(event => event.kind === 'prompt').map(event => [event.subagentId, event.text])).toEqual([
      ['a', 'PRIVATE PROMPT'], ['b', 'PRIVATE B PROMPT'], ['a', 'PRIVATE FOLLOWUP'],
    ])

    clock = 200
    agents.childEvent('a', 'item/agentMessage/delta', { itemId: 'm1', delta: 'PRIVATE FIRST ANSWER' })
    agents.thread('parent', 'turn/completed', { threadId: 'a', turn: { id: 't1', status: 'completed' } })
    expect(events.some(event => event.kind === 'end')).toBe(false)
    expect(agents.snapshot().find(agent => agent.id === 'a')?.status).toBe('completed')
    agents.childEvent('a', 'item/agentMessage/delta', { itemId: 'late-after-idle', delta: 'PRIVATE LATE AFTER IDLE' })

    clock = 230
    agents.thread('parent', 'turn/started', { threadId: 'a', turn: { id: 't2', status: 'inProgress' } })
    agents.childEvent('a', 'item/agentMessage/delta', { itemId: 'm2', delta: 'PRIVATE SECOND ANSWER' })
    clock = 250
    agents.thread('parent', 'thread/tokenUsage/updated', { threadId: 'a', tokenUsage: { total: { inputTokens: 30, outputTokens: 12 } } })
    clock = 300
    agents.item('parent', { type: 'subAgentActivity', agentThreadId: 'a', agentPath: '/root/Ada', kind: 'completed' })

    const aTexts = events.filter(event => event.kind === 'text' && event.subagentId === 'a').map(event => event.text)
    expect(aTexts).toEqual(['PRIVATE FIRST ANSWER', 'PRIVATE SECOND ANSWER'])
    expect(events.at(-1)).toEqual({ kind: 'end', subagentId: 'a', status: 'completed', finishedAt: 300, durationMs: 70, tokens: 42 })

    clock = 310
    agents.thread('parent', 'turn/completed', { threadId: 'b', turn: { id: 'bt', status: 'interrupted' } })
    expect(events.at(-1)).toMatchObject({ kind: 'end', subagentId: 'b', status: 'stopped', finishedAt: 310 })

    const count = events.length
    agents.childEvent('a', 'item/agentMessage/delta', { itemId: 'm2', delta: 'PRIVATE LATE A' })
    agents.childEvent('b', 'item/agentMessage/delta', { itemId: 'm', delta: 'PRIVATE LATE B' })
    agents.item('parent', { type: 'subAgentActivity', agentThreadId: 'a', kind: 'completed' })
    agents.thread('parent', 'thread/closed', { threadId: 'a' })
    expect(events).toHaveLength(count)
  })

  it('reopens a completed child after its flight ended, keeps stale turns out, and seals only on terminal closure', () => {
    let clock = 100
    const agents = new CodexSubagents(() => clock)
    const events: HarnessSubagentSessionEvent[] = []
    agents.subscribe(event => events.push(event))
    agents.thread('parent', 'thread/started', { thread: {
      id: 'a', parentThreadId: 'parent', agentNickname: 'Ada', agentRole: 'worker', model: 'gpt-5-codex',
      preview: 'PRIVATE REPEAT PROMPT', status: { type: 'active', activeFlags: [] },
    } })
    clock = 110
    agents.thread('parent', 'turn/started', { threadId: 'a', turn: { id: 't1', status: 'inProgress' } })
    agents.childEvent('a', 'item/started', { threadId: 'a', turnId: 't1', item: { id: 'm1', type: 'agentMessage', phase: 'final_answer', text: '' } })
    agents.childEvent('a', 'item/agentMessage/delta', { threadId: 'a', turnId: 't1', itemId: 'm1', delta: 'PRIVATE FIRST ANSWER' })
    agents.childEvent('a', 'item/completed', { threadId: 'a', turnId: 't1', item: { id: 'm1', type: 'agentMessage', phase: 'final_answer', text: 'PRIVATE FIRST ANSWER' } })
    clock = 120
    agents.thread('parent', 'turn/completed', { threadId: 'a', turn: { id: 't1', status: 'completed' } })
    // A completed turn alone is not an end; the parent's completed report closes this reusable flight.
    expect(events.some(event => event.kind === 'end')).toBe(false)
    clock = 130
    agents.item('parent', { type: 'subAgentActivity', agentThreadId: 'a', agentPath: '/root/Ada', kind: 'completed' })
    expect(events.at(-1)).toEqual({ kind: 'end', subagentId: 'a', status: 'completed', finishedAt: 120, durationMs: 20 })
    const firstEnd = events.length

    // A follow-up/resume wakes the same child: snapshot starts a new flight and a fresh start is published before the prompt.
    clock = 140
    agents.item('parent', { type: 'collabAgentToolCall', id: 'followup', tool: 'sendInput', senderThreadId: 'parent', status: 'completed', receiverThreadIds: ['a'], prompt: 'PRIVATE REPEAT PROMPT', agentsStates: { a: { status: 'running' } } })
    expect(agents.snapshot()).toEqual([{ id: 'a', name: 'Ada', status: 'running', role: 'worker', model: 'gpt-5-codex', parentId: 'parent', startedAt: 140 }])
    expect(events.slice(firstEnd)).toEqual([
      { kind: 'start', subagentId: 'a', name: 'Ada', role: 'worker', model: 'gpt-5-codex', startedAt: 140 },
      // Repeating the same prompt text in a later flight is a new user turn, not a duplicate.
      { kind: 'prompt', subagentId: 'a', text: 'PRIVATE REPEAT PROMPT' },
    ])

    clock = 150
    agents.thread('parent', 'turn/started', { threadId: 'a', turn: { id: 't2', status: 'inProgress' } })
    // The protocol may echo the delivered follow-up as a child userMessage; it is deduplicated only within this flight.
    agents.childEvent('a', 'item/completed', { threadId: 'a', turnId: 't2', item: { type: 'userMessage', id: 'u2', content: [{ type: 'text', text: 'PRIVATE REPEAT PROMPT' }] } })
    // Late notifications from the old turn arrive after the new flight opened: they must not mix in.
    agents.childEvent('a', 'item/agentMessage/delta', { threadId: 'a', turnId: 't1', itemId: 'old-late', delta: 'PRIVATE STALE OLD FLIGHT' })
    agents.childEvent('a', 'item/completed', { threadId: 'a', turnId: 't1', item: { id: 'old-cmd', type: 'commandExecution', command: 'echo PRIVATE_STALE_CMD', status: 'completed' } })
    expect(agents.snapshot()[0]!.status).toBe('running')
    expect(agents.snapshot()[0]!.lastActivity).toBeUndefined()
    agents.childEvent('a', 'item/started', { threadId: 'a', turnId: 't2', item: { id: 'r2', type: 'reasoning', summary: [], content: [] } })
    agents.childEvent('a', 'item/reasoning/summaryTextDelta', { threadId: 'a', turnId: 't2', itemId: 'r2', summaryIndex: 0, delta: 'PRIVATE SECOND THOUGHT' })
    agents.childEvent('a', 'item/completed', { threadId: 'a', turnId: 't2', item: { id: 'r2', type: 'reasoning', summary: ['PRIVATE SECOND THOUGHT'], content: ['PRIVATE SECOND RAW'] } })
    agents.childEvent('a', 'item/started', { threadId: 'a', turnId: 't2', item: { id: 'c2', type: 'agentMessage', phase: 'commentary', text: '' } })
    agents.childEvent('a', 'item/agentMessage/delta', { threadId: 'a', turnId: 't2', itemId: 'c2', delta: 'PRIVATE SECOND NOTE' })
    agents.childEvent('a', 'item/completed', { threadId: 'a', turnId: 't2', item: { id: 'c2', type: 'agentMessage', phase: 'commentary', text: 'PRIVATE SECOND NOTE' } })
    agents.childEvent('a', 'item/started', { threadId: 'a', turnId: 't2', item: { id: 'cmd2', type: 'commandExecution', command: 'npm test -- --token PRIVATE_SECOND_CMD', cwd: 'D:/repo', status: 'inProgress' } })
    // The resumed flight's tools reach the child channel and its snapshot label stays coarse.
    expect(agents.snapshot()[0]).toMatchObject({ status: 'running', startedAt: 140, lastActivity: '执行命令' })
    expect(JSON.stringify(agents.snapshot())).not.toMatch(/PRIVATE|npm|D:\/repo/u)
    agents.childEvent('a', 'item/completed', { threadId: 'a', turnId: 't2', item: { id: 'cmd2', type: 'commandExecution', command: 'npm test -- --token PRIVATE_SECOND_CMD', cwd: 'D:/repo', status: 'completed', aggregatedOutput: 'PRIVATE_SECOND_OUTPUT' + String.fromCharCode(10), exitCode: 0 } })
    agents.childEvent('a', 'item/started', { threadId: 'a', turnId: 't2', item: { id: 'm2', type: 'agentMessage', phase: 'final_answer', text: '' } })
    agents.childEvent('a', 'item/agentMessage/delta', { threadId: 'a', turnId: 't2', itemId: 'm2', delta: 'PRIVATE SECOND ANSWER' })
    agents.childEvent('a', 'item/completed', { threadId: 'a', turnId: 't2', item: { id: 'm2', type: 'agentMessage', phase: 'final_answer', text: 'PRIVATE SECOND ANSWER' } })
    agents.thread('parent', 'thread/tokenUsage/updated', { threadId: 'a', tokenUsage: { total: { inputTokens: 60, outputTokens: 20 } } })
    clock = 170
    agents.thread('parent', 'turn/completed', { threadId: 'a', turn: { id: 't2', status: 'completed' } })
    clock = 180
    agents.item('parent', { type: 'subAgentActivity', agentThreadId: 'a', agentPath: '/root/Ada', kind: 'completed' })
    expect(events.at(-1)).toEqual({ kind: 'end', subagentId: 'a', status: 'completed', finishedAt: 170, durationMs: 30, tokens: 80 })

    const reopened = events.slice(firstEnd)
    expect(reopened.filter(event => event.kind === 'start')).toEqual([{ kind: 'start', subagentId: 'a', name: 'Ada', role: 'worker', model: 'gpt-5-codex', startedAt: 140 }])
    expect(reopened.filter(event => event.kind === 'prompt')).toEqual([{ kind: 'prompt', subagentId: 'a', text: 'PRIVATE REPEAT PROMPT' }])
    expect(reopened.filter(event => event.kind === 'reasoning')).toEqual([{ kind: 'reasoning', subagentId: 'a', text: 'PRIVATE SECOND THOUGHT' }])
    expect(reopened.filter(event => event.kind === 'text')).toEqual([
      { kind: 'text', subagentId: 'a', text: 'PRIVATE SECOND NOTE', phase: 'commentary' },
      { kind: 'text', subagentId: 'a', text: 'PRIVATE SECOND ANSWER', phase: 'answer' },
    ])
    expect(reopened.filter(event => event.kind === 'tool')).toMatchObject([
      { subagentId: 'a', callId: 'cmd2', title: '执行命令', status: 'in_progress', detail: { name: 'commandExecution', input: { command: 'npm test -- --token PRIVATE_SECOND_CMD', cwd: 'D:/repo' } } },
      { subagentId: 'a', callId: 'cmd2', title: '执行命令', status: 'completed', detail: { name: 'commandExecution', output: 'PRIVATE_SECOND_OUTPUT' + String.fromCharCode(10), exitCode: 0 } },
    ])
    expect(JSON.stringify(reopened.filter(event => event.kind === 'text' || event.kind === 'reasoning' || event.kind === 'start' || event.kind === 'end'))).not.toMatch(/STALE|PRIVATE SECOND RAW|PRIVATE_SECOND_OUTPUT|PRIVATE_ALPHA/u)
    expect(events.filter(event => event.kind === 'end')).toHaveLength(2)

    // True terminal closure seals the transcript silently after its last flight already ended.
    const count = events.length
    clock = 190
    agents.thread('parent', 'thread/closed', { threadId: 'a' })
    expect(events).toHaveLength(count)
    // Late events, a new turn/status report, or a resume after closure never reopen this subagent id.
    agents.childEvent('a', 'item/agentMessage/delta', { threadId: 'a', turnId: 't2', itemId: 'm2', delta: 'PRIVATE LATE AFTER CLOSE' })
    agents.thread('parent', 'turn/started', { threadId: 'a', turn: { id: 't3', status: 'inProgress' } })
    agents.childEvent('a', 'item/agentMessage/delta', { threadId: 'a', turnId: 't3', itemId: 'm3', delta: 'PRIVATE THIRD FLIGHT' })
    agents.item('parent', { type: 'collabAgentToolCall', id: 'again', tool: 'resumeAgent', senderThreadId: 'parent', status: 'completed', receiverThreadIds: ['a'], prompt: 'PRIVATE AFTER CLOSE', agentsStates: { a: { status: 'running' } } })
    agents.item('parent', { type: 'subAgentActivity', agentThreadId: 'a', kind: 'started' })
    agents.thread('parent', 'thread/status/changed', { threadId: 'a', status: { type: 'active', activeFlags: [] } })
    agents.thread('parent', 'turn/completed', { threadId: 'a', turn: { id: 't2', status: 'completed' } })
    expect(events).toHaveLength(count)
    expect(agents.snapshot()).toMatchObject([{ id: 'a', status: 'completed', startedAt: 140, finishedAt: 170, durationMs: 30, tokens: 80 }])
  })
  it('maps every visible child tool kind with isolated pending state and redacted structured details', () => {
    let clock = 10
    const agents = new CodexSubagents(() => clock)
    const events = watch(agents)
    agents.item('parent', { type: 'collabAgentToolCall', id: 'spawn', tool: 'spawnAgent', senderThreadId: 'parent', model: 'gpt-5-codex', status: 'completed', receiverThreadIds: ['b', 'c'], prompt: 'PRIVATE TOOL PROMPT', agentsStates: { b: { status: 'running' }, c: { status: 'running' } } })
    expect(events.slice(0, 2)).toMatchObject([
      { kind: 'start', subagentId: 'b', startedAt: 10, model: 'gpt-5-codex' },
      { kind: 'prompt', subagentId: 'b', text: 'PRIVATE TOOL PROMPT' },
    ])
    const started = (id: string, item: Record<string, unknown>) => agents.childEvent(id, 'item/started', { item })
    const completed = (id: string, item: Record<string, unknown>) => agents.childEvent(id, 'item/completed', { item })

    started('b', { type: 'commandExecution', id: 'shared', command: 'echo PRIVATE_B_CMD', cwd: 'D:/b', status: 'inProgress' })
    started('c', { type: 'commandExecution', id: 'shared', command: 'exit 3', cwd: 'D:/c', status: 'inProgress' })
    completed('b', { type: 'commandExecution', id: 'shared', status: 'completed', aggregatedOutput: 'PRIVATE_B_OUT\n', exitCode: 0 })
    completed('c', { type: 'commandExecution', id: 'shared', status: 'failed', aggregatedOutput: 'PRIVATE_C_ERR\n', exitCode: 3 })

    started('b', { type: 'fileChange', id: 'b-file', status: 'inProgress', changes: [] })
    completed('b', { type: 'fileChange', id: 'b-file', status: 'completed', changes: [{ path: 'src/child.ts', kind: { type: 'update' }, diff: '@@ -1 +1 @@\n-PRIVATE_OLD\n+PRIVATE_CHILD_DIFF' }] })
    started('b', { type: 'mcpToolCall', id: 'b-mcp', server: 'github', tool: 'search', arguments: { query: 'PRIVATE_QUERY' }, status: 'inProgress' })
    completed('b', { type: 'mcpToolCall', id: 'b-mcp', server: 'github', tool: 'search', arguments: { query: 'PRIVATE_QUERY' }, status: 'completed', result: { content: [{ type: 'text', text: 'PRIVATE_MCP_OUT' }] }, durationMs: 12 })
    started('b', { type: 'dynamicToolCall', id: 'b-dyn', tool: 'lookup', arguments: { id: 1 }, status: 'inProgress' })
    completed('b', { type: 'dynamicToolCall', id: 'b-dyn', tool: 'lookup', arguments: { id: 1 }, status: 'completed', success: true, contentItems: [{ type: 'inputText', text: 'PRIVATE_DYN_OUT' }, { type: 'inputText', text: 'data:image/png;base64,UFJJVkFURQ==' }], durationMs: 4 })
    started('b', { type: 'webSearch', id: 'b-web', query: 'PRIVATE_QUERY', action: { type: 'search', query: 'PRIVATE_QUERY' } })
    completed('b', { type: 'webSearch', id: 'b-web', query: 'PRIVATE_QUERY', action: { type: 'search', query: 'PRIVATE_QUERY' } })
    started('b', { type: 'imageView', id: 'b-img', path: 'C:/tmp/PRIVATE_IMAGE.png' })
    completed('b', { type: 'imageView', id: 'b-img', path: 'C:/tmp/PRIVATE_IMAGE.png' })
    // Non-tool items never become tool events.
    completed('b', { type: 'plan', id: 'plan-1', text: 'PRIVATE PLAN' })

    const tools = events.filter((event): event is ToolEvent => event.kind === 'tool')
    expect(tools.map(event => [event.subagentId, event.callId, event.status, event.toolKind])).toEqual([
      ['b', 'shared', 'in_progress', 'execute'],
      ['c', 'shared', 'in_progress', 'execute'],
      ['b', 'shared', 'completed', 'execute'],
      ['c', 'shared', 'failed', 'execute'],
      ['b', 'b-file', 'in_progress', 'edit'],
      ['b', 'b-file', 'completed', 'edit'],
      ['b', 'b-mcp', 'in_progress', 'mcp'],
      ['b', 'b-mcp', 'completed', 'mcp'],
      ['b', 'b-dyn', 'in_progress', 'tool'],
      ['b', 'b-dyn', 'completed', 'tool'],
      ['b', 'b-web', 'in_progress', 'search'],
      ['b', 'b-web', 'completed', 'search'],
      ['b', 'b-img', 'in_progress', 'read'],
      ['b', 'b-img', 'completed', 'read'],
    ])
    const byKey = (callId: string, id: string, status: string) => tools.find(event => event.callId === callId && event.subagentId === id && event.status === status)!
    expect(byKey('shared', 'b', 'in_progress')).toMatchObject({ title: '执行命令', detail: { name: 'commandExecution', input: { command: 'echo PRIVATE_B_CMD', cwd: 'D:/b' } } })
    expect(byKey('shared', 'c', 'in_progress')).toMatchObject({ title: '执行命令', detail: { name: 'commandExecution', input: { command: 'exit 3', cwd: 'D:/c' } } })
    expect(byKey('shared', 'b', 'completed')).toMatchObject({ detail: { name: 'commandExecution', input: { command: 'echo PRIVATE_B_CMD', cwd: 'D:/b' }, output: 'PRIVATE_B_OUT\n', exitCode: 0 } })
    expect(byKey('shared', 'c', 'failed')).toMatchObject({ detail: { name: 'commandExecution', input: { command: 'exit 3', cwd: 'D:/c' }, output: 'PRIVATE_C_ERR\n', exitCode: 3, error: expect.any(String) } })
    expect(byKey('b-file', 'b', 'completed')).toMatchObject({
      title: '修改文件', detail: { name: 'fileChange', rawOutput: { changes: [{ path: 'src/child.ts', kind: 'update' }] }, diffs: [{ path: 'src/child.ts', oldText: 'PRIVATE_OLD', newText: 'PRIVATE_CHILD_DIFF' }] },
    })
    expect(byKey('b-file', 'b', 'in_progress')).toMatchObject({ detail: { name: 'fileChange' } })
    expect(byKey('b-mcp', 'b', 'in_progress')).toMatchObject({ title: 'github.search', detail: { name: 'github.search', input: { server: 'github', tool: 'search', arguments: { query: 'PRIVATE_QUERY' } } } })
    const mcpDone = byKey('b-mcp', 'b', 'completed')
    expect(mcpDone).toMatchObject({ title: 'github.search', detail: { name: 'github.search' } })
    expect(mcpDone.detail?.output).toContain('PRIVATE_MCP_OUT')
    const dynamicDone = byKey('b-dyn', 'b', 'completed')
    expect(dynamicDone).toMatchObject({ title: 'lookup', detail: { name: 'lookup', input: { tool: 'lookup', arguments: { id: 1 } } } })
    expect(dynamicDone.detail?.output).toContain('PRIVATE_DYN_OUT')
    expect(dynamicDone.detail?.output).not.toContain('UFJJVkFURQ')
    expect(JSON.stringify(dynamicDone)).not.toContain('data:image/png;base64')
    expect(byKey('b-web', 'b', 'completed')).toMatchObject({ title: '搜索网页', detail: { name: 'webSearch', input: { query: 'PRIVATE_QUERY' }, description: 'PRIVATE_QUERY' } })
    expect(byKey('b-img', 'b', 'completed')).toMatchObject({ title: '查看图片', detail: { name: 'imageView', input: { path: 'C:/tmp/PRIVATE_IMAGE.png' }, locations: [{ path: 'C:/tmp/PRIVATE_IMAGE.png' }] } })
    expect(events.filter(event => event.kind === 'tool')).toHaveLength(14)
  })

  it('maps parent-reported outcomes to end statuses and settles open children when the process exits', () => {
    let clock = 10
    const agents = new CodexSubagents(() => clock)
    const events = watch(agents)
    for (const id of ['c', 'd', 'e', 'f', 'g']) {
      agents.thread('parent', 'thread/started', { thread: { id, parentThreadId: 'parent', preview: `PRIVATE ${id} PROMPT`, agentNickname: id.toUpperCase() } })
    }
    clock = 20
    agents.item('parent', { type: 'collabAgentToolCall', id: 'wait', tool: 'wait', senderThreadId: 'parent', status: 'completed', receiverThreadIds: ['c'], agentsStates: { c: { status: 'errored', message: 'PRIVATE FAILURE' } } })
    expect(events.at(-1)).toMatchObject({ kind: 'end', subagentId: 'c', status: 'failed', finishedAt: 20 })
    clock = 25
    agents.item('parent', { type: 'collabAgentToolCall', id: 'close', tool: 'closeAgent', senderThreadId: 'parent', status: 'completed', receiverThreadIds: ['d'], agentsStates: {} })
    expect(events.at(-1)).toMatchObject({ kind: 'end', subagentId: 'd', status: 'stopped', finishedAt: 25 })
    clock = 30
    agents.thread('parent', 'thread/status/changed', { threadId: 'e', status: { type: 'systemError' } })
    expect(events.at(-1)).toMatchObject({ kind: 'end', subagentId: 'e', status: 'failed', finishedAt: 30 })
    clock = 40
    agents.thread('parent', 'turn/completed', { threadId: 'f', turn: { id: 'f1', status: 'completed' } })
    expect(events.filter(event => event.kind === 'end' && event.subagentId === 'f')).toEqual([])
    clock = 60
    agents.settle()
    // A child whose last turn completed keeps that outcome; a still-running flight stops at exit.
    expect(events.find(event => event.kind === 'end' && event.subagentId === 'f')).toMatchObject({ status: 'completed', finishedAt: 40, durationMs: 30 })
    expect(events.find(event => event.kind === 'end' && event.subagentId === 'g')).toMatchObject({ status: 'stopped', finishedAt: 60, durationMs: 50 })
    expect(agents.snapshot().find(agent => agent.id === 'g')).toMatchObject({ status: 'stopped', finishedAt: 60 })
    const count = events.length
    agents.settle()
    agents.childEvent('f', 'item/agentMessage/delta', { itemId: 'late', delta: 'PRIVATE LATE' })
    agents.childEvent('g', 'item/agentMessage/delta', { itemId: 'late', delta: 'PRIVATE LATE' })
    expect(events).toHaveLength(count)
    // Ended transcripts never receive content; starts carry only coarse metadata.
    expect(JSON.stringify(agents.snapshot())).not.toContain('PRIVATE')
    expect(events.filter(event => event.kind === 'start').every(event => Object.keys(event).every(key => key !== 'text' && key !== 'preview'))).toBe(true)
  })

  it('contains observer failures and stops delivering after unsubscribe', () => {
    let errors = 0
    const agents = new CodexSubagents(() => 1, () => { errors += 1 })
    const received: HarnessSubagentSessionEvent[] = []
    agents.subscribe(() => { throw new Error('broken observer') })
    const off = agents.subscribe(event => { received.push(event) })
    agents.item('parent', { type: 'subAgentActivity', agentThreadId: 'x', agentPath: '/root/X', kind: 'started' })
    expect(errors).toBe(1)
    expect(received.map(event => event.kind)).toEqual(['start'])
    off()
    agents.item('parent', { type: 'subAgentActivity', agentThreadId: 'x', kind: 'completed' })
    expect(errors).toBe(2)
    expect(received.map(event => event.kind)).toEqual(['start'])
  })
})
