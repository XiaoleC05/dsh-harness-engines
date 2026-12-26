import { describe, expect, it } from 'vitest'
import {
  EXTERNAL_RAW_TEXT_LIMIT, classifyExternalTool, engineLabelFor, externalToolView, formatExternalDuration,
  type ExternalToolClassifyInput, type ExternalToolVariant,
} from '../src/client/external-tool-model.ts'

function resultBlock(
  args: Record<string, unknown> | string,
  detail: Record<string, unknown> | undefined,
  extra: Record<string, unknown> = {},
): Record<string, unknown> {
  const argsRaw = typeof args === 'string' ? args : JSON.stringify(args)
  return {
    kind: 'tool-result',
    seq: 2,
    time: 2200,
    callId: 'call-1',
    name: 'harness_external',
    call: { name: 'harness_external', argsRaw },
    callTime: 1000,
    content: [{ type: 'text', text: '已完成' }],
    isError: false,
    ...(detail === undefined ? {} : { meta: { harnessExternal: { detail } } }),
    ...extra,
  }
}

describe('classifyExternalTool', () => {
  const cases: ReadonlyArray<readonly [string, ExternalToolClassifyInput, ExternalToolVariant]> = [
    // execute
    ['kind execute', { kind: 'execute' }, 'execute'],
    ['bash', { name: 'Bash' }, 'execute'],
    ['command_execution', { name: 'command_execution' }, 'execute'],
    ['commandExecution', { name: 'commandExecution' }, 'execute'],
    ['mcp run_command', { name: 'mcp__shell__run_command' }, 'execute'],
    ['exec_command', { name: 'exec_command' }, 'execute'],
    ['pwsh', { name: 'Pwsh' }, 'execute'],
    ['terminal', { name: 'terminal' }, 'execute'],
    ['script', { name: 'run_script' }, 'execute'],
    // edit
    ['Edit', { name: 'Edit' }, 'edit'],
    ['Write', { name: 'Write' }, 'edit'],
    ['apply_patch', { name: 'apply_patch' }, 'edit'],
    ['fileChange', { name: 'fileChange' }, 'edit'],
    ['NotebookEdit', { name: 'NotebookEdit' }, 'edit'],
    ['mcp edit_file', { name: 'mcp__filesystem__edit_file' }, 'edit'],
    ['kind edit beats generic name', { name: 'vendor_mutator', kind: 'edit' }, 'edit'],
    ['diffs force edit', { name: 'custom_tool', hasDiffs: true }, 'edit'],
    ['diffs override read kind', { name: 'Read', kind: 'read', hasDiffs: true }, 'edit'],
    // read
    ['Read', { name: 'Read' }, 'read'],
    ['read_file', { name: 'read_file' }, 'read'],
    ['cat', { name: 'cat' }, 'read'],
    ['view', { name: 'view' }, 'read'],
    ['open_file', { name: 'open_file' }, 'read'],
    ['mcp read_file', { name: 'mcp__filesystem__read_file' }, 'read'],
    ['kind read', { name: 'vendor_inspector', kind: 'read' }, 'read'],
    // search
    ['Grep', { name: 'Grep' }, 'search'],
    ['Glob', { name: 'Glob' }, 'search'],
    ['grep_search', { name: 'grep_search' }, 'search'],
    ['search_code', { name: 'search_code' }, 'search'],
    ['ripgrep', { name: 'ripgrep' }, 'search'],
    ['find_files', { name: 'find_files' }, 'search'],
    ['kind search', { name: 'vendor_lookup', kind: 'search' }, 'search'],
    // web
    ['WebFetch', { name: 'WebFetch' }, 'web'],
    ['WebSearch', { name: 'WebSearch' }, 'web'],
    ['web_fetch', { name: 'web_fetch' }, 'web'],
    ['web_search', { name: 'web_search' }, 'web'],
    ['fetch', { name: 'fetch' }, 'web'],
    ['mcp fetch_url', { name: 'mcp__browser__fetch_url' }, 'web'],
    ['kind fetch', { name: 'vendor_net', kind: 'fetch' }, 'web'],
    ['kind web_search', { kind: 'web_search' }, 'web'],
    // generic
    ['unknown tool', { name: 'quantum_flux', kind: 'other', action: 'Quantum flux' }, 'generic'],
    ['unknown mcp tool', { name: 'mcp__vendor__quantum_flux', kind: 'mcp', action: 'quantum_flux' }, 'generic'],
    ['synthetic name only', { name: 'harness_external', action: '工具' }, 'generic'],
    ['todo write is not a file edit', { name: 'TodoWrite', action: 'TodoWrite' }, 'generic'],
    ['delete comment is not a file edit', { name: 'delete_comment', kind: 'other', action: 'Delete comment' }, 'generic'],
    ['action heuristic edit', { action: 'Edit src/app.ts' }, 'edit'],
    ['action heuristic execute', { action: 'Run command' }, 'execute'],
    ['action heuristic read', { action: 'Read src/app.ts' }, 'read'],
    ['action heuristic search', { action: 'Search files for needle' }, 'search'],
    ['action heuristic web', { action: 'Web search: DeepSeek' }, 'web'],
  ]
  for (const [label, input, expected] of cases) {
    it(label, () => {
      expect(classifyExternalTool(input)).toBe(expected)
    })
  }
})

