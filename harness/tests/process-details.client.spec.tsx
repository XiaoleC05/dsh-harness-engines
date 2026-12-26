// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, within } from '@testing-library/react'
import { afterEach, expect, it, vi } from 'vitest'
import { brandString } from '@deepseek-ai/dsh-brand'
import { createSnapshotStore } from '@deepseek-ai/dsh-client-store'
import type { SessionId } from '@deepseek-ai/dsh-session/types'
import type { EngineProcessStatus, EngineTool } from '../src/preferences.ts'
import type { ProcessSnapshot, ProcessSource } from '../src/client/processes.ts'
import { translateProcess, type ProcessTranslate } from '../src/client/process-locales.ts'
import {
  ProcessDetailsPanel, ProcessHoverDetails, SubagentDetailsPanel, SubagentHoverDetails,
} from '../src/client/process-details.tsx'

const t: ProcessTranslate = (key, params) => translateProcess('zh', key, params)
const sessionId = brandString<SessionId>('panel')
const idleSnapshot: ProcessSnapshot = { engine: null, status: 'idle', error: null, updatedAt: null, retrying: false }

afterEach(() => {
  cleanup()
  vi.useRealTimers()
  vi.restoreAllMocks()
})

function snapshotOf(engine: EngineProcessStatus | null): ProcessSnapshot {
  return engine === null ? idleSnapshot : { engine, status: 'ready', error: null, updatedAt: 1, retrying: false }
}

function observeFor(engine: EngineProcessStatus | null) {
  const store = createSnapshotStore<ProcessSnapshot>(snapshotOf(engine))
  const source: ProcessSource = {
    getSnapshot: () => store.getSnapshot(),
    subscribe: listener => store.subscribe(listener),
    refresh: () => {},
  }
  const observe = vi.fn((_sessionId: SessionId) => source)
  return { store, source, observe }
}

type HoverProps = Parameters<typeof ProcessHoverDetails>[0]
type PanelProps = Parameters<typeof ProcessDetailsPanel>[0]

function hoverProps(itemId: string, observe: (sessionId: SessionId) => ProcessSource): HoverProps {
  return { sessionId, itemId, observe, t } as unknown as HoverProps
}

function panelProps(itemId: string, observe: (sessionId: SessionId) => ProcessSource | undefined): PanelProps {
  return { sessionId, itemId, observe, t } as unknown as PanelProps
}

const richTools: EngineTool[] = [
  { id: 'run', title: '执行测试', kind: 'execute', name: 'bash', summary: 'npm test', status: 'in_progress', startedAt: 98_500 },
  { id: 'edit', title: '修改文件', kind: 'edit', summary: 'src/app.ts', status: 'completed', startedAt: 96_000, finishedAt: 98_000, exitCode: 0 },
  { id: 'fail', title: '搜索失败', kind: 'search', summary: 'pattern foo', status: 'failed', startedAt: 92_000, finishedAt: 93_000, exitCode: 2, error: 'bad pattern' },
  { id: 'read', title: '读取配置', kind: 'read', summary: 'package.json', status: 'completed', startedAt: 94_000, finishedAt: 95_000, outputPreview: '{"name":"demo"}' },
  { id: 'old', title: '很旧的工具', kind: 'read', summary: 'old.txt', status: 'completed', startedAt: 10_000, finishedAt: 11_000, outputPreview: 'old' },
]

