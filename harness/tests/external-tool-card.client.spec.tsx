// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from 'vitest'
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react'
import { makeTranslate } from '@deepseek-ai/dsh-client-test-runtime'
import type { Context } from '@deepseek-ai/cordis'
import { ExternalToolCard } from '../src/client/ExternalToolCard.tsx'
import {
  EXTERNAL_TOOL_KEY, EXTERNAL_TOOL_SLOT, registerExternalToolView,
} from '../src/client/register-tool-view.ts'
import { externalToolLocales } from '../src/client/tool-locales.ts'
import { EXTERNAL_RAW_TEXT_LIMIT } from '../src/client/external-tool-model.ts'

afterEach(() => {
  cleanup()
  vi.useRealTimers()
})

const zh = makeTranslate({ ...externalToolLocales.zh })
const en = makeTranslate({ ...externalToolLocales.en })

function resultBlock(
  args: Record<string, unknown> | string,
  detail: Record<string, unknown> | undefined,
  extra: Record<string, unknown> = {},
): Record<string, unknown> {
  const argsRaw = typeof args === 'string' ? args : JSON.stringify(args)
  return {
    kind: 'tool-result', seq: 2, time: 2200, callId: 'call-1', name: 'harness_external',
    call: { name: 'harness_external', argsRaw }, callTime: 1000,
    content: [{ type: 'text', text: '已完成' }], isError: false,
    ...(detail === undefined ? {} : { meta: { harnessExternal: { detail } } }),
    ...extra,
  }
}

function renderCard(phase: unknown, block: unknown, t: typeof zh | undefined = zh) {
  return render(<ExternalToolCard phase={phase} block={block} t={t} />)
}

function rowOf(container: HTMLElement): HTMLButtonElement {
  const row = container.querySelector<HTMLButtonElement>('[data-external-tool="harness_external"]')
  if (row === null) throw new Error('external tool row missing')
  return row
}

function expand(container: HTMLElement): HTMLButtonElement {
  const row = rowOf(container)
  fireEvent.click(row)
  return row
}

