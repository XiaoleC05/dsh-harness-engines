// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from 'vitest'
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { makeTranslate } from '@deepseek-ai/dsh-client-test-runtime'
import type { SessionListState } from '@deepseek-ai/dsh-api-session-controller/client'
import { EngineCenter, type EngineCenterInjected, type EngineCenterProps } from '../src/client/EngineCenter.tsx'
import {
  ENGINE_CENTER_ENTRIES, ENGINE_CENTER_IDS, engineCenterCopyKey, isEngineCenterDetectable,
} from '../src/client/engine-center-data.ts'
import type { CheckRow } from '../src/preferences.ts'
import type { ModelCatalogSnapshot } from '../src/client/route.ts'
import { en, zh } from '../src/client/locales.ts'

afterEach(() => {
  cleanup()
  vi.unstubAllGlobals()
})

type Request = NonNullable<EngineCenterInjected['request']>
type Callback = () => void

const SESSIONS = {
  ids: ['session-alpha', 'session-beta'],
  byId: {
    'session-alpha': { id: 'session-alpha', displayTitle: 'Alpha session', running: true, retainedBy: {}, blank: false, updatedAt: 1 },
    'session-beta': { id: 'session-beta', displayTitle: 'session-beta', running: false, retainedBy: {}, blank: false, updatedAt: 2 },
  },
  phase: 'ready',
  projectionsBySession: {},
} as unknown as SessionListState

const CATALOG: ModelCatalogSnapshot = {
  engines: [
    { id: 'deepseek-harness', name: 'DeepSeek Harness', provider: 'deepseek', model: 'deepseek-chat' },
    { id: 'claude-code', name: 'Claude Code', provider: 'claude', model: 'claude-fable-5-2', providers: ['claude'] },
    { id: 'codex', name: 'Codex', provider: 'openai', model: 'gpt-5-codex' },
    { id: 'opencode', name: 'OpenCode', provider: 'opencode', model: 'opencode/big-pickle', providers: ['opencode'] },
    { id: 'oh-my-pi', name: 'Oh My Pi', provider: 'oh-my-pi', model: 'cc-switch-aicode-with/gpt-6.2-sol', providers: ['oh-my-pi'] },
    { id: 'kimi-code', name: 'Kimi Code', provider: 'kimi-code', model: 'kimi-code/k3', providers: ['kimi-code'] },
    { id: 'minimax-code', name: 'MiniMax Code', provider: 'minimax-code', model: 'minimax/MiniMax-M3.1-Flash', providers: ['minimax-code'] },
    { id: 'zcode', name: 'ZCode', provider: 'zcode', model: 'account:bigmodel-individual-coding-plan\\GLM-5.3', providers: ['zcode'] },
  ],
  groups: [
    { id: 'deepseek', models: [{ id: 'deepseek-chat', name: 'DeepSeek Chat' }] },
    { id: 'claude', models: [{ id: 'claude-fable-5-2', name: 'Claude Fable' }, { id: 'claude-sonnet-4-5', name: 'Claude Sonnet' }] },
    { id: 'openai', models: [{ id: 'gpt-5-codex', name: 'GPT-5 Codex' }] },
    { id: 'opencode', models: [{ id: 'opencode/big-pickle', name: 'Big Pickle' }, { id: 'opencode/deepseek-v4.1-flash-free', name: 'DeepSeek V4.1 Flash 1214 Free' }] },
    { id: 'oh-my-pi', models: [{ id: 'cc-switch-aicode-with/gpt-6.2-sol', name: 'GPT-6.2 Sol' }] },
    { id: 'kimi-code', models: [{ id: 'kimi-code/k3', name: 'K3' }, { id: 'kimi-code/kimi-for-coding', name: 'K2.7 Coding' }, { id: 'kimi-code/kimi-for-coding-highspeed', name: 'K2.7 Coding Highspeed' }] },
    { id: 'minimax-code', models: [{ id: 'minimax/MiniMax-M3.1-Flash', name: 'M3.1-Flash' }, { id: 'minimax/MiniMax-M4', name: 'M4' }] },
    { id: 'zcode', models: [{ id: 'account:bigmodel-individual-coding-plan\\GLM-5.3', name: 'GLM-5.3' }] },
  ],
}

function makeProps(page?: string, options: {
  request?: Request | undefined
  openConfig?: Callback | undefined
  closePage?: Callback
  sessions?: SessionListState
  catalog?: ModelCatalogSnapshot | null
} = {}) {
  const install = vi.fn()
  const update = vi.fn()
  const openPackage = vi.fn()
  const openPage = vi.fn()
  const closePage = options.closePage ?? vi.fn()
  const request = 'request' in options ? options.request
    : vi.fn(async (method: string) => method === 'check' ? [] as CheckRow[] : null)
  const openConfig = 'openConfig' in options ? options.openConfig : vi.fn()
  const sessions = options.sessions ?? SESSIONS
  const catalogSnapshot = 'catalog' in options ? options.catalog ?? null : CATALOG
  const catalog = { getSnapshot: () => catalogSnapshot, subscribe: (_listener: () => void) => () => {} }
  const useSessions = <Selected,>(selector: (state: SessionListState) => Selected): Selected => selector(sessions)
  return {
    value: {
      page, install, update, openPackage, openPage, closePage, request, openConfig, catalog, useSessions, t: makeTranslate(zh),
    } as unknown as EngineCenterProps,
    install, update, openPackage, openPage, closePage, request, openConfig, catalog, sessions,
  }
}

function checkRows(): CheckRow[] {
  return [
    { name: 'DeepSeek Harness', installed: '已加载', auth: '由 DSH 管理', network: '地址可达 (HTTP 200)', models: '目录中有 2 个模型' },
    { name: 'Claude Code', installed: '已安装', auth: '已登录', network: '地址可达 (HTTP 200)', models: '已配置 claude-fable-5-2' },
    { name: 'Codex', installed: '未找到启动程序', auth: '无法确认，请检查登录或命令版本', network: '连接失败，请检查地址、代理或网络', models: '模型不在目录中' },
  ]
}