it('renders process hover details with current/recent tools, plan, context and mode, and hides empty blocks', () => {
  vi.useFakeTimers()
  vi.setSystemTime(100_000)
  const engine: EngineProcessStatus = {
    engine: 'codex', engineName: 'Codex', provider: 'openai', model: 'gpt-5', busy: true, children: 1, mode: 'work',
    contextUsed: 32_000, contextWindow: 200_000, plan: ['检查代码', '运行测试'], tools: richTools,
  }
  const { observe } = observeFor(engine)
  const { container } = render(<ProcessHoverDetails {...hoverProps('process', observe)} />)
  expect(observe).toHaveBeenCalledWith(sessionId)
  const root = container.querySelector('[data-process-hover="process"]')!
  expect(root).not.toBeNull()
  expect(root.textContent).toContain('模式 · work')
  expect(root.textContent).toContain('上下文 · 32K / 200K')
  expect(root.querySelector('[data-process-hover-plan]')?.textContent).toContain('计划')
  expect(root.querySelector('[data-process-hover-plan]')?.textContent).toContain('检查代码')
  expect(root.querySelector('[data-process-hover-plan]')?.textContent).toContain('运行测试')
  const current = root.querySelector('[data-process-hover-group="current"]')!
  expect(current.textContent).toContain('当前工具')
  const run = current.querySelector('[data-process-hover-tool="run"]')!
  expect(run.getAttribute('data-tool-status')).toBe('in_progress')
  expect(run.getAttribute('data-tool-kind')).toBe('execute')
  expect(run.querySelector('[data-state="ongoing"]')).not.toBeNull()
  expect(run.textContent).toContain('执行测试')
  expect(run.textContent).toContain('npm test')
  expect(run.textContent).toContain('耗时 1.5s')
  const recent = root.querySelector('[data-process-hover-group="recent"]')!
  expect(recent.textContent).toContain('最近工具')
  const ids = Array.from(recent.querySelectorAll('[data-process-hover-tool]')).map(element => element.getAttribute('data-process-hover-tool'))
  expect(ids).toEqual(['edit', 'read', 'fail'])
  expect(root.querySelectorAll('[data-process-hover-tool]')).toHaveLength(4)
  const edit = recent.querySelector('[data-process-hover-tool="edit"]')!
  expect(edit.textContent).toContain('修改文件')
  expect(edit.textContent).toContain('src/app.ts')
  expect(edit.textContent).toContain('耗时 2s')
  expect(edit.textContent).toContain('退出码 0')
  expect(edit.querySelector('[data-state="done"]')).not.toBeNull()
  const fail = recent.querySelector('[data-process-hover-tool="fail"]')!
  expect(fail.getAttribute('data-tool-status')).toBe('failed')
  expect(fail.querySelector('[data-state="error"]')).not.toBeNull()
  expect(fail.textContent).toContain('退出码 2')
  expect(fail.textContent).toContain('bad pattern')
  expect(fail.textContent).toContain('耗时 1s')
  cleanup()
  const empty = observeFor({ engine: 'Pi', busy: false, children: 0 })
  expect(render(<ProcessHoverDetails {...hoverProps('process', empty.observe)} />).container.innerHTML).toBe('')
  cleanup()
  const missingEngine = observeFor(null)
  expect(render(<ProcessHoverDetails {...hoverProps('process', missingEngine.observe)} />).container.innerHTML).toBe('')
  cleanup()
  expect(render(<ProcessHoverDetails {...hoverProps('other', observe)} />).container.innerHTML).toBe('')
})

it('renders subagent hover metadata, state and usage only when reported', () => {
  const engine: EngineProcessStatus = {
    engine: 'codex', busy: true, children: 3, subagents: [
      {
        id: 'review', name: '审阅', role: 'reviewer', model: 'gpt-5', status: 'completed', startedAt: 1000, finishedAt: 4500,
        tokens: 800, background: true, parentId: 'root-agent', lastActivity: '检查 diff',
      },
      { id: 'bare', name: '裸代理', status: 'running' },
      { id: 'wait', role: 'explorer', status: 'waiting', startedAt: 1000 },
    ],
  }
  const { observe } = observeFor(engine)
  const view = render(<SubagentHoverDetails {...hoverProps('review', observe)} />)
  const root = view.container.querySelector('[data-process-hover="agents"]')!
  expect(root).not.toBeNull()
  expect(root.getAttribute('data-agent-id')).toBe('review')
  expect(root.textContent).toContain('已完成 · reviewer · 后台')
  expect(root.textContent).toContain('角色 · reviewer')
  expect(root.textContent).toContain('模型 · gpt-5')
  expect(root.textContent).toContain('耗时 3.5s')
  expect(root.textContent).toContain('800 tok')
  expect(root.textContent).toContain('最近活动 · 检查 diff')
  expect(root.textContent).toContain('来源 · root-agent')
  expect(root.querySelector('[data-agent-hover-status] [data-state="done"]')).not.toBeNull()
  view.unmount()
  const bare = render(<SubagentHoverDetails {...hoverProps('bare', observe)} />)
  expect(bare.container.innerHTML).toBe('')
  bare.unmount()
  const wait = render(<SubagentHoverDetails {...hoverProps('wait', observe)} />)
  const waiting = wait.container.querySelector('[data-process-hover="agents"]')!
  expect(waiting.textContent).toContain('等待中 · explorer')
  expect(waiting.querySelector('[data-state="warning"]')).not.toBeNull()
  expect(waiting.textContent).not.toContain('耗时')
  expect(waiting.textContent).not.toContain(' tok')
  wait.unmount()
  expect(render(<SubagentHoverDetails {...hoverProps('missing', observe)} />).container.innerHTML).toBe('')
  cleanup()
  const unbound = observeFor(null)
  expect(render(<SubagentHoverDetails {...hoverProps('review', unbound.observe)} />).container.innerHTML).toBe('')
})