describe('ExternalToolCard', () => {
  it('renders an execute row compactly and expands into TerminalBlock with raw viewers', () => {
    const args = { action: '执行命令', kind: 'execute', tool: 'command_execution', input: { command: 'npm test', cwd: '/repo' } }
    const detail = {
      name: 'command_execution', input: { command: 'npm test', cwd: '/repo' },
      output: 'PASS 3 tests', rawOutput: { exitCode: 0, stdout: 'PASS 3 tests' }, exitCode: 0,
    }
    const { container } = renderCard('result', resultBlock(args, detail))
    const row = rowOf(container)
    expect(row.getAttribute('aria-expanded')).toBe('false')
    // The row shows tool facts only: no engine badge, no engine attribute.
    expect(row.querySelector('[data-engine-badge]')).toBeNull()
    expect(row.getAttribute('data-engine')).toBeNull()
    expect(row.textContent).not.toContain('Codex')
    expect(row.textContent).toContain('npm test')
    expect(row.textContent).toContain('已完成')
    expect(row.textContent).toContain('1.2s')
    expect(row.textContent).toContain('退出码 0')
    expect(container.querySelector('[data-terminal]')).toBeNull()

    expand(container)
    expect(row.getAttribute('aria-expanded')).toBe('true')
    const terminal = container.querySelector('[data-terminal]')
    expect(terminal).not.toBeNull()
    expect(terminal?.textContent).toContain('npm test')
    expect(terminal?.querySelector('[data-terminal-prompt]')?.textContent).toBe('repo')
    expect(terminal?.textContent).toContain('PASS 3 tests')
    expect(container.querySelector('[data-duration]')?.textContent).toContain('耗时 1.2s')
    expect(container.querySelector('[data-exit-code]')?.getAttribute('data-exit-code')).toBe('0')

    // Raw viewers exist after expansion and default open with real engine input/output.
    expect(screen.getByText('原始输入')).toBeTruthy()
    expect(screen.getByText('原始输出')).toBeTruthy()
    expect(container.querySelector('[data-raw-content="input"]')?.textContent).toContain('"command": "npm test"')
    expect(container.querySelector('[data-raw-content="output"]')?.textContent).toContain('"stdout": "PASS 3 tests"')

    // The raw viewer header toggles its own body.
    const rawInput = container.querySelector<HTMLElement>('[data-raw="input"]')
    const rawToggle = rawInput?.querySelector<HTMLButtonElement>('button')
    if (rawToggle === null || rawToggle === undefined) throw new Error('raw toggle missing')
    fireEvent.click(rawToggle)
    expect(container.querySelector('[data-raw-content="input"]')).toBeNull()
    fireEvent.click(rawToggle)
    expect(container.querySelector('[data-raw-content="input"]')).not.toBeNull()
  })

  it('renders a running execute card with TextShimmer, live duration, and cleans its timer up', () => {
    vi.useFakeTimers()
    vi.setSystemTime(2600)
    const block = {
      phase: 'start', name: 'harness_external', time: 1000,
      args: { action: '执行命令', kind: 'execute', tool: 'command_execution', input: { command: 'sleep 5' } },
    }
    const { container, unmount } = renderCard('start', block)
    const row = rowOf(container)
    expect(row.textContent).toContain('运行中')
    expect(row.textContent).toContain('耗时 1.6s')
    expect(row.querySelector('[data-summary]')?.textContent).toContain('sleep 5')

    act(() => { vi.advanceTimersByTime(1000) })
    expect(rowOf(container).textContent).toContain('耗时 2.6s')

    fireEvent.click(row)
    const terminal = container.querySelector('[data-terminal]')
    expect(terminal).not.toBeNull()
    expect(terminal?.hasAttribute('data-running')).toBe(true)
    expect(terminal?.textContent).toContain('sleep 5')

    unmount()
    expect(vi.getTimerCount()).toBe(0)
  })

  it('does not show a duration when no real timing is available', () => {
    const block = {
      phase: 'start', name: 'harness_external',
      args: { action: 'Run', kind: 'execute', tool: 'bash', input: { command: 'ls' } },
    }
    const { container } = renderCard('start', block)
    expect(rowOf(container).textContent).toContain('运行中')
    expect(container.querySelector('[data-duration]')).toBeNull()
  })

  it('renders an edit card with DiffBlock and diff totals, including a synthesized Write diff', () => {
    const input = { file_path: 'src/new.ts', content: 'export const a = 1\nexport const b = 2\n' }
    const args = { action: 'Write', kind: 'edit', tool: 'Write', input }
    const { container } = renderCard('result', resultBlock(args, { name: 'Write', input, output: 'Wrote 2 lines' }))
    const row = rowOf(container)
    expect(row.textContent).toContain('Write')
    expect(container.querySelector('[data-external-card]')?.getAttribute('data-variant')).toBe('edit')
    expect(row.textContent).toContain('src/new.ts')
    expect(row.textContent).toContain('已完成')
    expect(container.querySelector('[data-diff-stat]')?.textContent).toContain('+2')
    expect(container.querySelector('[data-diff]')).toBeNull()

    expand(container)
    const diff = container.querySelector('[data-diff]')
    expect(diff).not.toBeNull()
    expect(diff?.textContent).toContain('src/new.ts')
    expect(diff?.textContent).toContain('export const a = 1')
    expect(diff?.textContent).toContain('export const b = 2')
    expect(container.querySelector('[data-raw-content="input"]')?.textContent).toContain('"file_path": "src/new.ts"')
    expect(container.querySelector('[data-raw-content="output"]')?.textContent).toBe('Wrote 2 lines')
  })

  it('renders diagnostics diffs from final detail in DiffBlock', () => {
    const args = { action: 'Apply patch', kind: 'edit', tool: 'apply_patch', input: { patch: '***' } }
    const detail = {
      name: 'apply_patch', input: { patch: '***' }, output: 'patched',
      diffs: [
        { path: 'src/a.ts', oldText: 'const a = 1', newText: 'const a = 2' },
        { path: 'src/b.ts', oldText: null, newText: 'export const b = 3' },
      ],
    }
    const { container } = renderCard('result', resultBlock(args, detail))
    expect(container.querySelector('[data-diff-stat]')?.textContent).toContain('+2')
    expect(container.querySelector('[data-diff-stat]')?.textContent).toContain('-1')
    expand(container)
    const diff = container.querySelector('[data-diff]')
    expect(diff?.textContent).toContain('src/a.ts')
    expect(diff?.textContent).toContain('src/b.ts')
    expect(diff?.textContent).toContain('const a = 2')
    expect(diff?.textContent).toContain('export const b = 3')
  })

  it('renders an edit kind without diff data honestly', () => {
    const args = { action: 'Edit', kind: 'edit', tool: 'Edit', input: { file_path: 'src/a.ts' } }
    const { container } = renderCard('result', resultBlock(args, { name: 'Edit', input: { file_path: 'src/a.ts' }, output: 'Edited without diff' }))
    expand(container)
    expect(container.querySelector('[data-diff]')).toBeNull()
    expect(container.querySelector('[data-edit-empty]')?.textContent).toBe('没有可显示的差异')
    expect(container.querySelector('[data-variant-body="edit"]')?.textContent).toContain('Edited without diff')
  })

  it('renders a legacy read record with numbered lines from content and no meta', () => {
    // Pre-removal record: the embedded engine id survives only in the raw input body.
    const args = { action: 'Read file', engine: 'codex', kind: 'read' }
    const block = resultBlock(args, undefined, {
      content: [{ type: 'text', text: '   7→alpha\n   8→beta\n' }], meta: undefined,
    })
    const { container } = renderCard('result', block)
    const row = rowOf(container)
    expect(row.querySelector('[data-engine-badge]')).toBeNull()
    expect(row.textContent).not.toContain('Codex')
    expect(row.textContent).toContain('Read file')
    expect(row.textContent).toContain('已完成')
    expand(container)
    const read = container.querySelector('[data-read]')
    expect(read).not.toBeNull()
    expect(read?.textContent).toContain('alpha')
    expect(read?.textContent).toContain('beta')
    // Existing 7/8 prefixes are preserved, not renumbered from 1.
    expect(read?.textContent).toContain('7')
    expect(read?.textContent).toContain('8')
    expect(container.querySelector('[data-raw-content="input"]')?.textContent).toContain('"engine": "codex"')
    expect(container.querySelector('[data-raw-content="output"]')?.textContent).toContain('7→alpha')
  })

  it('renders a read card with path metadata and 1-based line numbers for plain text', () => {
    const input = { file_path: 'src/plain.ts' }
    const args = { action: 'Read', kind: 'edit', tool: 'Read', input }
    const { container } = renderCard('result', resultBlock(args, { name: 'Read', input, output: 'first line\nsecond line\n' }))
    const row = rowOf(container)
    expect(row.textContent).toContain('Read')
    expect(container.querySelector('[data-external-card]')?.getAttribute('data-variant')).toBe('read')
    expect(row.textContent).toContain('src/plain.ts')
    expand(container)
    const read = container.querySelector('[data-read]')
    expect(read).not.toBeNull()
    expect(read?.textContent).toContain('first line')
    expect(read?.textContent).toContain('second line')
    expect(read?.textContent).toContain('1')
    expect(read?.textContent).toContain('2')
    expect(container.querySelector('[data-variant-body="read"]')?.textContent).toContain('src/plain.ts')
  })

  it('renders search results with the native SearchBlock and pattern/path metadata', () => {
    const input = { pattern: 'needle', path: 'src' }
    const args = { action: 'Grep', kind: 'search', tool: 'Grep', input }
    const detail = { name: 'Grep', input, output: 'src/a.ts:12:const needle = 1\nsrc/b.ts:3:needle()' }
    const { container } = renderCard('result', resultBlock(args, detail))
    const row = rowOf(container)
    expect(row.textContent).toContain('Grep')
    expect(container.querySelector('[data-external-card]')?.getAttribute('data-variant')).toBe('search')
    expect(row.textContent).toContain('needle')
    expand(container)
    const search = container.querySelector('[data-search="matches"]')
    expect(search).not.toBeNull()
    expect(search?.textContent).toContain('src/a.ts')
    expect(search?.textContent).toContain('src/b.ts')
    const body = container.querySelector('[data-variant-body="search"]')
    expect(body?.textContent).toContain('匹配模式')
    expect(body?.textContent).toContain('needle')
    expect(body?.textContent).toContain('src')
    expect(container.querySelector('[data-raw-content="output"]')?.textContent).toContain('src/a.ts:12:const needle = 1')
  })

  it('renders glob paths in SearchBlock and falls back to output text for unstructured search output', () => {
    const globInput = { pattern: '**/*.ts' }
    const globArgs = { action: 'Glob', kind: 'search', tool: 'Glob', input: globInput }
    const first = renderCard('result', resultBlock(globArgs, { name: 'Glob', input: globInput, output: 'src/a.ts\nsrc/b.ts' }))
    expand(first.container)
    expect(first.container.querySelector('[data-search="paths"]')?.textContent).toContain('src/b.ts')
    cleanup()

    const grepArgs = { action: 'Grep', kind: 'search', tool: 'Grep', input: { pattern: 'missing' } }
    const second = renderCard('result', resultBlock(grepArgs, { name: 'Grep', input: { pattern: 'missing' }, output: 'No matches found' }))
    expand(second.container)
    expect(second.container.querySelector('[data-search]')).toBeNull()
    expect(second.container.querySelector('[data-output-text]')?.textContent).toBe('No matches found')
  })

  it('renders a web card with safe url link, query, and output text', () => {
    const input = { url: 'https://example.com/docs', query: 'dsh' }
    const args = { action: 'WebFetch', kind: 'web', tool: 'WebFetch', input }
    const detail = { name: 'WebFetch', input, output: 'Docs body text', rawOutput: { title: 'Example Docs' } }
    const { container } = renderCard('result', resultBlock(args, detail))
    const row = rowOf(container)
    expect(row.textContent).toContain('WebFetch')
    expect(container.querySelector('[data-external-card]')?.getAttribute('data-variant')).toBe('web')
    expect(row.textContent).toContain('https://example.com/docs')
    expand(container)
    const card = container.querySelector('[data-web-card]')
    expect(card).not.toBeNull()
    const link = card?.querySelector<HTMLAnchorElement>('a')
    expect(link?.getAttribute('href')).toBe('https://example.com/docs')
    expect(link?.getAttribute('target')).toBe('_blank')
    expect(link?.getAttribute('rel')).toContain('noopener')
    expect(card?.textContent).toContain('Example Docs')
    expect(card?.textContent).toContain('dsh')
    expect(card?.querySelector('[data-web-output]')?.textContent).toBe('Docs body text')
  })

  it('does not link non-http web urls and reports missing web content honestly', () => {
    const input = { url: 'javascript:alert(1)', query: 'x' }
    const args = { action: 'WebFetch', kind: 'web', tool: 'WebFetch', input }
    const { container } = renderCard('result', resultBlock(args, { name: 'WebFetch', input }))
    expand(container)
    const card = container.querySelector('[data-web-card]')
    expect(card?.querySelector('a')).toBeNull()
    expect(card?.textContent).toContain('javascript:alert(1)')
    expect(card?.querySelector('[data-web-empty]')?.textContent).toBe('没有返回正文')
    expect(container.querySelector('[data-raw-empty="output"]')?.textContent).toBe('无输出')
  })

  it('renders generic tools as structured key/value input with output summary', () => {
    const input = { target: 'mars', depth: 3, flags: ['a', 'b'] }
    const args = { action: '量子操作', kind: 'other', tool: 'quantum_flux', input }
    const detail = { name: 'quantum_flux', input, output: 'fluxed', description: 'Flux the target' }
    const { container } = renderCard('result', resultBlock(args, detail))
    const row = rowOf(container)
    expect(row.textContent).toContain('量子操作')
    expect(container.querySelector('[data-external-card]')?.getAttribute('data-variant')).toBe('generic')
    expect(row.textContent).toContain('已完成')
    expand(container)
    const body = container.querySelector('[data-generic-body]')
    expect(body).not.toBeNull()
    expect(body?.textContent).toContain('target')
    expect(body?.textContent).toContain('mars')
    expect(body?.textContent).toContain('depth')
    expect(body?.textContent).toContain('3')
    expect(body?.textContent).toContain('flags')
    expect(body?.querySelector('[data-output-text]')?.textContent).toBe('fluxed')
    expect(container.querySelector('[data-raw-content="input"]')?.textContent).toContain('"target": "mars"')
    expect(container.querySelector('[data-raw-content="output"]')?.textContent).toBe('fluxed')
  })

  it('shows a failed state with error summary, alert banner, and exit code', () => {
    const input = { command: 'npm test' }
    const args = { action: '执行命令', kind: 'execute', tool: 'command_execution', input }
    const detail = {
      name: 'command_execution', input, output: 'FAIL test/unit.spec.ts\nAssertionError', exitCode: 1,
      error: 'Command failed with exit code 1',
    }
    const { container } = renderCard('result', resultBlock(args, detail, { isError: true }))
    const row = rowOf(container)
    expect(row.textContent).toContain('失败')
    expect(row.textContent).toContain('Command failed with exit code 1')
    expect(row.textContent).toContain('退出码 1')
    expect(row.querySelector('[data-summary]')?.textContent).toContain('Command failed with exit code 1')
    expect(container.querySelector('[data-error-summary]')).toBeNull()
    expand(container)
    expect(container.querySelector('[data-error-summary]')?.textContent).toContain('Command failed with exit code 1')
    expect(screen.getByRole('alert').textContent).toContain('错误')
    const terminal = container.querySelector('[data-terminal]')
    expect(terminal).not.toBeNull()
    expect(terminal?.textContent).toContain('npm test')
    expect(terminal?.textContent).toContain('FAIL test/unit.spec.ts')
    expect(container.querySelector('[data-raw-content="output"]')?.textContent).toContain('AssertionError')
  })

  it('never presents a failed edit attempt as an applied diff with line totals', () => {
    const input = { file_path: 'src/a.ts', old_string: 'expected old', new_string: 'replacement' }
    const args = { action: 'Edit', kind: 'edit', tool: 'Edit', input }
    const { container } = renderCard('result', resultBlock(args, { name: 'Edit', input, error: 'String to replace not found' }, {
      isError: true, content: [{ type: 'text', text: 'String to replace not found' }],
    }))
    const row = rowOf(container)
    expect(row.textContent).toContain('失败')
    expect(row.textContent).toContain('String to replace not found')
    expect(container.querySelector('[data-diff-stat]')).toBeNull()
    expand(container)
    expect(container.querySelector('[data-diff]')).toBeNull()
    expect(container.querySelector('[data-edit-empty]')).not.toBeNull()
    expect(container.querySelector('[data-raw-content="input"]')?.textContent).toContain('expected old')
  })

  it('degrades minimal legacy and missing records without crashing', () => {
    const legacy = renderCard('result', {
      kind: 'tool-result', time: 3000, callTime: 1000, name: 'harness_external',
      call: { name: 'harness_external', argsRaw: JSON.stringify({ action: 'Old step', engine: 'mystery-engine', kind: 'other' }) },
      content: [{ type: 'text', text: 'legacy output' }], isError: false,
    })
    const row = rowOf(legacy.container)
    // Legacy embedded engine ids stay out of the row; only the expanded raw body keeps them.
    expect(row.querySelector('[data-engine-badge]')).toBeNull()
    expect(row.getAttribute('data-engine')).toBeNull()
    expect(row.textContent).not.toContain('mystery-engine')
    expect(row.textContent).toContain('Old step')
    expect(row.textContent).toContain('已完成')
    expand(legacy.container)
    const body = legacy.container.querySelector('[data-generic-body]')
    expect(body?.textContent).toContain('action')
    expect(body?.textContent).toContain('Old step')
    expect(body?.textContent).toContain('mystery-engine')
    expect(body?.textContent).toContain('legacy output')
    cleanup()

    const empty = renderCard('preparing', undefined)
    const emptyRow = rowOf(empty.container)
    expect(emptyRow.querySelector('[data-engine-badge]')).toBeNull()
    expect(emptyRow.textContent).toContain('待处理')
    expect(empty.container.querySelector('[data-duration]')).toBeNull()
    expand(empty.container)
    expect(empty.container.querySelector('[data-raw-empty="input"]')?.textContent).toBe('无输入')
    expect(empty.container.querySelector('[data-raw-empty="output"]')?.textContent).toBe('无输出')
    expect(empty.container.querySelector('[data-generic-empty]')?.textContent).toBe('没有可显示的细节')
    expect(empty.container.querySelector('[data-generic-no-output]')?.textContent).toBe('无输出')
  })

  it('marks truncated raw text with a localized notice', () => {
    const longOutput = 'o'.repeat(EXTERNAL_RAW_TEXT_LIMIT + 200)
    const args = { action: 'Store', kind: 'other', tool: 'quantum_store', input: { payload: 'small' } }
    const { container } = renderCard('result', resultBlock(args, { name: 'quantum_store', input: { payload: 'small' }, output: longOutput }))
    expand(container)
    const rawOutput = container.querySelector('[data-raw="output"]')
    expect(rawOutput?.querySelector('[data-truncated-badge]')?.textContent).toBe('已截断')
    expect(rawOutput?.querySelector('[data-truncated-hint]')?.textContent).toContain('已截断')
    expect(rawOutput?.querySelector('[data-truncated-hint]')?.textContent).toContain(String(longOutput.length))
    expect(container.querySelector('[data-raw-content="output"]')?.textContent).toContain('[truncated ')
    expect(container.querySelector('[data-raw="input"] [data-truncated-badge]')).toBeNull()
    // Typed output stays complete; only the raw viewer is clipped.
    expect(container.querySelector('[data-output-text]')?.textContent).toBe(longOutput)
  })

  it('renders English copy through the host translate seat and zh copy when the seat is absent', () => {
    const args = { action: 'Run', kind: 'execute', tool: 'bash', input: { command: 'ls' } }
    const detail = { name: 'bash', input: { command: 'ls' }, output: 'a' }
    const english = renderCard('result', resultBlock(args, detail), en)
    expect(rowOf(english.container).textContent).toContain('Completed')
    expand(english.container)
    expect(english.container.querySelector('[data-raw="input"]')?.textContent).toContain('Raw input')
    cleanup()

    const chinese = renderCard('result', resultBlock(args, detail), undefined)
    expect(rowOf(chinese.container).textContent).toContain('已完成')
    expand(chinese.container)
    expect(chinese.container.querySelector('[data-raw="output"]')?.textContent).toContain('原始输出')
  })
})

