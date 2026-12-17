// @vitest-environment jsdom
import { afterEach, expect, it, vi } from 'vitest'
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { makeTranslate } from '@deepseek-ai/dsh-client-test-runtime'
import { EnginePanelBody, EnginePanelFrame, type EnginePanelBodyProps, type EnginePanelFrameProps } from '../src/client/EnginePanel.tsx'
import type {
  CheckRow, EngineDocument, EnginePreferences, ModelRow, NewSessionDefaults, RunSnapshot, TurnMetrics,
} from '../src/preferences.ts'
import { zh } from '../src/client/locales.ts'
import { makeOperationsRequest } from '../src/client/operation-request.ts'
import type { ModelCatalogSnapshot } from '../src/client/route.ts'

afterEach(cleanup)

const claudeModel: ModelRow = {
  provider: 'claude-code', id: 'MiniMax-M4[1m]', name: 'MiniMax-M4', contextWindow: 1_000_000,
  defaultEffort: 'high', efforts: ['low', 'high'], inputModalities: ['text', 'image'],
}

const catalog: ModelCatalogSnapshot = {
  groups: [
    { id: 'deepseek-account', models: [{ id: 'deepseek-chat', name: 'DeepSeek Chat' }] },
    {
      id: 'claude-code',
      models: [{ id: 'MiniMax-M4[1m]', name: 'MiniMax-M4', reasoning: { efforts: [{ id: 'high', name: 'High' }] } }],
    },
  ],
}

const baseDoc: EngineDocument = {
  engines: [
    {
      id: 'deepseek-harness', name: 'DeepSeek Harness', provider: 'deepseek-official', model: 'deepseek-chat',
      providers: ['deepseek-account'], preferences: { id: 'deepseek-harness', models: [] }, models: [],
    },
    {
      id: 'claude-code', name: 'Claude Code', provider: 'claude-code', model: 'MiniMax-M4[1m]', reasoningEffort: 'high',
      providers: ['claude-code'], preferences: { id: 'claude-code', models: [] }, models: [claudeModel],
    },
  ],
  revision: 4, canOpenSwitch: true,
  providers: [{ id: 'claude-local', appType: 'claude', engine: 'claude-code', name: 'Local vendor', current: true }],
}

const emptySnapshot: RunSnapshot = { tasks: [], metrics: [], current: null, isCustom: false, selected: 'deepseek-harness' }

type RequestMock = ReturnType<typeof vi.fn>

function makeProps(options: { doc?: EngineDocument; snapshot?: RunSnapshot; request?: RequestMock } = {}) {
  let doc = options.doc ?? baseDoc
  const request = options.request ?? vi.fn(async (method: string, _data?: unknown, _signal?: AbortSignal) => {
    if (method === 'overview') return options.snapshot ?? emptySnapshot
    if (method === 'check') return []
    return null
  })
  const actions = {
    request,
    load: vi.fn(async () => doc),
    openSwitch: vi.fn(async () => {}),
    save: vi.fn(async (preferences: EnginePreferences) => {
      doc = {
        ...doc, revision: (doc.revision ?? 0) + 1,
        engines: doc.engines.map(engine => engine.id === preferences.id ? { ...engine, preferences } : engine),
      }
      return doc
    }),
    saveSessionDefaults: vi.fn(async (sessionDefaults: NewSessionDefaults) => {
      doc = { ...doc, revision: (doc.revision ?? 0) + 1, sessionDefaults }
      return doc
    }),
  }
  const props = {
    actions,
    useCatalog: (select: (value: ModelCatalogSnapshot | null) => unknown) => select(catalog),
    t: makeTranslate(zh),
  } as unknown as EnginePanelBodyProps
  return { props, actions, request }
}

async function openEngines() {
  fireEvent.click(screen.getByRole('button', { name: zh['console.tab.engines'] }))
  await screen.findByRole('button', { name: /Claude Code/u })
}

it('renders the console body inside the main column', () => {
  const props = { renderSlot: () => <p>body</p> } as unknown as EnginePanelFrameProps
  render(<EnginePanelFrame {...props} />)
  expect(screen.getByText('body')).toBeTruthy()
})