it('renders the expanded process drawer with header facts, context, plan and native tool details', () => {
  vi.useFakeTimers()
  vi.setSystemTime(200_000)
  const tools = [
    { id: 'run', title: '跑测试', kind: 'execute', name: 'bash', summary: 'npm test -- --run', status: 'in_progress', startedAt: 198_500, outputPreview: 'running 12 tests...' },
    { id: 'exec-done', title: '列目录', kind: 'execute', summary: 'ls -la', status: 'completed', startedAt: 194_000, finishedAt: 195_000, exitCode: 0, outputPreview: 'README.md\nsrc' },
    { id: 'exec-fail', title: '构建', kind: 'execute', summary: 'npm run build', status: 'failed', startedAt: 191_000, finishedAt: 193_000, exitCode: 1, outputPreview: 'build failed', error: 'exit 1' },
    { id: 'edit-diff', title: '修改入口', kind: 'edit', summary: 'src/main.ts', status: 'completed', startedAt: 189_000, finishedAt: 190_000, exitCode: 0, diffs: [{ path: 'src/main.ts', oldText: 'const a = 1', newText: 'const a = 2' }] },
    { id: 'edit-input', title: '修改配置', kind: 'edit', summary: 'config.json', status: 'completed', startedAt: 188_000, finishedAt: 188_500, input: { path: 'config.json', old_string: 'a=1', new_string: 'a=2' } },
    { id: 'edit-plain', title: '写入文件', kind: 'edit', summary: 'notes.txt', status: 'completed', startedAt: 187_000, finishedAt: 187_500, outputPreview: 'wrote notes.txt' },
    { id: 'read', title: '读取配置', kind: 'read', summary: 'package.json', status: 'completed', startedAt: 186_000, finishedAt: 186_500, outputPreview: '{"name":"demo"}' },
    { id: 'search', title: '搜索引用', kind: 'search', summary: 'grep foo src', status: 'completed', startedAt: 185_000, finishedAt: 185_200, outputPreview: 'src/a.ts:1: foo' },
  ] as unknown as EngineTool[]
  const engine: EngineProcessStatus = {
    engine: 'codex', engineName: 'Codex', provider: 'openai', model: 'gpt-5', busy: false, children: 2, mode: 'work',
    plan: ['检查代码', '运行测试'], contextUsed: 32_000, contextWindow: 200_000, turnTokens: 12_000, turnDurationMs: 6500,
    tools,
  }
  const { observe } = observeFor(engine)
  const { container } = render(<ProcessDetailsPanel {...panelProps('process', observe)} />)
  const root = container.querySelector('[data-process-details="process"]')!
  expect(root).not.toBeNull()
  expect(root.querySelector('[data-process-engine]')?.textContent).toBe('Codex')
  expect(root.querySelector('[data-process-status="running"]')?.textContent).toBe('子进程运行中')
  expect(root.textContent).toContain('模型 · openai/gpt-5')
  expect(root.textContent).toContain('模式 · work')
  expect(root.textContent).toContain('子进程 · 2')
  expect(root.querySelector('[data-process-duration]')?.textContent).toBe('耗时 6.5s')
  expect(root.querySelector('[data-process-tokens]')?.textContent).toBe('12K tok')
  expect(root.querySelector('[data-process-context-value]')?.textContent).toBe('32K / 200K')
  const progress = root.querySelector('[data-process-context-bar]')!
  expect(progress.getAttribute('role')).toBe('progressbar')
  expect(progress.getAttribute('aria-valuenow')).toBe('32000')
  expect(progress.getAttribute('aria-valuemax')).toBe('200000')
  expect((progress.firstElementChild as HTMLElement).style.width).toBe('16%')
  expect(root.querySelector('[data-process-plan-section]')?.textContent).toContain('检查代码')
  expect(root.querySelector('[data-process-plan-section]')?.textContent).toContain('运行测试')
  const currentGroup = root.querySelector('[data-process-tool-group="current"]')!
  expect(Array.from(currentGroup.querySelectorAll('[data-process-tool]')).map(element => element.getAttribute('data-process-tool'))).toEqual(['run'])
  const recentGroup = root.querySelector('[data-process-tool-group="recent"]')!
  expect(Array.from(recentGroup.querySelectorAll('[data-process-tool]')).map(element => element.getAttribute('data-process-tool'))).toEqual([
    'exec-done', 'exec-fail', 'edit-diff', 'edit-input', 'edit-plain', 'read', 'search',
  ])
  const row = (id: string) => root.querySelector(`[data-process-tool="${id}"]`) as HTMLElement
  // In-progress execute calls start expanded and stream output through the native TerminalBlock.
  const running = row('run')
  expect(running.getAttribute('data-tool-kind')).toBe('execute')
  expect(running.querySelector('[data-terminal]')).not.toBeNull()
  expect(running.querySelector('[data-terminal][data-running]')).not.toBeNull()
  expect(running.textContent).toContain('npm test -- --run')
  expect(running.textContent).toContain('running 12 tests...')
  expect(within(running).getByRole('button', { name: '收起' }).getAttribute('aria-expanded')).toBe('true')
  // Settled execute calls reveal command/output/exit code through TerminalBlock after expanding.
  const done = row('exec-done')
  expect(done.textContent).toContain('已完成')
  expect(done.textContent).toContain('耗时 1s')
  expect(done.textContent).toContain('退出码 0')
  expect(done.querySelector('[data-terminal]')).toBeNull()
  fireEvent.click(within(done).getByRole('button', { name: '查看' }))
  expect(done.querySelector('[data-terminal]')).not.toBeNull()
  expect(done.querySelector('[data-terminal]')?.textContent).toContain('ls -la')
  expect(done.querySelector('[data-terminal-output]')?.textContent).toContain('README.md')
  expect(within(done).getByRole('button', { name: '收起' })).toBeTruthy()
  fireEvent.click(within(done).getByRole('button', { name: '收起' }))
  expect(done.querySelector('[data-terminal]')).toBeNull()
  const failed = row('exec-fail')
  expect(failed.textContent).toContain('失败')
  expect(failed.textContent).toContain('耗时 2s')
  expect(failed.textContent).toContain('退出码 1')
  expect(within(failed).getByRole('alert').textContent).toContain('错误')
  expect(within(failed).getByRole('alert').textContent).toContain('exit 1')
  fireEvent.click(within(failed).getByRole('button', { name: '查看' }))
  expect(failed.querySelector('[data-terminal]')?.textContent).toContain('build failed')
  expect(failed.querySelector('[data-terminal]')?.textContent).toContain('退出码 1')
  // Edit calls prefer DiffBlock when real diffs (or old/new input) are available.
  const diff = row('edit-diff')
  expect(diff.getAttribute('data-tool-kind')).toBe('edit')
  fireEvent.click(within(diff).getByRole('button', { name: '查看' }))
  expect(diff.querySelector('[data-diff]')).not.toBeNull()
  expect(diff.querySelector('[data-diff]')?.textContent).toContain('src/main.ts')
  expect(diff.querySelector('[data-diff]')?.textContent).toContain('const a = 2')
  expect(diff.querySelector('[data-terminal]')).toBeNull()
  const inputDiff = row('edit-input')
  fireEvent.click(within(inputDiff).getByRole('button', { name: '查看' }))
  expect(inputDiff.querySelector('[data-diff]')?.textContent).toContain('config.json')
  expect(inputDiff.querySelector('[data-diff]')?.textContent).toContain('a=2')
  // Edit calls without diffs, and read/search calls, fall back to the bounded output preview.
  const plain = row('edit-plain')
  fireEvent.click(within(plain).getByRole('button', { name: '查看' }))
  expect(plain.querySelector('[data-diff]')).toBeNull()
  expect(plain.querySelector('[data-process-raw-output]')?.textContent).toBe('wrote notes.txt')
  expect(plain.textContent).toContain('原始输出')
  const read = row('read')
  fireEvent.click(within(read).getByRole('button', { name: '查看' }))
  expect(read.textContent).toContain('package.json')
  expect(read.querySelector('[data-process-raw-output]')?.textContent).toContain('"name":"demo"')
  const search = row('search')
  fireEvent.click(within(search).getByRole('button', { name: '查看' }))
  expect(search.textContent).toContain('grep foo src')
  expect(search.querySelector('[data-process-raw-output]')?.textContent).toBe('src/a.ts:1: foo')
})