describe('externalToolLocales', () => {
  it('keeps zh and en complete, non-empty, and tool.-prefixed', () => {
    const zhKeys = Object.keys(externalToolLocales.zh).sort()
    const enKeys = Object.keys(externalToolLocales.en).sort()
    expect(enKeys).toEqual(zhKeys)
    expect(zhKeys.length).toBeGreaterThan(30)
    for (const key of zhKeys) {
      expect(key.startsWith('tool.')).toBe(true)
      expect((externalToolLocales.zh as Record<string, string>)[key]?.trim()).toBeTruthy()
      expect((externalToolLocales.en as Record<string, string>)[key]?.trim()).toBeTruthy()
    }
  })
})

describe('registerExternalToolView', () => {
  it('injects the host toolview slot, registers key harness_external, and passes the card', () => {
    const dispose = vi.fn()
    const register = vi.fn((_options: unknown, _component: unknown) => dispose)
    const inject = vi.fn((_name: string, run: () => unknown) => {
      run()
      return dispose
    })
    const ctx = { slots: { inject, register } } as unknown as Context
    registerExternalToolView(ctx)

    expect(EXTERNAL_TOOL_SLOT).toBe('tool.call.toolview')
    expect(EXTERNAL_TOOL_KEY).toBe('harness_external')
    expect(inject).toHaveBeenCalledTimes(1)
    expect(inject.mock.calls[0]?.[0]).toBe('tool.call.toolview')
    expect(register).toHaveBeenCalledTimes(1)
    const options = register.mock.calls[0]?.[0] as Record<string, unknown>
    expect(options).toEqual({ name: 'tool.call.toolview', key: 'harness_external', locale: 'harness' })
    expect(register.mock.calls[0]?.[1]).toBe(ExternalToolCard)
  })
})