it('loads aggregate tasks and calls without injecting or requesting a session', async () => {
  const tasks: RunSnapshot['tasks'] = [
    { sessionId: 'idle-session-one', model: 'idle-model-one', engine: 'pi', busy: false },
    { sessionId: 'busy-session', model: 'busy-model', engine: 'claude-code', busy: true },
    { sessionId: 'idle-session-two', model: 'idle-model-two', engine: 'codex', busy: false },
  ]
  const metrics: TurnMetrics[] = [
    { engine: 'deepseek-harness', provider: 'deepseek', model: 'completed-model', sessionId: 'busy-session', started: 10, durationMs: 900, status: 'completed', costUsd: 0.001 },
    { engine: 'deepseek-harness', provider: 'deepseek', model: 'failed-model', sessionId: 'idle-session-one', started: 20, durationMs: 300, status: 'failed' },
  ]
  const { props, request } = makeProps({ snapshot: { ...emptySnapshot, tasks, metrics } })
  expect('sessionId' in props).toBe(false)
  expect('selectModel' in props).toBe(false)
  render(<EnginePanelBody {...props} />)
  const tasksHeading = await screen.findByRole('heading', { name: zh['console.tasks.title'] })
  const tasksCard = tasksHeading.closest('section')!
  await within(tasksCard).findByText('busy-model')
  const rows = within(tasksCard).getAllByRole('listitem')
  expect(rows).toHaveLength(3)
  expect(rows[0]!.textContent).toContain('Claude Code')
  expect(rows[0]!.textContent).toContain('busy-model')
  expect(rows[0]!.textContent).toContain(zh['console.tasks.running'])
  expect(rows[1]!.textContent).toContain('codex')
  await waitFor(() => {
    const calls = request.mock.calls.filter(([method]) => method === 'overview')
    expect(calls.length).toBeGreaterThan(0)
    for (const [, payload] of calls) expect(payload).not.toHaveProperty('sessionId')
  })
  expect(screen.queryByText('用于当前会话')).toBeNull()
  expect(screen.queryByText('当前会话已锁定，仍可编辑新会话的默认设置。')).toBeNull()
  expect(screen.getByRole('article', { name: zh['console.stat.tasks'] }).textContent).toContain('/ 3 个任务')
  expect(screen.getByRole('article', { name: zh['console.stat.tasks'] }).textContent).toContain(zh['console.stat.tasksBusyHint'])
  expect(screen.getByRole('article', { name: zh['console.stat.health'] }).textContent).toContain(zh['console.stat.healthPending'])
  await waitFor(() => {
    const engines = screen.getByRole('article', { name: zh['console.stat.engines'] }).textContent ?? ''
    expect(engines).toContain('2')
    expect(engines).toContain('可用 2 个模型')
  })
  const callsStat = screen.getByRole('article', { name: zh['console.stat.calls'] }).textContent ?? ''
  expect(callsStat).toContain('50')
  expect(callsStat).toContain('最近 2 次调用 · 1 次完成')
})