describe('engine center', () => {
  it('lists all eleven engines as unchecked without calling Host callbacks, request, or network', () => {
    const fetchMock = vi.fn()
    vi.stubGlobal('fetch', fetchMock)
    const { value, install, update, openPackage, openPage, closePage, request, openConfig } = makeProps()
    const { container } = render(<EngineCenter {...value} />)
    expect(container.querySelector('[data-engine-center="list"]')).not.toBeNull()
    expect(ENGINE_CENTER_ENTRIES.map(entry => entry.name)).toEqual([
      'DeepSeek Harness', 'Claude Code', 'Codex', 'Pi', 'Antigravity', 'Grok Build',
      'OpenCode', 'Oh My Pi', 'Kimi Code CLI', 'MiniMax Code', 'ZCode',
    ])
    expect(ENGINE_CENTER_ENTRIES.filter(isEngineCenterDetectable).map(entry => entry.name)).toEqual([
      'DeepSeek Harness', 'Claude Code', 'Codex', 'Pi', 'Antigravity', 'Grok Build', 'OpenCode', 'Oh My Pi', 'Kimi Code CLI', 'MiniMax Code', 'ZCode',
    ])
    const cards = screen.getAllByRole('button', { name: /^查看 .+ 介绍$/u })
    expect(cards).toHaveLength(11)
    for (const entry of ENGINE_CENTER_ENTRIES) {
      expect(screen.getByRole('button', { name: `查看 ${entry.name} 介绍` })).toBeTruthy()
      expect(screen.getByText(zh[engineCenterCopyKey(entry.id, 'summary')])).toBeTruthy()
    }
    expect(screen.getAllByText(zh['center.status.unchecked'])).toHaveLength(11)
    expect(screen.queryByText(/已检测|已安装/u)).toBeNull()
    for (const spy of [install, update, openPackage, openPage, closePage, request, openConfig, fetchMock]) expect(spy).not.toHaveBeenCalled()
  })

  it('opens an introduction through openPage, returns through closePage, and does not auto-check', () => {
    const list = makeProps()
    const view = render(<EngineCenter {...list.value} />)
    fireEvent.click(screen.getByRole('button', { name: '查看 Claude Code 介绍' }))
    expect(list.openPage).toHaveBeenCalledExactlyOnceWith('claude-code')
    for (const spy of [list.install, list.update, list.openPackage, list.closePage]) expect(spy).not.toHaveBeenCalled()
    view.unmount()

    const detail = makeProps('claude-code')
    const { container } = render(<EngineCenter {...detail.value} />)
    expect(container.querySelector('[data-engine-center="detail"]')?.getAttribute('data-engine-id')).toBe('claude-code')
    expect(screen.getByRole('heading', { level: 2, name: 'Claude Code' })).toBeTruthy()
    expect(screen.getByText(zh['center.engine.claude-code.intro'])).toBeTruthy()
    expect(screen.getByRole('heading', { name: zh['center.section.features'] })).toBeTruthy()
    expect(screen.getByRole('heading', { name: zh['center.section.scenarios'] })).toBeTruthy()
    expect(screen.getByRole('heading', { name: zh['center.section.capabilities'] })).toBeTruthy()
    expect(screen.getByRole('heading', { name: zh['center.section.limits'] })).toBeTruthy()
    expect(screen.getByText(zh['center.engine.claude-code.feature.1'])).toBeTruthy()
    expect(screen.getByText(zh['center.engine.claude-code.scenario.1'])).toBeTruthy()
    expect(screen.getByText(zh['center.engine.claude-code.capability.1'])).toBeTruthy()
    expect(screen.getByText(zh['center.engine.claude-code.limit.1'])).toBeTruthy()
    expect(screen.getByText(zh['center.detailNote'])).toBeTruthy()
    expect(screen.getByText(zh['center.detect.notRun'])).toBeTruthy()
    expect(screen.getByText(/检测状态.*未检测/u)).toBeTruthy()
    expect((screen.getByRole('button', { name: zh['center.action.detect'] }) as HTMLButtonElement).disabled).toBe(false)
    expect(detail.request).not.toHaveBeenCalled()
    fireEvent.click(screen.getByRole('button', { name: zh['center.back'] }))
    expect(detail.closePage).toHaveBeenCalledOnce()
    for (const spy of [detail.install, detail.update, detail.openPackage, detail.openPage, detail.request]) expect(spy).not.toHaveBeenCalled()
  })

  it('shows static install guidance without invoking Host installation or any command', () => {
    const { value, install, update, openPackage, openPage, closePage, request } = makeProps('codex')
    render(<EngineCenter {...value} />)
    const open = screen.getByRole('button', { name: zh['center.action.installOpen'] })
    expect(open.getAttribute('aria-expanded')).toBe('false')
    expect(screen.queryByText('npm install -g @openai/codex')).toBeNull()
    fireEvent.click(open)
    expect(open.getAttribute('aria-expanded')).toBe('true')
    expect(screen.getByText('npm install -g @openai/codex')).toBeTruthy()
    expect(screen.getByText('codex --version')).toBeTruthy()
    expect(screen.getByText(zh['center.action.installSafety'])).toBeTruthy()
    for (const spy of [install, update, openPackage, openPage, closePage, request]) expect(spy).not.toHaveBeenCalled()
  })

  it('opens the existing Harness console for registered engines, closes the plugin page first, and keeps detection state', async () => {
    const order: string[] = []
    const openConfig = vi.fn(() => { order.push('open-config') })
    const closePage = vi.fn(() => { order.push('close-page') })
    const request = vi.fn(async () => checkRows())
    const { value, install, update, openPackage, openPage } = makeProps('claude-code', { openConfig, closePage, request })
    const { container } = render(<EngineCenter {...value} />)
    expect((screen.getByRole('button', { name: zh['center.action.configure'] }) as HTMLButtonElement).disabled).toBe(false)
    expect(screen.getByText(zh['center.action.configureHint'])).toBeTruthy()
    fireEvent.click(screen.getByRole('button', { name: zh['center.action.detect'] }))
    await waitFor(() => expect(container.querySelector('[data-status="checked"]')).not.toBeNull())
    const detectionCalls = request.mock.calls.length
    fireEvent.click(screen.getByRole('button', { name: zh['center.action.configure'] }))
    expect(closePage).toHaveBeenCalledOnce()
    expect(openConfig).toHaveBeenCalledOnce()
    expect(order).toEqual(['close-page', 'open-config'])
    expect(request).toHaveBeenCalledTimes(detectionCalls)
    expect(container.querySelector('[data-status="checked"]')).not.toBeNull()
    expect(container.querySelector('[data-check-row="installed"]')).not.toBeNull()
    expect(screen.getByText(zh['center.action.configureHint'])).toBeTruthy()
    for (const spy of [install, update, openPackage, openPage]) expect(spy).not.toHaveBeenCalled()
    const testButton = screen.getByRole('button', { name: zh['center.action.test'] }) as HTMLButtonElement
    expect(testButton.disabled).toBe(true)
    fireEvent.click(testButton)
    expect(request).toHaveBeenCalledTimes(detectionCalls)
  })

  it('renders the explicit model test form, defaults to the current engine, and disables it without a session', () => {
    const fetchMock = vi.fn()
    vi.stubGlobal('fetch', fetchMock)
    const { value, install, openPage, closePage, request, openConfig } = makeProps('claude-code')
    render(<EngineCenter {...value} />)
    expect(request).not.toHaveBeenCalled()
    const session = screen.getByLabelText(zh['center.probe.session']) as HTMLSelectElement
    const engine = screen.getByLabelText(zh['center.probe.engine']) as HTMLSelectElement
    const model = screen.getByLabelText(zh['center.probe.target']) as HTMLSelectElement
    expect(session.value).toBe('')
    expect([...session.options].map(option => option.textContent)).toEqual(['请选择目标会话…', 'Alpha session · session-alpha', 'session-beta'])
    expect(engine.value).toBe('claude-code')
    expect(model.value).toBe(JSON.stringify(['claude', 'claude-fable-5-2']))
    expect(screen.getByText(zh['center.probe.needSession'])).toBeTruthy()
    const testButton = screen.getByRole('button', { name: zh['center.action.test'] }) as HTMLButtonElement
    expect(testButton.disabled).toBe(true)
    expect(testButton.getAttribute('aria-describedby')).toBe('harness-engine-center-test-reason')
    expect(screen.getByText(zh['center.probe.needSession'])).toBeTruthy()
    expect(screen.getByText(zh['center.action.testStates'])).toBeTruthy()
    expect((screen.getByRole('button', { name: zh['center.action.detect'] }) as HTMLButtonElement).disabled).toBe(false)
    expect(screen.getByText(/检测状态.*未检测/u)).toBeTruthy()
    fireEvent.click(testButton)
    for (const spy of [install, openPage, closePage, request, openConfig, fetchMock]) expect(spy).not.toHaveBeenCalled()
  })

  it('runs one explicit probe only after choosing a session and clicking, then renders all three receipt stages', async () => {
    const request = vi.fn(async () => ({
      accepted: true, completed: true, upstreamConfirmed: false, message: '模型已回复，用时 12 ms。',
    }))
    const { value, install, update, openPackage, openPage, closePage, openConfig } = makeProps('claude-code', { request })
    const { container } = render(<EngineCenter {...value} />)
    const session = screen.getByLabelText(zh['center.probe.session']) as HTMLSelectElement
    fireEvent.change(session, { target: { value: 'session-alpha' } })
    expect(request).not.toHaveBeenCalled()
    expect(screen.getByText(zh['center.action.testHint'])).toBeTruthy()
    const testButton = screen.getByRole('button', { name: zh['center.action.test'] }) as HTMLButtonElement
    expect(testButton.disabled).toBe(false)
    fireEvent.click(testButton)
    await waitFor(() => expect(container.querySelector('[data-probe-result="last"]')).not.toBeNull())
    expect(request).toHaveBeenCalledTimes(1)
    expect(request.mock.calls[0]![0]).toBe('probe-receipt')
    expect(request.mock.calls[0]![1]).toEqual({ sessionId: 'session-alpha', provider: 'claude', model: 'claude-fable-5-2' })
    expect(request.mock.calls[0]![2]).toBeInstanceOf(AbortSignal)
    expect(container.querySelector('[data-probe-result="last"]')?.textContent).toContain('Alpha session · session-alpha')
    expect(container.querySelector('[data-probe-result="last"]')?.textContent).toContain('Claude Code')
    expect(container.querySelector('[data-probe-context]')?.textContent).toContain('claude · Claude Fable (claude-fable-5-2)')
    expect(container.querySelector('[data-probe-stage="accepted"] dd')?.textContent).toBe(zh['center.probe.yes'])
    expect(container.querySelector('[data-probe-stage="completed"] dd')?.textContent).toBe(zh['center.probe.yes'])
    expect(container.querySelector('[data-probe-stage="upstream"] dd')?.textContent).toBe(zh['center.probe.upstreamUnconfirmed'])
    expect(container.textContent).toContain('请求成功，模型身份未独立验证')
    expect(container.textContent).toContain('模型已回复，用时 12 ms。')
    for (const spy of [install, update, openPackage, openPage, closePage, openConfig]) expect(spy).not.toHaveBeenCalled()
  })

  it('allows choosing another target engine and model without changing the default current engine', async () => {
    const request = vi.fn(async () => ({
      accepted: true, completed: true, upstreamConfirmed: false, message: '模型已回复，用时 30 ms。',
    }))
    const { value } = makeProps('claude-code', { request })
    render(<EngineCenter {...value} />)
    const session = screen.getByLabelText(zh['center.probe.session']) as HTMLSelectElement
    const engine = screen.getByLabelText(zh['center.probe.engine']) as HTMLSelectElement
    const model = screen.getByLabelText(zh['center.probe.target']) as HTMLSelectElement
    fireEvent.change(model, { target: { value: JSON.stringify(['claude', 'claude-sonnet-4-5']) } })
    expect(model.value).toBe(JSON.stringify(['claude', 'claude-sonnet-4-5']))
    fireEvent.change(engine, { target: { value: 'codex' } })
    expect(engine.value).toBe('codex')
    expect(model.value).toBe(JSON.stringify(['openai', 'gpt-5-codex']))
    fireEvent.change(engine, { target: { value: 'claude-code' } })
    expect(model.value).toBe(JSON.stringify(['claude', 'claude-fable-5-2']))
    fireEvent.change(model, { target: { value: JSON.stringify(['claude', 'claude-sonnet-4-5']) } })
    fireEvent.change(session, { target: { value: 'session-beta' } })
    expect(request).not.toHaveBeenCalled()
    fireEvent.click(screen.getByRole('button', { name: zh['center.action.test'] }))
    await waitFor(() => expect(request).toHaveBeenCalledTimes(1))
    expect(request.mock.calls[0]![1]).toEqual({ sessionId: 'session-beta', provider: 'claude', model: 'claude-sonnet-4-5' })
  })

  it('blocks duplicate submits and disables the form while a probe is pending', async () => {
    const pending = Promise.withResolvers<unknown>()
    const request = vi.fn(() => pending.promise)
    const { value } = makeProps('claude-code', { request })
    render(<EngineCenter {...value} />)
    fireEvent.change(screen.getByLabelText(zh['center.probe.session']), { target: { value: 'session-alpha' } })
    const testButton = screen.getByRole('button', { name: zh['center.action.test'] })
    fireEvent.click(testButton)
    fireEvent.click(testButton)
    await waitFor(() => expect(screen.getByRole('button', { name: zh['center.probe.running'] })).toBeTruthy())
    expect(request).toHaveBeenCalledTimes(1)
    const running = screen.getByRole('button', { name: zh['center.probe.running'] }) as HTMLButtonElement
    expect(running.disabled).toBe(true)
    expect((screen.getByLabelText(zh['center.probe.session']) as HTMLSelectElement).disabled).toBe(true)
    expect((screen.getByLabelText(zh['center.probe.engine']) as HTMLSelectElement).disabled).toBe(true)
    expect((screen.getByLabelText(zh['center.probe.target']) as HTMLSelectElement).disabled).toBe(true)
    fireEvent.submit(running.closest('form')!)
    expect(request).toHaveBeenCalledTimes(1)
    pending.resolve({ accepted: true, completed: true, upstreamConfirmed: false, message: '模型已回复，用时 1 ms。' })
    await waitFor(() => expect(screen.queryByRole('button', { name: zh['center.probe.running'] })).toBeNull())
    expect(screen.getByRole('button', { name: zh['center.action.test'] })).toBeTruthy()
  })

  it('keeps the previous receipt when a later probe times out or errors', async () => {
    const request = vi.fn()
      .mockResolvedValueOnce({ accepted: true, completed: true, upstreamConfirmed: false, message: '模型已回复，用时 5 ms。' })
      .mockResolvedValueOnce({ accepted: true, completed: false, upstreamConfirmed: false, message: '等待超过 45 秒，请检查网络或引擎启动状态。' })
      .mockRejectedValueOnce(new Error('probe-down'))
    const { value } = makeProps('claude-code', { request })
    const { container } = render(<EngineCenter {...value} />)
    fireEvent.change(screen.getByLabelText(zh['center.probe.session']), { target: { value: 'session-alpha' } })
    fireEvent.click(screen.getByRole('button', { name: zh['center.action.test'] }))
    await waitFor(() => expect(container.querySelector('[data-probe-result="last"]')).not.toBeNull())
    const firstResult = container.querySelector('[data-probe-result="last"]')?.textContent
    fireEvent.click(screen.getByRole('button', { name: zh['center.action.test'] }))
    await waitFor(() => expect(screen.getByRole('alert').textContent).toContain('等待超过 45 秒'))
    expect(request).toHaveBeenCalledTimes(2)
    expect(container.querySelector('[data-probe-result="last"]')?.textContent).toBe(firstResult)
    expect(container.querySelector('[data-probe-attempt="accepted"] dd')?.textContent).toBe(zh['center.probe.yes'])
    expect(container.querySelector('[data-probe-attempt="completed"] dd')?.textContent).toBe(zh['center.probe.no'])
    expect(container.querySelector('[data-probe-attempt="upstream"] dd')?.textContent).toBe(zh['center.probe.upstreamUnverified'])
    expect(container.querySelector('[data-probe-stage="accepted"] dd')?.textContent).toBe(zh['center.probe.yes'])
    expect(container.querySelector('[data-probe-stage="completed"] dd')?.textContent).toBe(zh['center.probe.yes'])
    expect(container.querySelector('[data-probe-stage="upstream"] dd')?.textContent).toBe(zh['center.probe.upstreamUnconfirmed'])
    fireEvent.click(screen.getByRole('button', { name: zh['center.action.test'] }))
    await waitFor(() => expect(screen.getByRole('alert').textContent).toContain('probe-down'))
    expect(request).toHaveBeenCalledTimes(3)
    expect(container.querySelector('[data-probe-result="last"]')?.textContent).toBe(firstResult)
    expect((screen.getByRole('button', { name: zh['center.action.test'] }) as HTMLButtonElement).disabled).toBe(false)
  })

  it('cancels an in-flight probe, aborts its signal, and keeps the previous receipt', async () => {
    const request = vi.fn()
      .mockResolvedValueOnce({ accepted: true, completed: true, upstreamConfirmed: false, message: '模型已回复，用时 5 ms。' })
      .mockImplementationOnce((_method: string, _data?: unknown, signal?: AbortSignal) => new Promise<never>((_resolve, reject) => {
        signal?.addEventListener('abort', () => { reject(new Error('aborted')) }, { once: true })
      }))
    const { value } = makeProps('claude-code', { request })
    const { container } = render(<EngineCenter {...value} />)
    fireEvent.change(screen.getByLabelText(zh['center.probe.session']), { target: { value: 'session-alpha' } })
    fireEvent.click(screen.getByRole('button', { name: zh['center.action.test'] }))
    await waitFor(() => expect(container.querySelector('[data-probe-result="last"]')).not.toBeNull())
    const firstResult = container.querySelector('[data-probe-result="last"]')?.textContent
    fireEvent.click(screen.getByRole('button', { name: zh['center.action.test'] }))
    await waitFor(() => expect(request).toHaveBeenCalledTimes(2))
    const signal = request.mock.calls[1]![2] as AbortSignal
    expect(signal.aborted).toBe(false)
    fireEvent.click(screen.getByRole('button', { name: zh['center.probe.cancel'] }))
    expect(signal.aborted).toBe(true)
    await waitFor(() => expect(screen.getByText(zh['center.probe.cancelled'])).toBeTruthy())
    expect(container.querySelector('[data-probe-result="last"]')?.textContent).toBe(firstResult)
    expect(request).toHaveBeenCalledTimes(2)
    expect((screen.getByRole('button', { name: zh['center.action.test'] }) as HTMLButtonElement).disabled).toBe(false)
  })

  it('disables configuration when the Host exposes no panel navigation callback', () => {
    const { value, request, closePage } = makeProps('claude-code', { openConfig: undefined })
    render(<EngineCenter {...value} />)
    expect((screen.getByRole('button', { name: zh['center.action.configure'] }) as HTMLButtonElement).disabled).toBe(true)
    expect(screen.getByText(zh['center.action.configureUnsupported'])).toBeTruthy()
    expect(request).not.toHaveBeenCalled()
    expect(closePage).not.toHaveBeenCalled()
  })

  it('enables OpenCode configuration, environment detection, and explicit model testing', async () => {
    const request = vi.fn(async (method: string) => {
      if (method === 'check') return [{ name: 'OpenCode', installed: '已安装', auth: '需由引擎确认', network: '未配置服务地址', models: '已配置 opencode/big-pickle' }]
      if (method === 'probe-receipt') return { accepted: true, completed: true, upstreamConfirmed: false, message: '模型已回复，用时 9 ms。' }
      return null
    })
    const { value, request: requestSpy, openConfig, closePage } = makeProps('opencode', { request })
    const { container } = render(<EngineCenter {...value} />)
    expect(requestSpy).not.toHaveBeenCalled()
    const configure = screen.getByRole('button', { name: zh['center.action.configure'] }) as HTMLButtonElement
    const detect = screen.getByRole('button', { name: zh['center.action.detect'] }) as HTMLButtonElement
    expect(configure.disabled).toBe(false)
    expect(detect.disabled).toBe(false)
    expect(screen.getByLabelText(zh['center.probe.engine']) as HTMLSelectElement).toHaveProperty('value', 'opencode')
    expect((screen.getByLabelText(zh['center.probe.target']) as HTMLSelectElement).value).toBe(JSON.stringify(['opencode', 'opencode/big-pickle']))
    expect((screen.getByRole('button', { name: zh['center.action.test'] }) as HTMLButtonElement).disabled).toBe(true)
    fireEvent.click(configure)
    expect(closePage).toHaveBeenCalledOnce()
    expect(openConfig).toHaveBeenCalledOnce()
    expect(requestSpy).not.toHaveBeenCalled()
    fireEvent.click(detect)
    await waitFor(() => expect(container.querySelector('[data-check-row="installed"]')?.textContent).toContain('已安装'))
    expect(container.querySelector('[data-status="checked"]')).not.toBeNull()
    fireEvent.change(screen.getByLabelText(zh['center.probe.session']), { target: { value: 'session-alpha' } })
    fireEvent.click(screen.getByRole('button', { name: zh['center.action.test'] }))
    await waitFor(() => expect(container.querySelector('[data-probe-result="last"]')).not.toBeNull())
    expect(requestSpy.mock.calls.map(call => call[0])).toEqual(['check', 'probe-receipt'])
    expect(requestSpy.mock.calls[1]![1]).toEqual({ sessionId: 'session-alpha', provider: 'opencode', model: 'opencode/big-pickle' })
    expect(container.querySelector('[data-probe-stage="upstream"] dd')?.textContent).toBe(zh['center.probe.upstreamUnconfirmed'])
    expect(container.textContent).toContain('opencode')
  })

  it('enables Kimi Code configuration, environment detection, install guidance, and explicit model testing', async () => {
    const request = vi.fn(async (method: string) => {
      if (method === 'check') return [{ name: 'Kimi Code', installed: '已安装', auth: '需由引擎确认', network: '未配置服务地址', models: '已配置 kimi-code/k3' }]
      if (method === 'probe-receipt') return { accepted: false, completed: false, upstreamConfirmed: false, message: '认证失败，请重新登录或检查供应商配置。' }
      return null
    })
    const { value, request: requestSpy, openConfig, closePage } = makeProps('kimi-code-cli', { request })
    const { container } = render(<EngineCenter {...value} />)
    expect(requestSpy).not.toHaveBeenCalled()
    const configure = screen.getByRole('button', { name: zh['center.action.configure'] }) as HTMLButtonElement
    const detect = screen.getByRole('button', { name: zh['center.action.detect'] }) as HTMLButtonElement
    expect(configure.disabled).toBe(false)
    expect(detect.disabled).toBe(false)
    expect((screen.getByLabelText(zh['center.probe.engine']) as HTMLSelectElement).value).toBe('kimi-code-cli')
    expect((screen.getByLabelText(zh['center.probe.target']) as HTMLSelectElement).value).toBe(JSON.stringify(['kimi-code', 'kimi-code/k3']))
    fireEvent.click(screen.getByRole('button', { name: zh['center.action.installOpen'] }))
    expect(screen.getByText('irm https://code.kimi.com/kimi-code/install.ps1 | iex')).toBeTruthy()
    expect(screen.getByText('kimi --version')).toBeTruthy()
    expect(screen.getByText('kimi login')).toBeTruthy()
    fireEvent.click(configure)
    expect(closePage).toHaveBeenCalledOnce()
    expect(openConfig).toHaveBeenCalledOnce()
    expect(requestSpy).not.toHaveBeenCalled()
    fireEvent.click(detect)
    await waitFor(() => expect(container.querySelector('[data-check-row="installed"]')?.textContent).toContain('已安装'))
    expect(container.querySelector('[data-status="checked"]')).not.toBeNull()
    fireEvent.change(screen.getByLabelText(zh['center.probe.session']), { target: { value: 'session-alpha' } })
    fireEvent.click(screen.getByRole('button', { name: zh['center.action.test'] }))
    await waitFor(() => expect(screen.getByRole('alert').textContent).toContain('认证失败'))
    expect(requestSpy.mock.calls.map(call => call[0])).toEqual(['check', 'probe-receipt'])
    expect(requestSpy.mock.calls[1]![1]).toEqual({ sessionId: 'session-alpha', provider: 'kimi-code', model: 'kimi-code/k3' })
    expect(container.querySelector('[data-probe-result="attempt"]')).not.toBeNull()
  })

  it('describes Kimi Code as integrated and points unauthenticated users at kimi login', () => {
    for (const dictionary of [zh, en]) {
      expect(dictionary['center.engine.kimi-code-cli.intro']).toContain('kimi login')
      expect(dictionary['center.engine.kimi-code-cli.limit.1']).toContain('kimi login')
    }
    expect(zh['center.engine.kimi-code-cli.intro']).not.toMatch(/尚未提供.*运行行|没有.*运行行/u)
    expect(en['center.engine.kimi-code-cli.intro']).not.toMatch(/no .*runtime row|does not yet provide/iu)
  })

  it('enables Oh My Pi configuration, environment detection, install guidance, and explicit model testing with the default model', async () => {
    const modelId = 'cc-switch-aicode-with/gpt-6.2-sol'
    const request = vi.fn(async (method: string) => {
      if (method === 'check') return [{ name: 'Oh My Pi', installed: '已安装', auth: '需由引擎确认', network: '未配置服务地址', models: '已配置 ' + modelId }]
      if (method === 'probe-receipt') return { accepted: true, completed: true, upstreamConfirmed: false, message: '模型已回复，用时 10 ms。' }
      return null
    })
    const { value, request: requestSpy, openConfig, closePage } = makeProps('oh-my-pi', { request })
    const { container } = render(<EngineCenter {...value} />)
    expect(requestSpy).not.toHaveBeenCalled()
    const configure = screen.getByRole('button', { name: zh['center.action.configure'] }) as HTMLButtonElement
    const detect = screen.getByRole('button', { name: zh['center.action.detect'] }) as HTMLButtonElement
    expect(configure.disabled).toBe(false)
    expect(detect.disabled).toBe(false)
    expect((screen.getByLabelText(zh['center.probe.engine']) as HTMLSelectElement).value).toBe('oh-my-pi')
    expect((screen.getByLabelText(zh['center.probe.target']) as HTMLSelectElement).value).toBe(JSON.stringify(['oh-my-pi', modelId]))
    fireEvent.click(screen.getByRole('button', { name: zh['center.action.installOpen'] }))
    for (const command of ['irm https://omp.sh/install.ps1 | iex', 'omp --version', 'omp login']) {
      expect(screen.getByText(command)).toBeTruthy()
    }
    fireEvent.click(configure)
    expect(closePage).toHaveBeenCalledOnce()
    expect(openConfig).toHaveBeenCalledOnce()
    expect(requestSpy).not.toHaveBeenCalled()
    fireEvent.click(detect)
    await waitFor(() => expect(container.querySelector('[data-check-row="installed"]')?.textContent).toContain('已安装'))
    expect(container.querySelector('[data-status="checked"]')).not.toBeNull()
    fireEvent.change(screen.getByLabelText(zh['center.probe.session']), { target: { value: 'session-alpha' } })
    fireEvent.click(screen.getByRole('button', { name: zh['center.action.test'] }))
    await waitFor(() => expect(container.querySelector('[data-probe-result="last"]')).not.toBeNull())
    expect(requestSpy.mock.calls.map(call => call[0])).toEqual(['check', 'probe-receipt'])
    expect(requestSpy.mock.calls[1]![1]).toEqual({ sessionId: 'session-alpha', provider: 'oh-my-pi', model: modelId })
    expect(container.querySelector('[data-probe-result="last"]')?.textContent).toContain('Oh My Pi')
  })

  it('enables MiniMax Code configuration, environment detection, install guidance, and explicit model testing with the default model', async () => {
    const modelId = 'minimax/MiniMax-M3.1-Flash'
    const request = vi.fn(async (method: string) => {
      if (method === 'check') return [{ name: 'MiniMax Code', installed: '已安装', auth: '需由引擎确认', network: '未配置服务地址', models: '已配置 ' + modelId }]
      if (method === 'probe-receipt') return { accepted: true, completed: true, upstreamConfirmed: false, message: '模型已回复，用时 10 ms。' }
      return null
    })
    const { value, request: requestSpy, openConfig, closePage } = makeProps('minimax-code', { request })
    const { container } = render(<EngineCenter {...value} />)
    expect(requestSpy).not.toHaveBeenCalled()
    const configure = screen.getByRole('button', { name: zh['center.action.configure'] }) as HTMLButtonElement
    const detect = screen.getByRole('button', { name: zh['center.action.detect'] }) as HTMLButtonElement
    expect(configure.disabled).toBe(false)
    expect(detect.disabled).toBe(false)
    expect((screen.getByLabelText(zh['center.probe.engine']) as HTMLSelectElement).value).toBe('minimax-code')
    expect((screen.getByLabelText(zh['center.probe.target']) as HTMLSelectElement).value).toBe(JSON.stringify(['minimax-code', modelId]))
    fireEvent.click(screen.getByRole('button', { name: zh['center.action.installOpen'] }))
    for (const command of ['npm install -g @minimax-ai/code', 'mcode --version', 'mcode login']) {
      expect(screen.getByText(command)).toBeTruthy()
    }
    fireEvent.click(configure)
    expect(closePage).toHaveBeenCalledOnce()
    expect(openConfig).toHaveBeenCalledOnce()
    expect(requestSpy).not.toHaveBeenCalled()
    fireEvent.click(detect)
    await waitFor(() => expect(container.querySelector('[data-check-row="installed"]')?.textContent).toContain('已安装'))
    expect(container.querySelector('[data-status="checked"]')).not.toBeNull()
    fireEvent.change(screen.getByLabelText(zh['center.probe.session']), { target: { value: 'session-alpha' } })
    fireEvent.click(screen.getByRole('button', { name: zh['center.action.test'] }))
    await waitFor(() => expect(container.querySelector('[data-probe-result="last"]')).not.toBeNull())
    expect(requestSpy.mock.calls.map(call => call[0])).toEqual(['check', 'probe-receipt'])
    expect(requestSpy.mock.calls[1]![1]).toEqual({ sessionId: 'session-alpha', provider: 'minimax-code', model: modelId })
    expect(container.querySelector('[data-probe-result="last"]')?.textContent).toContain('MiniMax Code')
  })

  it('describes Oh My Pi as an integrated ACP engine with 42 models and thinking configOptions', () => {
    for (const dictionary of [zh, en]) {
      expect(dictionary['center.engine.oh-my-pi.intro']).toContain('omp --mode acp --approval-mode always-ask')
      expect(dictionary['center.engine.oh-my-pi.intro']).toContain('session/request_permission')
      expect(dictionary['center.engine.oh-my-pi.intro']).toContain('19.7.1')
      expect(dictionary['center.engine.oh-my-pi.feature.2']).toContain('42')
      expect(dictionary['center.engine.oh-my-pi.feature.2']).toContain('cc-switch-aicode-with/gpt-6.2-sol')
      expect(dictionary['center.engine.oh-my-pi.feature.2']).toContain('thinking')
      expect(dictionary['center.engine.oh-my-pi.feature.3']).toContain('end_turn')
      expect(dictionary['center.engine.oh-my-pi.capability.1']).toContain('session/request_permission')
      expect(dictionary['center.engine.oh-my-pi.capability.1']).toContain('read-probe.txt')
      expect(dictionary['center.engine.oh-my-pi.limit.1']).toContain('always-ask')
      expect(dictionary['center.engine.oh-my-pi.limit.2']).toContain('resume [load]')
    }
    expect(zh['center.engine.oh-my-pi.intro']).toContain('读工具直接允许')
    expect(en['center.engine.oh-my-pi.intro']).toContain('read tools are allowed directly')
    expect(zh['center.engine.oh-my-pi.intro']).not.toMatch(/尚未接入|仅介绍|没有 Harness 运行行/u)
    expect(en['center.engine.oh-my-pi.intro']).not.toMatch(/no Harness runtime row|not integrated yet|no runtime row/iu)
  })

  it('describes MiniMax Code as integrated and states its permissionMode evidence and contextWindow limits', () => {
    for (const dictionary of [zh, en]) {
      expect(dictionary['center.engine.minimax-code.intro']).toContain('cli.js acp')
      expect(dictionary['center.engine.minimax-code.intro']).toContain('0.8.9')
      expect(dictionary['center.engine.minimax-code.intro']).toContain('permissionMode')
      expect(dictionary['center.engine.minimax-code.intro']).toMatch(/DSH/u)
      expect(dictionary['center.engine.minimax-code.feature.2']).toContain('custom_provider:mini-max-payg/MiniMax-M3.1-Flash')
      expect(dictionary['center.engine.minimax-code.feature.2']).toContain('thinkingEffort')
      expect(dictionary['center.engine.minimax-code.feature.3']).toContain('end_turn')
      expect(dictionary['center.engine.minimax-code.limit.1']).toContain('permissionMode')
      expect(dictionary['center.engine.minimax-code.intro']).toContain('default(Ask)')
      expect(dictionary['center.engine.minimax-code.limit.1']).toContain('default(Ask)')
      expect(dictionary['center.engine.minimax-code.limit.2']).toContain('contextWindow')
      expect(dictionary['center.engine.minimax-code.limit.2']).toContain('resume [load]')
    }
    expect(zh['center.engine.minimax-code.limit.1']).toContain('工作区内写入仍自动完成、未发权限请求')
    expect(en['center.engine.minimax-code.limit.1']).toContain('writes inside the workspace still complete automatically without a permission request')
    expect(zh['center.engine.minimax-code.limit.1']).not.toMatch(/当前 `?auto/u)
    expect(en['center.engine.minimax-code.limit.1']).not.toMatch(/currently `?auto/iu)
    expect(zh['center.engine.minimax-code.intro']).not.toMatch(/尚未接入|仅介绍|没有 Harness 运行行/u)
    expect(en['center.engine.minimax-code.intro']).not.toMatch(/no Harness runtime row|not integrated yet|no runtime row/iu)
  })

  it('enables ZCode configuration, detection, install guidance, and explicit model testing with the backslash model id', async () => {
    const modelId = 'account:bigmodel-individual-coding-plan\\GLM-5.3'
    const request = vi.fn(async (method: string) => {
      if (method === 'check') return [{ name: 'ZCode', installed: '已安装', auth: '需由引擎确认', network: '未配置服务地址', models: '已配置 ' + modelId }]
      if (method === 'probe-receipt') return { accepted: true, completed: true, upstreamConfirmed: false, message: '模型已回复，用时 10 ms。' }
      return null
    })
    const { value, request: requestSpy, openConfig, closePage } = makeProps('zcode', { request })
    const { container } = render(<EngineCenter {...value} />)
    expect(requestSpy).not.toHaveBeenCalled()
    const configure = screen.getByRole('button', { name: zh['center.action.configure'] }) as HTMLButtonElement
    const detect = screen.getByRole('button', { name: zh['center.action.detect'] }) as HTMLButtonElement
    expect(configure.disabled).toBe(false)
    expect(detect.disabled).toBe(false)
    expect((screen.getByLabelText(zh['center.probe.engine']) as HTMLSelectElement).value).toBe('zcode')
    expect((screen.getByLabelText(zh['center.probe.target']) as HTMLSelectElement).value).toBe(JSON.stringify(['zcode', modelId]))
    fireEvent.click(screen.getByRole('button', { name: zh['center.action.installOpen'] }))
    for (const command of ['npm install -g acp-extension-zcode', 'zcode --version', 'zcode login']) {
      expect(screen.getByText(command)).toBeTruthy()
    }
    fireEvent.click(configure)
    expect(closePage).toHaveBeenCalledOnce()
    expect(openConfig).toHaveBeenCalledOnce()
    expect(requestSpy).not.toHaveBeenCalled()
    fireEvent.click(detect)
    await waitFor(() => expect(container.querySelector('[data-check-row="installed"]')?.textContent).toContain('已安装'))
    expect(container.querySelector('[data-status="checked"]')).not.toBeNull()
    fireEvent.change(screen.getByLabelText(zh['center.probe.session']), { target: { value: 'session-alpha' } })
    fireEvent.click(screen.getByRole('button', { name: zh['center.action.test'] }))
    await waitFor(() => expect(container.querySelector('[data-probe-result="last"]')).not.toBeNull())
    expect(requestSpy.mock.calls.map(call => call[0])).toEqual(['check', 'probe-receipt'])
    expect(requestSpy.mock.calls[1]![1]).toEqual({ sessionId: 'session-alpha', provider: 'zcode', model: modelId })
    expect(container.querySelector('[data-probe-result="last"]')?.textContent).toContain('GLM-5.3')
    expect(container.querySelector('[data-probe-stage="upstream"] dd')?.textContent).toBe(zh['center.probe.upstreamUnconfirmed'])
  })

  it('describes ZCode as a standalone zcode-cli extracted from the 4.0.0 installer with adapter and login requirements', () => {
    for (const dictionary of [zh, en]) {
      expect(dictionary['center.engine.zcode.intro']).toContain('acp-extension-zcode')
      expect(dictionary['center.engine.zcode.intro']).toContain('zcode login')
      expect(dictionary['center.engine.zcode.intro']).toContain('4.0.0')
      expect(dictionary['center.engine.zcode.intro']).toContain('zcode-cli')
      expect(dictionary['center.engine.zcode.intro']).toContain('0.18.0')
      expect(dictionary['center.engine.zcode.feature.3']).toContain('Apache-2.0')
      expect(dictionary['center.engine.zcode.limit.1']).toContain('0.91.0')
      expect(dictionary['center.engine.zcode.limit.1']).toContain('zcode-cli')
      expect(dictionary['center.engine.zcode.limit.1']).not.toMatch(/Requires ZCode Desktop|需要 ZCode Desktop/u)
    }
    expect(zh['center.engine.zcode.limit.1']).toContain('无需安装桌面程序或 TUI')
    expect(en['center.engine.zcode.limit.1']).toMatch(/no desktop app or TUI installation is needed/iu)
    expect(zh['center.engine.zcode.summary']).toContain('zcode-cli')
    expect(en['center.engine.zcode.summary']).toContain('zcode-cli')
    expect(zh['center.engine.zcode.intro']).not.toMatch(/尚未接入|仅介绍/u)
    expect(en['center.engine.zcode.intro']).not.toMatch(/not integrated yet|only provides an introduction|no .*runtime row/iu)
  })

  it('describes OpenCode as integrated and points unauthenticated users at opencode auth login', () => {
    for (const dictionary of [zh, en]) {
      expect(dictionary['center.engine.opencode.intro']).toContain('opencode auth login')
      expect(dictionary['center.engine.opencode.limit.1']).toContain('opencode auth login')
    }
    expect(zh['center.engine.opencode.intro']).not.toMatch(/没有它的运行行|只提供介绍/u)
    expect(en['center.engine.opencode.intro']).not.toMatch(/no runtime row|only provides an introduction/iu)
    expect(zh['center.action.installHint']).toBeTruthy()
  })

  it('calls only the check diagnostic after an explicit click and renders its four fields', async () => {
    const rows = checkRows()
    const request = vi.fn(async (_method: string, _data?: unknown, _signal?: AbortSignal) => rows)
    const { value, install, update, openPackage, openPage, closePage } = makeProps('claude-code', { request })
    const { container } = render(<EngineCenter {...value} />)
    expect(request).not.toHaveBeenCalled()
    expect(screen.queryByText('已安装')).toBeNull()
    fireEvent.click(screen.getByRole('button', { name: zh['center.action.detect'] }))
    await waitFor(() => expect(container.querySelector('[data-check-row="installed"]')).not.toBeNull())
    expect(request).toHaveBeenCalledTimes(1)
    const call = request.mock.calls[0]!
    expect(call[0]).toBe('check')
    expect(call[1]).toBeUndefined()
    expect(call[2]).toBeInstanceOf(AbortSignal)
    expect(request.mock.calls.map(item => item[0])).toEqual(['check'])
    for (const [field, value] of [
      ['installed', '已安装'], ['auth', '已登录'],
      ['network', '地址可达 (HTTP 200)'], ['models', '已配置 claude-fable-5-2'],
    ] as const) {
      const row = container.querySelector(`[data-check-row="${field}"]`)
      expect(row?.textContent).toContain(value)
    }
    expect(container.querySelector('[data-status="checked"]')).not.toBeNull()
    expect(container.querySelector('[data-checked-at]')?.textContent).toMatch(/^检测时间：\d{2}:\d{2}:\d{2}$/u)
    expect(screen.queryByText(/实测成功|模型已回复|probeModel/u)).toBeNull()
    for (const spy of [install, update, openPackage, openPage, closePage]) expect(spy).not.toHaveBeenCalled()
    fireEvent.click(screen.getByRole('button', { name: zh['center.action.detect'] }))
    await waitFor(() => expect(request).toHaveBeenCalledTimes(2))
    expect(request.mock.calls.map(item => item[0])).toEqual(['check', 'check'])
  })

  it('updates the list card status after a successful per-engine check', async () => {
    const request = vi.fn(async () => checkRows())
    const { value } = makeProps('claude-code', { request })
    const view = render(<EngineCenter {...value} />)
    fireEvent.click(screen.getByRole('button', { name: zh['center.action.detect'] }))
    await waitFor(() => expect(view.container.querySelector('[data-status="checked"]')).not.toBeNull())
    view.rerender(<EngineCenter {...value} page={undefined} />)
    const card = view.container.querySelector('[data-engine-id="claude-code"]')
    expect(card?.textContent).toContain(zh['center.status.checked'])
    expect(screen.getByRole('button', { name: '查看 Codex 介绍' }).textContent).toContain(zh['center.status.unchecked'])
  })

  it('reports a missing diagnostic row without fabricating installed or model success', async () => {
    const request = vi.fn(async () => [checkRows()[0]!])
    const { value } = makeProps('claude-code', { request })
    const { container } = render(<EngineCenter {...value} />)
    fireEvent.click(screen.getByRole('button', { name: zh['center.action.detect'] }))
    await waitFor(() => expect(screen.getByText(zh['center.detect.missing'])).toBeTruthy())
    expect(container.querySelector('[data-check-row]')).toBeNull()
    expect(container.querySelector('[data-status="missing"]')).not.toBeNull()
    expect(container.querySelector('[data-checked-at]')).not.toBeNull()
    expect(request).toHaveBeenCalledTimes(1)
  })

  it('shows an error, releases loading, and allows a retry with a new check', async () => {
    const request = vi.fn(async () => { throw new Error('diagnostic-down') })
    const { value } = makeProps('codex', { request })
    const { container } = render(<EngineCenter {...value} />)
    fireEvent.click(screen.getByRole('button', { name: zh['center.action.detect'] }))
    await waitFor(() => expect(screen.getByRole('alert').textContent).toContain('diagnostic-down'))
    expect(screen.queryByRole('button', { name: zh['center.detect.cancel'] })).toBeNull()
    expect((screen.getByRole('button', { name: zh['center.action.detect'] }) as HTMLButtonElement).disabled).toBe(false)
    expect(screen.getByRole('alert').textContent).toBe(zh['center.detect.error'].replace('{message}', 'diagnostic-down'))
    expect(container.querySelector('[data-status="error"]')).not.toBeNull()
    expect(container.querySelector('[data-checked-at]')).not.toBeNull()
    fireEvent.click(screen.getByRole('button', { name: zh['center.action.detect'] }))
    await waitFor(() => expect(request).toHaveBeenCalledTimes(2))
  })

  it('cancels an in-flight check immediately and ignores a late result', async () => {
    let resolveCheck: (rows: CheckRow[]) => void = () => {}
    let receivedSignal: AbortSignal | undefined
    const request = vi.fn((_method: string, _data?: unknown, signal?: AbortSignal) => {
      receivedSignal = signal
      return new Promise<CheckRow[]>(resolve => { resolveCheck = resolve })
    })
    const { value } = makeProps('claude-code', { request })
    const { container } = render(<EngineCenter {...value} />)
    fireEvent.click(screen.getByRole('button', { name: zh['center.action.detect'] }))
    await waitFor(() => expect(screen.getByRole('button', { name: zh['center.detect.cancel'] })).toBeTruthy())
    expect(screen.getByText(zh['center.detect.checking'])).toBeTruthy()
    expect(receivedSignal).toBeInstanceOf(AbortSignal)
    fireEvent.click(screen.getByRole('button', { name: zh['center.detect.cancel'] }))
    expect(receivedSignal?.aborted).toBe(true)
    expect(screen.getByText(zh['center.detect.cancelled'])).toBeTruthy()
    expect(screen.queryByRole('button', { name: zh['center.detect.cancel'] })).toBeNull()
    expect((screen.getByRole('button', { name: zh['center.action.detect'] }) as HTMLButtonElement).disabled).toBe(false)
    expect(container.querySelector('[data-checked-at]')).not.toBeNull()
    resolveCheck(checkRows())
    await Promise.resolve()
    await Promise.resolve()
    expect(screen.queryByText('已安装')).toBeNull()
    expect(screen.getByText(zh['center.detect.cancelled'])).toBeTruthy()
  })

  it('disables detection with a reason when the Host exposes no diagnostic request', () => {
    const { value } = makeProps('codex', { request: undefined })
    render(<EngineCenter {...value} />)
    expect((screen.getByRole('button', { name: zh['center.action.detect'] }) as HTMLButtonElement).disabled).toBe(true)
    expect(screen.getByText(zh['center.detect.unsupported'])).toBeTruthy()
    expect((screen.getByRole('button', { name: zh['center.action.test'] }) as HTMLButtonElement).disabled).toBe(true)
    expect(screen.getByText(zh['center.action.testUnsupported'])).toBeTruthy()
    expect(screen.queryByLabelText(zh['center.probe.session'])).toBeNull()
  })

  it('provides complete bilingual copy for every engine and renders every detail page', () => {
    for (const dictionary of [zh, en]) {
      const t = makeTranslate(dictionary)
      for (const id of ENGINE_CENTER_IDS) {
        const fields = [
          'summary', 'intro', 'feature.1', 'feature.2', 'feature.3',
          'scenario.1', 'scenario.2', 'capability.1', 'capability.2', 'limit.1', 'limit.2',
        ] as const
        for (const field of fields) {
          const key = engineCenterCopyKey(id, field)
          const text = t(key)
          expect(text.trim(), `${id} ${field}`).not.toBe('')
          expect(text, `${id} ${field}`).not.toBe(key)
        }
      }
      for (const key of [
        'center.detect.notRun', 'center.detect.checking', 'center.detect.cancel',
        'center.detect.checkedAt', 'center.detect.cancelled', 'center.detect.error',
        'center.detect.missing', 'center.detect.catalog', 'center.detect.unsupported',
        'center.action.configureHint', 'center.action.configureCatalog', 'center.action.configureUnsupported',
        'center.action.testHint', 'center.action.testStates', 'center.action.testCatalog', 'center.action.testUnsupported',
        'center.probe.session', 'center.probe.engine', 'center.probe.target',
        'center.probe.sessionPlaceholder', 'center.probe.targetPlaceholder', 'center.probe.noSessions',
        'center.probe.needSession', 'center.probe.sessionUnavailable', 'center.probe.noTarget',
        'center.probe.running', 'center.probe.cancel', 'center.probe.cancelled', 'center.probe.error', 'center.probe.attempt',
        'center.probe.last', 'center.probe.context', 'center.probe.accepted', 'center.probe.completed',
        'center.probe.upstream', 'center.probe.yes', 'center.probe.no', 'center.probe.upstreamConfirmed',
        'center.probe.upstreamUnconfirmed', 'center.probe.upstreamUnverified',
      ] as const) {
        const text = t(key)
        expect(text.trim(), key).not.toBe('')
        expect(text, key).not.toBe(key)
      }
    }
    for (const entry of ENGINE_CENTER_ENTRIES) {
      const { value } = makeProps(entry.id)
      render(<EngineCenter {...value} />)
      expect(screen.getByRole('heading', { level: 2, name: entry.name })).toBeTruthy()
      expect(screen.getByText(zh['center.detailNote'])).toBeTruthy()
      cleanup()
    }
  })
})