it('renders web/generic/read previews honestly and caps the expanded tool list at eight', () => {
  const engine: EngineProcessStatus = {
    engine: 'Pi', busy: true, children: 0,
    tools: [
      { id: 'web', title: '查询文档', kind: 'web', summary: 'https://example.com/docs', status: 'completed', startedAt: 100, finishedAt: 200, outputPreview: 'docs content' },
      { id: 'generic', title: '自定义工具', kind: 'generic', summary: 'custom summary', status: 'completed', startedAt: 50, finishedAt: 60 },
      { id: 'pending', title: '排队工具', kind: 'read', summary: 'queued.txt', status: 'pending', startedAt: 70 },
    ],
  }
  const { observe } = observeFor(engine)
  const view = render(<ProcessDetailsPanel {...panelProps('process', observe)} />)
  const root = view.container.querySelector('[data-process-details="process"]')!
  const web = root.querySelector('[data-process-tool="web"]') as HTMLElement
  expect(web.getAttribute('data-tool-kind')).toBe('web')
  expect(web.textContent).toContain('https://example.com/docs')
  fireEvent.click(within(web).getByRole('button', { name: '查看' }))
  expect(web.querySelector('[data-process-raw-output]')?.textContent).toBe('docs content')
  const generic = root.querySelector('[data-process-tool="generic"]') as HTMLElement
  expect(generic.getAttribute('data-tool-kind')).toBe('generic')
  expect(generic.textContent).toContain('自定义工具')
  expect(within(generic).queryByRole('button')).toBeNull()
  expect(generic.querySelector('[data-process-raw-output]')).toBeNull()
  const pending = root.querySelector('[data-process-tool="pending"]') as HTMLElement
  expect(pending.closest('[data-process-tool-group="current"]')).not.toBeNull()
  expect(pending.getAttribute('data-tool-kind')).toBe('read')
  expect(within(pending).queryByRole('button')).toBeNull()
  expect(root.querySelector('[data-process-status="running"]')?.textContent).toBe('运行中 · 排队工具')
  expect(root.querySelector('[data-process-duration]')).toBeNull()
  view.unmount()
  const many: EngineTool[] = Array.from({ length: 10 }, (_, index) => ({
    id: 't' + index, title: '工具' + index, kind: 'read', summary: 'file' + index + '.txt', status: 'completed',
    startedAt: 1000 + index * 100, finishedAt: 1050 + index * 100, outputPreview: 'out' + index,
  }))
  const capped = observeFor({ engine: 'Pi', busy: false, children: 0, tools: many })
  const cappedView = render(<ProcessDetailsPanel {...panelProps('process', capped.observe)} />)
  const ids = Array.from(cappedView.container.querySelectorAll('[data-process-tool]')).map(element => element.getAttribute('data-process-tool'))
  expect(ids).toEqual(['t9', 't8', 't7', 't6', 't5', 't4', 't3', 't2'])
  cappedView.unmount()
  const bare = observeFor({ engine: 'Pi', busy: false, children: 0 })
  const bareView = render(<ProcessDetailsPanel {...panelProps('process', bare.observe)} />)
  expect(bareView.container.textContent).toContain('已就绪')
  expect(bareView.container.textContent).toContain('暂无工具调用')
  expect(bareView.container.querySelector('[data-process-context-section]')).toBeNull()
  expect(bareView.container.querySelector('[data-process-plan-section]')).toBeNull()
  expect(bareView.container.querySelectorAll('[data-process-tool]')).toHaveLength(0)
})