it('requires inline confirmation before stopping a running task and releases idle tasks directly', async () => {
  const tasks: RunSnapshot['tasks'] = [
    { sessionId: 'busy-id', model: 'busy-model', engine: 'claude-code', busy: true },
    { sessionId: 'idle-id', model: 'idle-model', engine: 'codex', busy: false },
  ]
  const { props, request } = makeProps({ snapshot: { ...emptySnapshot, tasks } })
  render(<EnginePanelBody {...props} />)
  const tasksCard = (await screen.findByRole('heading', { name: zh['console.tasks.title'] })).closest('section')!
  await within(tasksCard).findByText('busy-model')
  const idleRow = within(tasksCard).getByText('idle-model').closest('li')!
  fireEvent.click(within(idleRow).getByRole('button', { name: zh['console.tasks.open'] }))
  await waitFor(() => expect(request).toHaveBeenCalledWith('open', expect.objectContaining({ sessionId: 'idle-id' })))

  const busyRow = within(tasksCard).getByText('busy-model').closest('li')!
  fireEvent.click(within(busyRow).getByRole('button', { name: zh['console.tasks.stop'] }))
  expect(request).not.toHaveBeenCalledWith('stop', 'busy-id')
  let confirm = within(busyRow).getByRole('group', { name: zh['console.tasks.confirmTitle'] })
  expect(within(confirm).getByText(zh['console.tasks.confirmBody'])).toBeTruthy()
  fireEvent.click(within(confirm).getByRole('button', { name: zh['console.tasks.cancel'] }))
  expect(within(busyRow).queryByText(zh['console.tasks.confirmBody'])).toBeNull()
  expect(request).not.toHaveBeenCalledWith('stop', 'busy-id')

  fireEvent.click(within(busyRow).getByRole('button', { name: zh['console.tasks.stop'] }))
  confirm = within(busyRow).getByRole('group', { name: zh['console.tasks.confirmTitle'] })
  fireEvent.click(within(confirm).getByRole('button', { name: zh['console.tasks.confirm'] }))
  await waitFor(() => expect(request).toHaveBeenCalledWith('stop', 'busy-id'))
  await screen.findByText(zh['console.tasks.stopped'])

  const release = within(tasksCard).getByRole('button', { name: zh['console.tasks.release'] })
  fireEvent.click(release)
  await waitFor(() => expect(request).toHaveBeenCalledWith('stop', 'idle-id'))
  await screen.findByText(zh['console.tasks.released'])
})

it('filters call history and shows dashes for missing latency, usage or cost', async () => {
  const metrics: TurnMetrics[] = [
    {
      engine: 'deepseek-harness', provider: 'deepseek', model: 'completed-model', sessionId: 'one', started: 1000,
      durationMs: 2300, firstMs: 450, input: 1200, status: 'completed',
    },
    { engine: 'deepseek-harness', provider: 'deepseek', model: 'failed-model', sessionId: 'two', started: 2000, durationMs: 120, status: 'failed' },
    { engine: 'pi', provider: 'pi', model: 'limit-model', sessionId: 'three', started: 3000, durationMs: 1000, output: 80, status: 'max-tokens' },
    { engine: 'pi', provider: 'pi', model: 'cancelled-model', sessionId: 'four', started: 4000, durationMs: 10, status: 'cancelled' },
  ]
  const { props } = makeProps({ snapshot: { ...emptySnapshot, metrics } })
  render(<EnginePanelBody {...props} />)
  const callsCard = (await screen.findByRole('heading', { name: zh['console.calls.title'] })).closest('section')!
  await within(callsCard).findByText(/completed-model/u)
  const [completedRow, failedRow] = within(callsCard).getAllByRole('listitem')
  expect(within(completedRow!).getByText('耗时 2.30 s')).toBeTruthy()
  expect(within(completedRow!).getByText('首字 450 ms')).toBeTruthy()
  expect(within(completedRow!).getByText('输入 1,200 · 输出 — tokens')).toBeTruthy()
  expect(within(completedRow!).getByText('费用 —')).toBeTruthy()
  expect(within(failedRow!).getByText('首字 —')).toBeTruthy()
  expect(within(failedRow!).getByText('输入 — · 输出 — tokens')).toBeTruthy()
  const callsStat = screen.getByRole('article', { name: zh['console.stat.calls'] }).textContent ?? ''
  expect(callsStat).toContain('25')
  expect(callsStat).toContain('最近 4 次调用 · 1 次完成')

  fireEvent.click(within(callsCard).getByRole('button', { name: zh['console.calls.filterIssues'] }))
  expect(within(callsCard).getByText(/failed-model/u)).toBeTruthy()
  expect(within(callsCard).getByText(/limit-model/u)).toBeTruthy()
  expect(within(callsCard).queryByText(/completed-model/u)).toBeNull()
  expect(within(callsCard).queryByText(/cancelled-model/u)).toBeNull()

  fireEvent.click(within(callsCard).getByRole('button', { name: zh['console.calls.filterCompleted'] }))
  expect(within(callsCard).getByText(/completed-model/u)).toBeTruthy()
  expect(within(callsCard).queryByText(/failed-model/u)).toBeNull()
  fireEvent.click(within(callsCard).getByRole('button', { name: zh['console.calls.filterAll'] }))
  expect(within(callsCard).getByText(/cancelled-model/u)).toBeTruthy()
})

