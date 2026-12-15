// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { afterEach, expect, it, vi } from 'vitest'
import { Operations } from '../src/client/Operations.tsx'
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

it.each(['button', 'unmount'])('aborts a collaboration on %s', async how => {
  const { request, unmount, aborted } = mount('collaborate')
  fireEvent.click(screen.getByText('多模型对比与协作'))
  for (const box of screen.getAllByRole('checkbox')) fireEvent.click(box)
  fireEvent.change(screen.getByLabelText('协作任务'), { target: { value: '检查结果' } })
  fireEvent.click(screen.getByText('开始'))
  expect(request).toHaveBeenCalledWith('collaborate', {
    prompt: '检查结果', sessionId: 'chat', mode: 'compare',
    routes: [{ provider: 'alpha', model: 'small' }, { provider: 'beta', model: 'small' }],
  }, expect.any(AbortSignal))
  if (how === 'unmount') unmount()
  else {
    fireEvent.click(screen.getByText('取消协作'))
    await screen.findByText('已取消。')
    await waitFor(() => expect((screen.getByText('开始') as HTMLButtonElement).disabled).toBe(false))
  }
  expect(aborted).toHaveBeenCalledOnce()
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
  fireEvent.click(screen.getByText('多模型对比与协作'))
  for (const box of screen.getAllByRole('checkbox')) fireEvent.click(box)
  fireEvent.change(screen.getByLabelText('协作任务'), { target: { value: '检查结果' } })
  expect((screen.getByText('开始') as HTMLButtonElement).disabled).toBe(true)
  expect(request).not.toHaveBeenCalled()
})