it('renders the expanded subagent meta card, settled duration/tokens and safe empty states', () => {
  const engine: EngineProcessStatus = {
    engine: 'codex', engineName: 'Codex', busy: true, children: 3, subagents: [
      {
        id: 'review', name: '审阅', role: 'reviewer', model: 'gpt-5', status: 'completed', startedAt: 1000, finishedAt: 4500,
        tokens: 800, background: true, parentId: 'root-agent', lastActivity: '检查 diff',
      },
      { id: 'run', name: '探索', role: 'explorer', status: 'running', startedAt: 20_000, tokens: 1200 },
      { id: 'fail', status: 'failed', startedAt: 5000, finishedAt: 8000, durationMs: 4000, tokens: 0 },
    ],
  }
  const { observe } = observeFor(engine)
  const view = render(<SubagentDetailsPanel {...panelProps('review', observe)} />)
  const root = view.container.querySelector('[data-process-details="agent"]')!
  expect(root).not.toBeNull()
  expect(root.getAttribute('data-agent-id')).toBe('review')
  expect(root.textContent).toContain('审阅')
  expect(root.textContent).toContain('已完成 · reviewer · 后台')
  expect(root.querySelector('[data-agent-status="completed"]')).not.toBeNull()
  expect(root.querySelector('[data-state="done"]')).not.toBeNull()
  expect(root.querySelector('[data-agent-duration]')?.textContent).toBe('耗时 3.5s')
  expect(root.querySelector('[data-agent-tokens]')?.textContent).toBe('800 tok')
  const meta = root.querySelector('[data-agent-meta]')!
  expect(meta.textContent).toContain('角色 · reviewer')
  expect(meta.textContent).toContain('模型 · gpt-5')
  expect(meta.textContent).toContain('最近活动 · 检查 diff')
  expect(meta.textContent).toContain('来源 · root-agent')
  expect(meta.textContent).toContain('后台')
  view.unmount()
  const running = render(<SubagentDetailsPanel {...panelProps('run', observe)} />)
  const runningRoot = running.container.querySelector('[data-process-details="agent"]')!
  expect(runningRoot.textContent).toContain('运行中 · explorer')
  expect(runningRoot.querySelector('[data-state="ongoing"]')).not.toBeNull()
  expect(runningRoot.querySelector('[data-agent-duration]')).toBeNull()
  expect(runningRoot.querySelector('[data-agent-tokens]')?.textContent).toBe('1.2K tok')
  expect(runningRoot.querySelector('[data-agent-meta]')?.textContent).toContain('角色 · explorer')
  expect(runningRoot.textContent).not.toContain('模型 ·')
  expect(runningRoot.textContent).not.toContain('来源 ·')
  running.unmount()
  const failed = render(<SubagentDetailsPanel {...panelProps('fail', observe)} />)
  const failedRoot = failed.container.querySelector('[data-process-details="agent"]')!
  expect(failedRoot.textContent).toContain('失败')
  expect(failedRoot.querySelector('[data-agent-duration]')?.textContent).toBe('耗时 4s')
  expect(failedRoot.querySelector('[data-agent-tokens]')?.textContent).toBe('0 tok')
  expect(failedRoot.querySelector('[data-agent-meta]')).toBeNull()
  failed.unmount()
  const missing = render(<SubagentDetailsPanel {...panelProps('missing', observe)} />)
  expect(missing.container.querySelector('[data-process-empty]')?.textContent).toBe('没有可显示的详情。')
  missing.unmount()
  const wrongItem = render(<SubagentDetailsPanel {...panelProps('process', observe)} />)
  expect(wrongItem.container.querySelector('[data-process-empty]')).not.toBeNull()
  wrongItem.unmount()
  const unbound = observeFor(null)
  const unboundView = render(<ProcessDetailsPanel {...panelProps('process', unbound.observe)} />)
  expect(unboundView.container.querySelector('[data-process-empty]')?.textContent).toBe('没有可显示的详情。')
  unboundView.unmount()
  const wrongProcess = render(<ProcessDetailsPanel {...panelProps('other', observe)} />)
  expect(wrongProcess.container.querySelector('[data-process-empty]')).not.toBeNull()
})

