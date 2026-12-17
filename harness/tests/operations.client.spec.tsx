// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { afterEach, expect, it, vi } from 'vitest'
import { Operations } from '../src/client/Operations.tsx'
import operationsSource from '../src/client/Operations.tsx?raw'
import { en, zh } from '../src/client/locales.ts'
import type { EngineView, RunSnapshot } from '../src/preferences.ts'

afterEach(cleanup)

const engines: EngineView[] = ['alpha', 'beta'].map(id => ({
  id, name: id, provider: id, model: 'small', models: [{ provider: id, id: 'small', name: '小模型' }],
  preferences: { id, models: [] },
}))

const idle: RunSnapshot = { tasks: [], metrics: [], current: null, isCustom: false, selected: 'alpha' }

function mount(action: string, sessionId: string | null = 'chat') {
  const aborted = vi.fn()
  const request = vi.fn(async (method: string, _payload?: unknown, signal?: AbortSignal) => {
    if (method !== action) return null
    return new Promise((_resolve, reject) => signal!.addEventListener('abort', () => {
      aborted()
      reject(signal!.reason)
    }, { once: true }))
  })
  const refresh = vi.fn()
  const view = render(<Operations request={request} current={engines[0]} engines={engines} sessionId={sessionId ?? undefined}
    providers={[]} snapshot={idle} refresh={refresh} />)
  return { ...view, aborted, request, refresh }
}

it('never fetches overview or diagnostics on its own', async () => {
  const { request } = mount('probe')
  await Promise.resolve()
  expect(request).not.toHaveBeenCalled()
})

it('ignores a non-cancellable mutation that completes after unmount', async () => {
  let finish!: (value: unknown) => void
  const request = vi.fn((method: string) => method === 'fallback'
    ? new Promise(resolve => { finish = resolve })
    : Promise.resolve(null))
  const refresh = vi.fn()
  const view = render(<Operations request={request} current={engines[0]} engines={engines} sessionId="chat"
    providers={[]} snapshot={idle} refresh={refresh} />)
  fireEvent.click(screen.getByText('带历史切换模型与故障恢复'))
  const target = screen.getByLabelText('目标模型') as HTMLSelectElement
  fireEvent.change(target, { target: { value: target.options[1]!.value } })
  fireEvent.click(screen.getByText('设为备用'))
  expect(request).toHaveBeenCalledWith('fallback', { id: 'alpha', value: { provider: 'alpha', model: 'small' } })
  view.unmount()
  finish(null)
  await new Promise(resolve => setTimeout(resolve, 0))
  expect(refresh).not.toHaveBeenCalled()
})

it('cancels a probe and keeps the history fork target separate', async () => {
  const { aborted, request } = mount('probe')
  fireEvent.click(screen.getByText('带历史切换模型与故障恢复'))
  const target = screen.getByLabelText('目标模型') as HTMLSelectElement
  const value = target.options[1]!.value
  fireEvent.change(target, { target: { value } })
  fireEvent.click(screen.getByText('实测模型', { selector: 'summary' }))
  const probe = screen.getByLabelText('实测模型') as HTMLSelectElement
  fireEvent.change(probe, { target: { value: probe.options[2]!.value } })
  fireEvent.click(screen.getByText('发送测试短句'))
  expect(request).toHaveBeenCalledWith('probe', { sessionId: 'chat', provider: 'beta', model: 'small' }, expect.any(AbortSignal))
  fireEvent.click(await screen.findByText('取消实测'))
  await screen.findByText('已取消。')
  expect(aborted).toHaveBeenCalledOnce()
  expect(target.value).toBe(value)
  const fork = screen.getByText('带历史新建会话') as HTMLButtonElement
  await waitFor(() => expect(fork.disabled).toBe(false))
  fireEvent.click(fork)
  await waitFor(() => expect(request).toHaveBeenCalledWith('fork', { sessionId: 'chat', provider: 'alpha', model: 'small' }))
})

it('no longer renders the multi-model collaboration section or its actions', () => {
  const { request } = mount('probe')
  expect(screen.queryByText('多模型对比与协作')).toBeNull()
  expect(screen.queryByText('分工方式')).toBeNull()
  expect(screen.queryByText('协作任务')).toBeNull()
  expect(screen.queryByText('取消协作')).toBeNull()
  expect(request).not.toHaveBeenCalled()
})

it('keeps collaboration branches out of Operations source', () => {
  expect(operationsSource).not.toContain('collaborate')
  expect(operationsSource).not.toContain('多模型对比与协作')
  expect(operationsSource).not.toContain('协作任务')
})

it('points the operations hint at the new collaboration panel', () => {
  expect(zh['console.advanced.needSession']).toContain('多模型协作')
  expect(zh['console.advanced.needSession']).toContain('面板')
  expect(en['console.advanced.needSession']).toContain('panel')
  expect(zh['console.advanced.needSession']).not.toContain('多模型协作和带历史')
})

it('keeps session-scoped tools disabled until a target session is supplied', () => {
  const { request } = mount('probe', null)
  fireEvent.click(screen.getByText('带历史切换模型与故障恢复'))
  const target = screen.getByLabelText('目标模型') as HTMLSelectElement
  fireEvent.change(target, { target: { value: target.options[1]!.value } })
  expect((screen.getByText('带历史新建会话') as HTMLButtonElement).disabled).toBe(true)
  expect((screen.getByText('设为备用') as HTMLButtonElement).disabled).toBe(false)
  fireEvent.click(screen.getByText('实测模型', { selector: 'summary' }))
  const probe = screen.getByLabelText('实测模型') as HTMLSelectElement
  fireEvent.change(probe, { target: { value: probe.options[1]!.value } })
  expect((screen.getByText('发送测试短句') as HTMLButtonElement).disabled).toBe(true)
  expect(request).not.toHaveBeenCalled()
})

it('keeps provider display names as option values while using stable ids as keys', () => {
  const codex: EngineView = { ...engines[0]!, id: 'codex', name: 'Codex' }
  const providers = [
    { id: 'vendor-1', appType: 'codex' as const, engine: 'codex', name: 'Same vendor', current: false },
    { id: 'vendor-2', appType: 'codex' as const, engine: 'codex', name: 'Same vendor', current: true },
  ]
  render(<Operations request={vi.fn(async () => null)} current={codex} engines={[codex]} providers={providers}
    snapshot={idle} refresh={vi.fn()} sessionId="chat" />)
  const select = screen.getByLabelText(/Codex 新进程使用的供应商/u) as HTMLSelectElement
  expect([...select.options].map(option => [option.value, option.textContent])).toEqual([
    ['', '跟随 CC Switch'], ['Same vendor', 'Same vendor'], ['Same vendor', 'Same vendor'],
  ])
})