it('auto-runs diagnostics, keeps the summary compact and expands all engines on request', async () => {
  const rows: CheckRow[] = [
    { name: 'Pi', installed: '已安装', auth: '已登录', network: '地址可达（HTTP 200）', models: '已配置 3 个模型' },
    { name: 'Claude Code', installed: '已安装', auth: '已配置凭据，未验证密钥', network: '地址可达', models: '已配置 2 个模型' },
  ]
  const request = vi.fn(async (method: string) => {
    if (method === 'overview') return emptySnapshot
    if (method === 'check') return rows
    return null
  })
  const { props } = makeProps({ request })
  render(<EnginePanelBody {...props} />)
  const healthCard = screen.getByRole('heading', { name: zh['console.health.title'] }).closest('section')!
  await within(healthCard).findByText('已配置凭据，未验证密钥')
  expect(request.mock.calls.filter(([method]) => method === 'check')).toHaveLength(1)
  expect(within(healthCard).queryByText('地址可达（HTTP 200）')).toBeNull()
  expect(within(healthCard).getAllByText(zh['console.health.warn'])).toHaveLength(1)
  expect(within(healthCard).getByText(zh['console.health.summary'].replace('{healthy}', '1').replace('{warning}', '1').replace('{unknown}', '0').replace('{critical}', '0'))).toBeTruthy()
  expect(within(healthCard).getByRole('button', { name: zh['console.health.recheck'] })).toBeTruthy()
  fireEvent.click(within(healthCard).getByRole('button', { name: '查看全部 2 个引擎' }))
  expect(within(healthCard).getByText('地址可达（HTTP 200）')).toBeTruthy()
  expect(within(healthCard).getByText(zh['console.health.ok'])).toBeTruthy()
  const kpi = screen.getByRole('article', { name: zh['console.stat.health'] }).textContent ?? ''
  expect(kpi).toContain('1 个需留意')
  expect(kpi).toContain('1 个通过 · 1 个留意 · 0 个未验证 · 0 个异常')
})

it('aborts an in-flight health check and reports cancellation', async () => {
  let aborted = false
  const request = vi.fn((method: string, _data?: unknown, signal?: AbortSignal) => {
    if (method === 'overview') return Promise.resolve(emptySnapshot)
    if (method === 'check') {
      return new Promise((_resolve, reject) => signal!.addEventListener('abort', () => {
        aborted = true
        reject(signal!.reason)
      }, { once: true }))
    }
    return Promise.resolve(null)
  })
  const { props } = makeProps({ request })
  render(<EnginePanelBody {...props} />)
  const cancel = await screen.findByRole('button', { name: zh['console.health.cancel'] })
  expect(aborted).toBe(false)
  fireEvent.click(cancel)
  await screen.findByText(zh['console.health.cancelled'])
  expect(aborted).toBe(true)
})

it('edits global defaults and opens CC Switch without a session-bound selection action', async () => {
  const { props } = makeProps()
  render(<EnginePanelBody {...props} />)
  await openEngines()
  fireEvent.click(screen.getByRole('button', { name: /Claude Code/u }))
  const select = await screen.findByLabelText(zh['settings.default']) as HTMLSelectElement
  expect(screen.getByText('1M')).toBeTruthy()
  expect(screen.getByText('Local vendor')).toBeTruthy()
  fireEvent.click(screen.getByRole('button', { name: zh['settings.open'] }))
  await waitFor(() => expect(props.actions.openSwitch).toHaveBeenCalledOnce())
  expect(screen.queryByText('用于当前会话')).toBeNull()
  expect(props.actions.save).not.toHaveBeenCalled()

  fireEvent.change(select, { target: { value: select.options[1]!.value } })
  fireEvent.change(screen.getByLabelText(zh['settings.idle']), { target: { value: '5' } })
  fireEvent.click(screen.getByRole('button', { name: zh['settings.save'] }))
  await screen.findByText(zh['settings.saved'])
  expect(props.actions.save).toHaveBeenCalledWith({
    id: 'claude-code', models: [], idleTimeoutMs: 300000, preferred: { provider: 'claude-code', model: 'MiniMax-M4[1m]' },
  }, 4)
  expect(screen.getByText(zh['settings.defaultBadge'])).toBeTruthy()
})