it('subscribes through the injected observer, renders live updates and unsubscribes on unmount', () => {
  const store = createSnapshotStore<ProcessSnapshot>(snapshotOf({ engine: 'Pi', busy: false, children: 0 }))
  const listeners = new Set<() => void>()
  const unsubscribe = vi.fn()
  const subscribe = vi.fn((listener: () => void) => {
    listeners.add(listener)
    return () => {
      listeners.delete(listener)
      unsubscribe()
    }
  })
  const source: ProcessSource = { getSnapshot: () => store.getSnapshot(), subscribe, refresh: () => {} }
  const observe = vi.fn((_sessionId: SessionId) => source)
  const view = render(<ProcessDetailsPanel {...panelProps('process', observe)} />)
  expect(observe).toHaveBeenCalledWith(sessionId)
  expect(subscribe).toHaveBeenCalledOnce()
  expect(view.container.textContent).toContain('已就绪')
  act(() => {
    store.set(snapshotOf({ engine: 'Pi', busy: true, children: 0 }))
    for (const listener of listeners) listener()
  })
  expect(view.container.textContent).toContain('模型处理中')
  view.unmount()
  expect(unsubscribe).toHaveBeenCalledOnce()
  expect(listeners.size).toBe(0)
})

it('renders safely when the observer is missing or not bound', () => {
  const panel = render(<ProcessDetailsPanel {...panelProps('process', undefined as never)} />)
  expect(panel.container.querySelector('[data-process-empty]')?.textContent).toBe('没有可显示的详情。')
  panel.unmount()
  const hover = render(<ProcessHoverDetails {...hoverProps('process', undefined as never)} />)
  expect(hover.container.innerHTML).toBe('')
  hover.unmount()
  const agentPanel = render(<SubagentDetailsPanel {...panelProps('review', () => undefined as never)} />)
  expect(agentPanel.container.querySelector('[data-process-empty]')).not.toBeNull()
})