describe('externalToolView', () => {
  it('merges synthetic arguments with final detail and prefers detail output', () => {
    const args = {
      action: '执行命令', engine: 'codex', kind: 'execute', tool: 'command_execution', engineName: 'Codex',
      input: { command: ['bash', '-lc', 'npm test'], cwd: '/repo' },
    }
    const detail = {
      name: 'command_execution',
      input: { command: ['bash', '-lc', 'npm test'], cwd: '/repo' },
      output: 'PASS 3 tests', rawOutput: { exitCode: 0, stdout: 'PASS 3 tests' }, exitCode: 0,
      description: 'Run tests',
    }
    const view = externalToolView('result', resultBlock(args, detail, { content: [{ type: 'text', text: 'stale content' }] }))
    expect(view.variant).toBe('execute')
    expect(view.toolName).toBe('command_execution')
    expect(view.engine).toBe('codex')
    expect(view.engineLabel).toBe('Codex')
    expect(view.command).toBe('bash -lc "npm test"')
    expect(view.cwd).toBe('/repo')
    expect(view.output).toBe('PASS 3 tests')
    expect(view.exitCode).toBe(0)
    expect(view.status).toBe('completed')
    expect(view.completed).toBe(true)
    expect(view.startedAt).toBe(1000)
    expect(view.finishedAt).toBe(2200)
    expect(view.durationMs).toBe(1200)
    expect(view.summary).toBe('bash -lc "npm test"')
    expect(view.rawInputText).toContain('"command"')
    expect(view.rawOutputText).toContain('"stdout"')
    expect(view.outputTruncated).toBe(false)
  })

  it('accepts result call.arguments as well as call.argsRaw', () => {
    const args = { action: 'List', engine: 'pi', kind: 'execute', tool: 'bash', input: { command: 'ls -la' } }
    const block = resultBlock(args, { name: 'bash', input: { command: 'ls -la' }, output: 'a\nb' })
    const call = block['call'] as Record<string, unknown>
    delete call['argsRaw']
    call['arguments'] = JSON.stringify(args)
    const view = externalToolView('result', block)
    expect(view.variant).toBe('execute')
    expect(view.command).toBe('ls -la')
    expect(view.engineLabel).toBe('Pi')
    // Raw input shows the engine's own input when detail.input is present, not the synthetic wrapper.
    expect(view.rawInputText).toContain('"command": "ls -la"')
    expect(view.rawInputText).not.toContain('harness_external')
  })

  it('falls back to result content when detail.output is absent and ignores placeholder-only content', () => {
    const args = { action: 'Read', engine: 'claude-code', kind: 'read', tool: 'Read' }
    const withText = externalToolView('result', resultBlock(args, { name: 'Read' }, {
      content: [{ type: 'text', text: 'alpha\nbeta' }, { type: 'image', data: 'ignored' }],
    }))
    expect(withText.output).toBe('alpha\nbeta')
    expect(withText.readLines).toEqual([{ number: 1, text: 'alpha' }, { number: 2, text: 'beta' }])
    expect(withText.variant).toBe('read')

    const stringContent = externalToolView('result', resultBlock(args, undefined, { content: 'plain body' }))
    expect(stringContent.output).toBe('plain body')

    const placeholder = externalToolView('result', resultBlock(args, undefined, { content: [{ type: 'text', text: '已完成' }] }))
    expect(placeholder.output).toBeUndefined()
    expect(placeholder.rawOutputText).toBeUndefined()
    expect(placeholder.status).toBe('completed')
  })

  it('never treats a JSON-string meta as output and still reads detail from it', () => {
    const args = { action: 'Run', engine: 'codex', kind: 'execute', tool: 'shell', input: { command: 'echo hi' } }
    const detail = { name: 'shell', input: { command: 'echo hi' }, output: 'hi' }
    const block = resultBlock(args, undefined, {
      meta: JSON.stringify({ harnessExternal: { detail } }),
      content: [{ type: 'text', text: '已完成' }],
    })
    const view = externalToolView('result', block)
    expect(view.variant).toBe('execute')
    expect(view.output).toBe('hi')
    expect(view.rawOutputText).toBe('hi')
    expect(view.rawOutputText).not.toContain('harnessExternal')

    const malformedMeta = externalToolView('result', resultBlock(args, undefined, {
      meta: '{"harnessExternal": ', content: [{ type: 'text', text: 'real text' }],
    }))
    expect(malformedMeta.output).toBe('real text')
    expect(malformedMeta.rawOutputText).toBe('real text')
  })

  it('survives non-JSON arguments in result and start phases', () => {
    const broken = externalToolView('result', resultBlock('{not json', undefined, { content: [{ type: 'text', text: 'still here' }] }))
    expect(broken.variant).toBe('generic')
    expect(broken.output).toBe('still here')
    expect(broken.rawInputText).toBe('{not json')
    expect(broken.engineLabel).toBeUndefined()
    expect(broken.status).toBe('completed')

    const partialStart = externalToolView('start', {
      phase: 'start', name: 'harness_external', argsRaw: '{"action":"Edit","engine":"codex"',
      args: { keys: () => ['action', 'engine'], value: (key: string) => key === 'action' ? 'Edit' : 'codex' },
      time: 5000,
    }, 5600)
    expect(partialStart.status).toBe('running')
    expect(partialStart.rawInputText).toContain('{"action":"Edit","engine":"codex"')
    expect(partialStart.durationMs).toBe(600)
    expect(partialStart.stage).toBe('start')
  })

  it('reads start-phase args from a PartialArguments-like reader, args.text, or an object', () => {
    const synthetic = { action: 'Run', engine: 'codex', kind: 'execute', tool: 'shell', input: { command: 'pwd' } }
    const readerLike = {
      keys: () => ['action', 'engine', 'kind', 'tool', 'input'],
      value: (key: string) => (synthetic as Record<string, unknown>)[key],
      text: () => undefined,
    }
    const fromReader = externalToolView('start', { phase: 'start', name: 'harness_external', args: readerLike, time: 100 })
    expect(fromReader.variant).toBe('execute')
    expect(fromReader.command).toBe('pwd')
    expect(fromReader.status).toBe('running')
    expect(fromReader.startedAt).toBe(100)
    expect(fromReader.durationMs).toBeUndefined()
    expect(fromReader.rawInputText).toContain('"command": "pwd"')

    const fromText = externalToolView('start', { phase: 'start', name: 'harness_external', args: { text: JSON.stringify(synthetic) }, time: 100 })
    expect(fromText.variant).toBe('execute')
    expect(fromText.command).toBe('pwd')

    const fromObject = externalToolView('start', { phase: 'start', name: 'harness_external', args: synthetic, time: 100 })
    expect(fromObject.command).toBe('pwd')
    expect(fromObject.engineLabel).toBe('Codex')
  })

  it('computes a live duration for a running call only when now is supplied', () => {
    const block = {
      phase: 'start', name: 'harness_external', time: 1000,
      args: { action: 'Run', engine: 'codex', kind: 'execute', tool: 'bash', input: { command: 'sleep 10' } },
    }
    const running = externalToolView('start', block, 1750)
    expect(running.status).toBe('running')
    expect(running.running).toBe(true)
    expect(running.durationMs).toBe(750)
    expect(running.startedAt).toBe(1000)
    expect(running.finishedAt).toBeUndefined()
    expect(running.now).toBe(1750)
    expect(externalToolView('start', block).durationMs).toBeUndefined()

    const pending = externalToolView('preparing', { phase: 'preparing', name: 'harness_external', time: 1000, args: { text: '' } }, 5000)
    expect(pending.status).toBe('pending')
    expect(pending.pending).toBe(true)
    expect(pending.durationMs).toBeUndefined()
    expect(pending.rawInputText).toBeUndefined()
  })

  it('classifies unknown tools as generic and keeps an honest, usable legacy record', () => {
    const legacy = externalToolView('result', {
      kind: 'tool-result', time: 2200, callTime: 1000, callId: 'old',
      name: 'harness_external', call: { name: 'harness_external', argsRaw: JSON.stringify({ action: 'Custom step', engine: 'mystery', kind: 'other' }) },
      content: [{ type: 'text', text: 'legacy output' }], isError: false,
    })
    expect(legacy.variant).toBe('generic')
    expect(legacy.engine).toBe('mystery')
    expect(legacy.engineLabel).toBe('mystery')
    expect(legacy.title).toBe('Custom step')
    expect(legacy.output).toBe('legacy output')
    expect(legacy.durationMs).toBe(1200)
    expect(legacy.inputRecord).toEqual({ action: 'Custom step', engine: 'mystery', kind: 'other' })
    expect(legacy.rawInputText).toContain('"action": "Custom step"')

    const record = externalToolView('result', resultBlock(
      { action: 'Tool', engine: 'mystery', kind: 'other' },
      { name: 'quantum_flux', input: { target: 'mars' }, output: 'done' },
    ))
    expect(record.variant).toBe('generic')
    expect(record.title).toBe('Tool')
    expect(record.inputRecord).toEqual({ target: 'mars' })
    expect(record.output).toBe('done')
  })

  it('does not throw on missing or malformed blocks', () => {
    for (const [phase, block] of [['result', undefined], ['start', null], ['preparing', {}], [undefined, 'oops']] as const) {
      const view = externalToolView(phase, block)
      expect(view.variant).toBe('generic')
      expect(view.status).toBe('pending')
      expect(view.error).toBeUndefined()
      expect(view.diffs).toEqual([])
    }
  })

  it('synthesizes a diff for Write content when detail.diffs is absent', () => {
    const input = { file_path: 'src/new.ts', content: 'export const a = 1\nexport const b = 2\n' }
    const args = { action: 'Write', engine: 'claude-code', kind: 'edit', tool: 'Write', input }
    const view = externalToolView('result', resultBlock(args, { name: 'Write', input, output: 'Wrote 2 lines' }))
    expect(view.variant).toBe('edit')
    expect(view.diffs).toEqual([{ path: 'src/new.ts', oldText: null, newText: 'export const a = 1\nexport const b = 2\n' }])
    expect(view.summary).toBe('src/new.ts')
    expect(view.path).toBe('src/new.ts')
  })

  it('synthesizes old/new diff for Edit input regardless of replace_all', () => {
    const input = { file_path: 'src/a.ts', old_string: 'const a = 1', new_string: 'const a = 2', replace_all: true }
    const args = { action: 'Edit', engine: 'claude-code', kind: 'edit', tool: 'Edit', input }
    const view = externalToolView('result', resultBlock(args, { name: 'Edit', input, output: 'Edited' }))
    expect(view.variant).toBe('edit')
    expect(view.diffs).toEqual([{ path: 'src/a.ts', oldText: 'const a = 1', newText: 'const a = 2' }])

    const detailWins = externalToolView('result', resultBlock(args, {
      name: 'Edit', input, output: 'Edited', diffs: [{ path: 'src/from-detail.ts', oldText: 'x', newText: 'y' }],
    }))
    expect(detailWins.diffs).toEqual([{ path: 'src/from-detail.ts', oldText: 'x', newText: 'y' }])
  })

  it('keeps structured diffs, locations and raw output from a successful final detail', () => {
    const args = { action: 'Apply patch', engine: 'acp', kind: 'edit', tool: 'apply_patch', input: { patch: '...' } }
    const detail = {
      name: 'apply_patch', input: { patch: '...' }, rawOutput: { applied: 1 },
      diffs: [{ path: 'a.ts', oldText: 'one', newText: 'two' }, { path: 'b.ts', oldText: null, newText: 'new' }],
      locations: [{ path: 'a.ts', line: 3 }],
    }
    const view = externalToolView('result', resultBlock(args, detail, { time: 3000 }))
    expect(view.engineLabel).toBe('ACP')
    expect(view.variant).toBe('edit')
    expect(view.diffs).toHaveLength(2)
    expect(view.diffs[1]).toEqual({ path: 'b.ts', oldText: null, newText: 'new' })
    expect(view.locations).toEqual([{ path: 'a.ts', line: 3 }])
    expect(view.status).toBe('completed')
    expect(view.output).toBeUndefined()
    expect(view.rawOutputText).toContain('"applied": 1')
    expect(view.rawOutputText).not.toContain('harnessExternal')
  })

  it('suppresses carried, request-derived and placeholder diffs when an edit fails', () => {
    const args = { action: 'Edit', engine: 'claude-code', kind: 'edit', tool: 'Edit', input: { file_path: 'src/a.ts', old_string: 'expected old', new_string: 'replacement' } }
    const attempt = { name: 'Edit', input: { file_path: 'src/a.ts', old_string: 'expected old', new_string: 'replacement' } }
    const failed = externalToolView('result', resultBlock(args, attempt, { isError: true, content: [{ type: 'text', text: 'String not found' }], time: 3000 }))
    expect(failed.status).toBe('failed')
    expect(failed.variant).toBe('edit')
    expect(failed.diffs).toEqual([])
    expect(failed.error).toBe('String not found')
    expect(failed.rawInputText).toContain('expected old')

    const carried = externalToolView('result', resultBlock(args, {
      name: 'Edit', input: { file_path: 'src/a.ts' }, diffs: [{ path: 'src/a.ts', oldText: 'old', newText: 'new' }], signal: 'SIGTERM', exitCode: 143, error: 'terminated',
    }, { isError: true, time: 3000 }))
    expect(carried.status).toBe('failed')
    expect(carried.diffs).toEqual([])
    expect(carried.signal).toBe('SIGTERM')
    expect(carried.exitCode).toBe(143)
    expect(carried.error).toBe('terminated')

    const placeholder = externalToolView('result', {
      kind: 'tool-result', time: 2200, callId: 'call-1', call: { name: 'harness_external', argsRaw: JSON.stringify(args) },
      content: [{ type: 'text', text: '执行失败' }], isError: false,
    })
    expect(placeholder.status).toBe('failed')
    expect(placeholder.diffs).toEqual([])
  })

  it('uses the first output line as error when a failed result has no detail error', () => {
    const args = { action: 'Run', engine: 'codex', kind: 'execute', tool: 'shell', input: { command: 'false' } }
    const view = externalToolView('result', resultBlock(args, { name: 'shell', input: { command: 'false' }, exitCode: 1 }, {
      isError: true, content: [{ type: 'text', text: 'Command failed: exit 1\nmore stack' }],
    }))
    expect(view.status).toBe('failed')
    expect(view.failed).toBe(true)
    expect(view.error).toBe('Command failed: exit 1')
    expect(view.output).toBe('Command failed: exit 1\nmore stack')
  })

  it('extracts read lines, existing line numbers, and search results from output', () => {
    const readArgs = { action: 'Read', engine: 'codex', kind: 'read', tool: 'Read' }
    const numbered = externalToolView('result', resultBlock(readArgs, { name: 'Read' }, {
      content: [{ type: 'text', text: '   7→const a = 1\n   8→const b = 2\n' }],
    }))
    expect(numbered.variant).toBe('read')
    expect(numbered.readLines).toEqual([{ number: 7, text: 'const a = 1' }, { number: 8, text: 'const b = 2' }])
    expect(numbered.readTotalLines).toBeUndefined()

    const windowed = externalToolView('result', resultBlock(readArgs, {
      name: 'Read', output: '   7→const a = 1\n   8→const b = 2',
      rawOutput: { type: 'text', file: { filePath: 'src/a.ts', numLines: 2, startLine: 7, endLine: 8, totalLines: 120 } },
    }))
    expect(windowed.readLines).toEqual([{ number: 7, text: 'const a = 1' }, { number: 8, text: 'const b = 2' }])
    expect(windowed.readTotalLines).toBe(120)

    const colon = externalToolView('result', resultBlock(readArgs, { name: 'Read', output: '10: | const x = 1\n11: | const y = 2' }))
    expect(colon.readLines).toEqual([{ number: 10, text: '| const x = 1' }, { number: 11, text: '| const y = 2' }])

    const grepArgs = { action: 'Grep', engine: 'claude-code', kind: 'search', tool: 'Grep', input: { pattern: 'needle', path: 'src' } }
    const grep = externalToolView('result', resultBlock(grepArgs, {
      name: 'Grep', input: { pattern: 'needle', path: 'src' },
      output: 'C:\\repo\\src\\a.ts:12:const needle = 1\nsrc/b.ts:3:5:needle()\nsrc/a.ts:20:return needle',
    }))
    expect(grep.variant).toBe('search')
    expect(grep.pattern).toBe('needle')
    expect(grep.path).toBe('src')
    expect(grep.search?.kind).toBe('matches')
    expect(grep.search?.total).toBe(3)
    expect(grep.search?.files.map(file => file.path)).toEqual(['C:\\repo\\src\\a.ts', 'src/b.ts', 'src/a.ts'])
    expect(grep.search?.files[0]?.matches).toEqual([{ lineNumber: 12, line: 'const needle = 1' }])
    expect(grep.search?.files[2]?.matches).toEqual([{ lineNumber: 20, line: 'return needle' }])
    expect(grep.search?.text).toContain('src/b.ts:3:5:needle()')

    const glob = externalToolView('result', resultBlock(
      { action: 'Glob', engine: 'claude-code', kind: 'search', tool: 'Glob', input: { pattern: '**/*.ts' } },
      { name: 'Glob', input: { pattern: '**/*.ts' }, output: 'src/a.ts\nsrc/b.ts\n' },
    ))
    expect(glob.variant).toBe('search')
    expect(glob.search?.kind).toBe('paths')
    expect(glob.search?.paths).toEqual(['src/a.ts', 'src/b.ts'])

    const prose = externalToolView('result', resultBlock(grepArgs, { name: 'Grep', input: { pattern: 'x' }, output: 'No matches found' }))
    expect(prose.search).toBeUndefined()
    expect(prose.output).toBe('No matches found')
  })

  it('extracts web url, query, title and fallback url from output', () => {
    const fetchArgs = { action: 'WebFetch', engine: 'claude-code', kind: 'web', tool: 'WebFetch', input: { url: 'https://example.com/docs', prompt: 'summarize' } }
    const fetched = externalToolView('result', resultBlock(fetchArgs, {
      name: 'WebFetch', input: { url: 'https://example.com/docs', prompt: 'summarize' },
      output: 'Docs body', rawOutput: { title: 'Example Docs', finalUrl: 'https://example.com/docs/final' },
    }))
    expect(fetched.variant).toBe('web')
    expect(fetched.url).toBe('https://example.com/docs')
    expect(fetched.webTitle).toBe('Example Docs')
    expect(fetched.summary).toBe('https://example.com/docs')
    expect(fetched.output).toBe('Docs body')

    const searchArgs = { action: 'WebSearch', engine: 'claude-code', kind: 'web_search', tool: 'WebSearch', input: { query: 'deepseek harness' } }
    const searched = externalToolView('result', resultBlock(searchArgs, {
      name: 'WebSearch', input: { query: 'deepseek harness' }, output: 'See https://example.com/result for details',
    }))
    expect(searched.variant).toBe('web')
    expect(searched.query).toBe('deepseek harness')
    expect(searched.url).toBe('https://example.com/result')
    expect(searched.summary).toBe('https://example.com/result')
  })

  it('clips raw input/output with a marker while keeping full typed output usable', () => {
    const longInput = 'i'.repeat(EXTERNAL_RAW_TEXT_LIMIT + 500)
    const longOutput = 'o'.repeat(EXTERNAL_RAW_TEXT_LIMIT + 1200)
    const args = { action: 'Store', engine: 'pi', kind: 'other', tool: 'quantum_store', input: { payload: longInput } }
    const view = externalToolView('result', resultBlock(args, { name: 'quantum_store', input: { payload: longInput }, output: longOutput }))
    expect(view.variant).toBe('generic')
    expect(view.inputTruncated).toBe(true)
    expect(view.outputTruncated).toBe(true)
    expect(view.inputLength).toBeGreaterThan(EXTERNAL_RAW_TEXT_LIMIT)
    expect(view.outputLength).toBe(longOutput.length)
    expect(view.rawInputText?.length).toBeLessThan(longInput.length)
    expect(view.rawOutputText?.length).toBeLessThan(longOutput.length)
    expect(view.rawInputText).toContain('[truncated ')
    expect(view.rawOutputText).toContain('[truncated ')
    expect(view.output).toBe(longOutput)
    expect(view.output?.length).toBe(longOutput.length)

    const short = externalToolView('result', resultBlock(args, { name: 'quantum_store', input: { payload: 'tiny' }, output: 'ok' }))
    expect(short.inputTruncated).toBe(false)
    expect(short.outputTruncated).toBe(false)
  })

  it('normalizes engine labels and durations', () => {
    expect(engineLabelFor('claude-code', undefined)).toBe('Claude Code')
    expect(engineLabelFor('claude', undefined)).toBe('Claude Code')
    expect(engineLabelFor('codex', undefined)).toBe('Codex')
    expect(engineLabelFor('acp', undefined)).toBe('ACP')
    expect(engineLabelFor('pi', undefined)).toBe('Pi')
    expect(engineLabelFor('gemini', undefined)).toBe('gemini')
    expect(engineLabelFor('codex', 'My Codex')).toBe('My Codex')
    expect(engineLabelFor(undefined, undefined)).toBeUndefined()
    expect(formatExternalDuration(850)).toBe('850ms')
    expect(formatExternalDuration(1200)).toBe('1.2s')
    expect(formatExternalDuration(90_000)).toBe('1m 30s')
    expect(formatExternalDuration(0)).toBe('0ms')
  })
})