it('renders duplicate provider names by stable id and keeps a single current marker', async () => {
  const doc: EngineDocument = {
    ...baseDoc,
    providers: [
      { id: 'vendor-1', appType: 'claude', engine: 'claude-code', name: 'Same vendor', current: false },
      { id: 'vendor-2', appType: 'claude', engine: 'claude-code', name: 'Same vendor', current: true },
    ],
  }
  const { props } = makeProps({ doc })
  render(<EnginePanelBody {...props} />)
  await openEngines()
  fireEvent.click(screen.getByRole('button', { name: /Claude Code/u }))
  await screen.findAllByText('Same vendor')
  const rows = screen.getAllByText('Same vendor').map(element => element.closest('li')!)
  expect(rows).toHaveLength(2)
  expect(rows.filter(row => row.dataset.active === 'true')).toHaveLength(1)
  expect(rows.filter(row => row.dataset.active === 'false')).toHaveLength(1)
})

it('shows CC Switch providers for the newly mapped OpenCode engine', async () => {
  const doc: EngineDocument = {
    ...baseDoc,
    engines: [...baseDoc.engines, {
      id: 'opencode', name: 'OpenCode', provider: 'opencode', model: 'default', providers: ['opencode'],
      preferences: { id: 'opencode', models: [] }, models: [],
    }],
    providers: [{ id: 'oc-1', appType: 'opencode', engine: 'opencode', name: 'OpenCode Local', current: true }],
  }
  const { props } = makeProps({ doc })
  render(<EnginePanelBody {...props} />)
  await openEngines()
  fireEvent.click(screen.getByRole('button', { name: /OpenCode/u }))
  expect(await screen.findByText('OpenCode Local')).toBeTruthy()
  expect(screen.getByText(zh['settings.current'])).toBeTruthy()
})

it('validates duplicate and invalid custom models without touching a session', async () => {
  const { props } = makeProps()
  render(<EnginePanelBody {...props} />)
  await openEngines()
  fireEvent.click(screen.getByRole('button', { name: /Claude Code/u }))
  await screen.findByLabelText(zh['settings.default'])
  fireEvent.click(screen.getByRole('button', { name: /添加模型/u }))
  const set = (field: keyof typeof zh, value: string) => fireEvent.change(screen.getByLabelText(zh[field]), { target: { value } })
  set('settings.modelId', 'MiniMax-M4[1m]')
  fireEvent.click(screen.getByRole('button', { name: zh['settings.save'] }))
  expect(screen.getByRole('alert').textContent).toBe(zh['settings.duplicate'])
  set('settings.modelId', 'custom')
  set('settings.window', '16384')
  set('settings.effort', 'low')
  fireEvent.click(screen.getByRole('button', { name: zh['settings.save'] }))
  expect(screen.getByRole('alert').textContent).toBe(zh['settings.invalid'])
  expect(props.actions.save).not.toHaveBeenCalled()
  set('settings.efforts', 'low, high')
  fireEvent.click(screen.getByRole('button', { name: zh['settings.save'] }))
  await screen.findByText('claude-code/custom')
  expect(props.actions.save).toHaveBeenCalledWith({
    id: 'claude-code', models: [{
      provider: 'claude-code', id: 'custom', name: 'custom', contextWindow: 16384,
      efforts: ['low', 'high'], defaultEffort: 'low', inputModalities: ['text'],
    }],
  }, 4)
})