it('classifies named Claude tools by real name even when the engine kind falls back to execute', () => {
  const engine: EngineProcessStatus = {
    engine: 'claude-code', engineName: 'Claude Code', busy: false, children: 0,
    tools: [
      { id: 'grep', title: 'Grep', name: 'Grep', kind: 'execute', summary: 'needle', status: 'completed', startedAt: 100, finishedAt: 200, outputPreview: 'src/a.ts:1: needle' },
      { id: 'fetch', title: 'WebFetch', name: 'WebFetch', kind: 'execute', summary: 'https://example.com', status: 'completed', startedAt: 80, finishedAt: 90, outputPreview: 'page' },
      { id: 'agent', title: 'Agent', name: 'Agent', kind: 'tool', summary: 'review', status: 'completed', startedAt: 60, finishedAt: 70, outputPreview: 'done' },
      { id: 'shell', title: 'Bash', name: 'Bash', kind: 'execute', summary: 'ls -la', status: 'completed', startedAt: 40, finishedAt: 50, outputPreview: 'src' },
    ],
  }
  const { observe } = observeFor(engine)
  const view = render(<ProcessDetailsPanel {...panelProps('process', observe)} />)
  const root = view.container.querySelector('[data-process-details="process"]')!
  const grep = root.querySelector('[data-process-tool="grep"]') as HTMLElement
  expect(grep.getAttribute('data-tool-kind')).toBe('search')
  fireEvent.click(within(grep).getByRole('button', { name: '查看' }))
  expect(grep.querySelector('[data-terminal]')).toBeNull()
  expect(grep.querySelector('[data-process-raw-output]')?.textContent).toBe('src/a.ts:1: needle')
  const fetch = root.querySelector('[data-process-tool="fetch"]') as HTMLElement
  expect(fetch.getAttribute('data-tool-kind')).toBe('web')
  fireEvent.click(within(fetch).getByRole('button', { name: '查看' }))
  expect(fetch.querySelector('[data-terminal]')).toBeNull()
  const agent = root.querySelector('[data-process-tool="agent"]') as HTMLElement
  expect(agent.getAttribute('data-tool-kind')).toBe('generic')
  const shell = root.querySelector('[data-process-tool="shell"]') as HTMLElement
  expect(shell.getAttribute('data-tool-kind')).toBe('execute')
  fireEvent.click(within(shell).getByRole('button', { name: '查看' }))
  expect(shell.querySelector('[data-terminal]')).not.toBeNull()
})
