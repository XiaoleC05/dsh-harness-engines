import { describe, expect, it } from 'vitest'
import { CodexSubagents } from '../src/subagents.ts'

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

  it('keeps at most eight recent settled children', () => {
    const agents = new CodexSubagents(() => 0)
    for (let index = 0; index < 10; index += 1) {
      agents.item('parent', { type: 'subAgentActivity', agentThreadId: `c${index}`, kind: 'started' })
      agents.item('parent', { type: 'subAgentActivity', agentThreadId: `c${index}`, kind: 'completed' })
    }
    expect(agents.snapshot().map(agent => agent.id)).toEqual(['c2', 'c3', 'c4', 'c5', 'c6', 'c7', 'c8', 'c9'])
  })
})