it('preserves the draft, blocks refresh, and reports conflicts when settings changed', async () => {
  const { props } = makeProps()
  vi.mocked(props.actions.save).mockRejectedValue(new Error('conflict'))
  render(<EnginePanelBody {...props} />)
  await openEngines()
  fireEvent.click(screen.getByRole('button', { name: /Claude Code/u }))
  await screen.findByLabelText(zh['settings.default'])
  fireEvent.click(screen.getByRole('button', { name: zh['settings.edit'] }))
  fireEvent.change(screen.getByLabelText(zh['settings.name']), { target: { value: 'Edited' } })
  const refresh = screen.getByRole('button', { name: zh['console.refresh'] }) as HTMLButtonElement
  expect(refresh.disabled).toBe(true)
  fireEvent.click(screen.getByRole('button', { name: zh['settings.save'] }))
  expect((await screen.findByRole('alert')).textContent).toBe(zh['settings.conflict'])
  expect(screen.getByDisplayValue('Edited')).toBeTruthy()
  expect(refresh.disabled).toBe(true)
  fireEvent.click(screen.getByRole('button', { name: zh['settings.cancel'] }))
  await waitFor(() => expect(refresh.disabled).toBe(false))
  fireEvent.click(refresh)
  await waitFor(() => expect(screen.queryByRole('alert')).toBeNull())
})

it('keeps the editor mounted while switching tabs so unsaved drafts survive', async () => {
  const { props } = makeProps()
  render(<EnginePanelBody {...props} />)
  await openEngines()
  fireEvent.click(screen.getByRole('button', { name: /Claude Code/u }))
  await screen.findByLabelText(zh['settings.default'])
  fireEvent.click(screen.getByRole('button', { name: zh['settings.edit'] }))
  fireEvent.change(screen.getByLabelText(zh['settings.name']), { target: { value: 'Draft Name' } })
  fireEvent.click(screen.getByRole('button', { name: zh['console.tab.advanced'] }))
  expect(screen.getByDisplayValue('Draft Name').closest('[hidden]')).toBeTruthy()
  expect(screen.getByRole('heading', { name: zh['console.advanced.title'] })).toBeTruthy()
  expect(screen.getByRole('button', { name: zh['console.tab.engines'] }).getAttribute('aria-pressed')).toBe('false')
  fireEvent.click(screen.getByRole('button', { name: zh['console.tab.engines'] }))
  const input = screen.getByDisplayValue('Draft Name')
  expect(input.closest('[hidden]')).toBeNull()
  fireEvent.click(screen.getByRole('button', { name: zh['settings.cancel'] }))
})

it('keeps fallback and CC Switch preferences when editing the idle timeout', async () => {
  const doc: EngineDocument = {
    ...baseDoc,
    engines: baseDoc.engines.map(row => row.id === 'claude-code'
      ? {
        ...row,
        preferences: {
          ...row.preferences, switchName: 'Local vendor',
          fallback: { provider: 'deepseek-official', model: 'deepseek-chat' },
        },
      } : row),
  }
  const { props } = makeProps({ doc })
  render(<EnginePanelBody {...props} />)
  await openEngines()
  fireEvent.click(screen.getByRole('button', { name: /Claude Code/u }))
  fireEvent.change(await screen.findByLabelText(zh['settings.idle']), { target: { value: '7' } })
  fireEvent.click(screen.getByRole('button', { name: zh['settings.save'] }))
  await screen.findByText(zh['settings.saved'])
  expect(props.actions.save).toHaveBeenCalledWith({
    id: 'claude-code', models: [], idleTimeoutMs: 420000,
    fallback: { provider: 'deepseek-official', model: 'deepseek-chat' }, switchName: 'Local vendor',
  }, 4)
})

it('saves new-session defaults and blocks refresh while the draft is dirty', async () => {
  const { props, actions } = makeProps()
  render(<EnginePanelBody {...props} />)
  await openEngines()
  fireEvent.change(screen.getByLabelText(zh['console.defaults.engine']), { target: { value: 'claude-code' } })
  fireEvent.change(screen.getByLabelText(zh['console.defaults.effort']), { target: { value: 'high' } })
  fireEvent.change(screen.getByLabelText(zh['console.defaults.collaboration']), { target: { value: 'on' } })
  const refresh = screen.getByRole('button', { name: zh['console.refresh'] }) as HTMLButtonElement
  expect(refresh.disabled).toBe(true)
  fireEvent.click(screen.getByRole('button', { name: zh['settings.save'] }))
  await waitFor(() => expect(actions.saveSessionDefaults).toHaveBeenCalledWith({
    selection: { provider: 'claude-code', model: 'MiniMax-M4[1m]', reasoningEffort: 'high' },
    collaboration: true,
  }, 4))
  await screen.findByText(zh['settings.saved'])
  await waitFor(() => expect(refresh.disabled).toBe(false))
  expect((screen.getByLabelText(zh['console.defaults.collaboration']) as HTMLSelectElement).value).toBe('on')
})

it('reports invalid new-session defaults and keeps the draft', async () => {
  const { props } = makeProps()
  vi.mocked(props.actions.saveSessionDefaults).mockRejectedValue(new Error('invalid'))
  render(<EnginePanelBody {...props} />)
  await openEngines()
  fireEvent.change(screen.getByLabelText(zh['console.defaults.collaboration']), { target: { value: 'on' } })
  fireEvent.click(screen.getByRole('button', { name: zh['settings.save'] }))
  expect((await screen.findByRole('alert')).textContent).toBe(zh['console.defaults.invalid'])
  expect((screen.getByLabelText(zh['console.defaults.collaboration']) as HTMLSelectElement).value).toBe('on')
})

it('renders read-only global settings without editing controls', async () => {
  const { props } = makeProps({ doc: { ...baseDoc, revision: null } })
  render(<EnginePanelBody {...props} />)
  await openEngines()
  fireEvent.click(screen.getByRole('button', { name: /Claude Code/u }))
  await screen.findByRole('heading', { name: 'Claude Code', level: 2 })
  expect(await screen.findByText(zh['settings.readonly'])).toBeTruthy()
  const select = screen.getByLabelText(zh['settings.default']) as HTMLSelectElement
  expect((select.closest('fieldset') as HTMLFieldSetElement).disabled).toBe(true)
  expect(screen.queryByRole('button', { name: /添加模型/u })).toBeNull()
  expect(screen.queryByRole('button', { name: zh['settings.edit'] })).toBeNull()
})

it('opens tools with no target session selected and never forwards the open chat', async () => {
  const { props, request } = makeProps()
  render(<EnginePanelBody {...props} />)
  fireEvent.click(screen.getByRole('button', { name: zh['console.tab.advanced'] }))
  const target = await screen.findByLabelText(zh['console.advanced.targetSession']) as HTMLSelectElement
  expect(target.value).toBe('')
  expect(target.options[0]!.textContent).toBe(zh['console.advanced.noSessionOption'])
  expect(screen.getByText(zh['console.advanced.needSession'])).toBeTruthy()
  await waitFor(() => {
    for (const [, payload] of request.mock.calls.filter(([method]) => method === 'overview')) {
      expect(payload).not.toHaveProperty('sessionId')
    }
  })
})

it('uses the forked DSH session for selection, keeping the original session intact', async () => {
  const workspace = { forkSession: vi.fn(async () => 'branch'), openSession: vi.fn() }
  const selectModel = vi.fn(async () => ({ ok: true }))
  const context = {
    get: (key: string) => key === 'uiWorkspace' ? workspace : undefined,
    remote: { session: { selectModel } },
  } as unknown as Parameters<typeof makeOperationsRequest>[0]
  const rpc = vi.fn()
  const request = makeOperationsRequest(context, rpc)
  const input = { sessionId: 'root', provider: 'pi', model: 'demo' }
  await expect(request('fork', input)).resolves.toEqual('branch')
  expect(workspace.forkSession).toHaveBeenCalledWith('root')
  expect(selectModel).toHaveBeenCalledExactlyOnceWith({ ...input, sessionId: 'branch' })
  expect(workspace.openSession).toHaveBeenCalledWith('branch')
  expect(rpc).not.toHaveBeenCalled()
  selectModel.mockResolvedValue({ ok: false })
  await expect(request('fork', input)).rejects.toThrow('fork-selection')
  expect(workspace.openSession).toHaveBeenCalledTimes(2)
})
