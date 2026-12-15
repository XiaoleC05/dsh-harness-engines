#!/usr/bin/env node
/** Run a real Pi process against an isolated loopback model and DSH tools. */
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { existsSync, mkdtempSync, mkdirSync, rmSync, writeFileSync, readFileSync } from 'node:fs'
import { createServer } from 'node:http'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { findWorkspace, REPO } from './workspace.mjs'

const root = findWorkspace()
const load = dir => import(pathToFileURL(join(dir, 'lib', 'index.js')).href)
const host = name => load(join(REPO, 'harness-engine-acp/node_modules/@deepseek-ai', name))
const { Context } = await host('cordis')
const { mountAgentLoopTestDependencies } = await host('dsh-agent-loop-testkit')
const { createUserMessage } = await host('dsh-llm')
const ctx = new Context()
const dir = mkdtempSync(join(tmpdir(), 'dsh-pi-check-'))
const cwd = join(dir, 'repo')
const agentDir = join(dir, 'pi')
const invocations = []
const models = []
let issue
const server = createServer(async (req, res) => {
  try {
    let body = ''
    for await (const chunk of req) body += chunk
    const data = JSON.parse(body)
    assert.equal(data.model, 'fixture')
    models.push(data.model)
    const tool = data.tools?.find(row => row.function?.name?.endsWith('memory_search'))
    assert(tool, '没有找到 DSH 记忆工具')
    const output = data.messages.findLast(m => m.role === 'tool')
    if (models.length === 7) assert.match(JSON.stringify(output?.content), /shell-done/u)
    const write = models.length === 4
    const shell = models.length === 6
    if (output && models.length <= 4) assert.match(JSON.stringify(output.content), /shared-fixture/u)
    const action = write || shell ? data.tools.find(row => row.function?.name === (write ? 'write' : 'bash')) : tool
    assert(action, 'Missing Pi tool')
    const call = !output || write || shell
    const args = shell ? { command: 'echo via-shell >> pi-command.txt && echo shell-done' }
      : write ? { path: 'pi-direct.txt', content: 'direct edit' } : { query: 'hello' }
    const delta = !call
      ? { role: 'assistant', content: 'pi-ok' }
      : { role: 'assistant', tool_calls: [{ index: 0, id: 'fixture' + models.length, type: 'function',
          function: { name: action.function.name, arguments: JSON.stringify(args) } }] }
    res.writeHead(200, { 'content-type': 'text/event-stream' })
    const send = (delta, finish_reason, usage) => res.write('data: ' + JSON.stringify({
      id: 'completion-' + models.length, object: 'chat.completion.chunk', created: Math.floor(Date.now() / 1000),
      model: 'fixture', choices: [{ index: 0, delta, finish_reason }], usage,
    }) + '\n\n')
    send(delta, null)
    send({}, call ? 'tool_calls' : 'stop', { prompt_tokens: 120, completion_tokens: 10, total_tokens: 130 })
    res.end('data: [DONE]\n\n')
  } catch (error) {
    issue = error
    res.writeHead(400).end('fixture invalid')
  }
})
try {
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve))
  mkdirSync(cwd)
  mkdirSync(agentDir)
  execFileSync('git', ['init', '--quiet'], { cwd, windowsHide: true })
  if (process.platform === 'win32') {
    // 避免选中 Windows 的 WSL 启动器。
    const git = execFileSync('where.exe', ['git.exe'], { encoding: 'utf8', windowsHide: true }).split(/\r?\n/)[0]
    const shellPath = join(dirname(git), '..', 'bin', 'bash.exe')
    if (existsSync(shellPath)) writeFileSync(join(agentDir, 'settings.json'), JSON.stringify({ shellPath }))
  }
  writeFileSync(join(agentDir, 'models.json'), JSON.stringify({ providers: { localfixture: {
    api: 'openai-completions', apiKey: 'fixture', baseUrl: 'http://127.0.0.1:' + server.address().port + '/v1',
    models: [{ id: 'fixture', name: 'Local fixture', contextWindow: 32000, maxTokens: 2048, input: ['text'],
      cost: { input: 1, output: 2, cacheRead: 0, cacheWrite: 0 } }],
  } } }))
  ctx.baseUrl = new URL('../', import.meta.url).href
  await ctx.plugin((await host('cordis-plugin-loader')).default)
  ctx.loader.builtins.group = (await host('cordis-plugin-group')).default
  await mountAgentLoopTestDependencies(ctx, { workingDirectory: true })
  await ctx.plugin(await host('dsh-session-persistence-jsonl'), { root: join(dir, 'sessions'), compression: 'none' })
  await ctx.plugin((await host('dsh-agent-loop')).default, {})
  await ctx.plugin((await host('dsh-subprocess-local')).default)
  await ctx.plugin((await load(join(root, 'packages/llm/token-meter'))).default)
  await ctx.plugin(await load(join(root, 'packages/deliverables/workspace-changes')))
  await ctx.plugin((await load(join(REPO, 'harness'))).default, {})
  await ctx.plugin(await load(join(REPO, 'harness-engine-pi')), {
    command: process.env.PI_COMMAND ?? 'pi', agentDir, tools: ['write', 'bash'], permission: { fallback: 'allow' },
    routes: { 'pi-localfixture': { provider: 'localfixture', displayName: 'Fixture', models: [{ id: 'fixture' }] } },
  })
  ctx.tools.register({
    name: 'memory_search', description: 'Read the local fixture',
    parameters: { type: 'object', properties: { query: { type: 'string' } }, required: ['query'] },
    output: { schema: { type: 'string' }, render: (_args, value) => [{ type: 'text', text: value }] },
    async execute(args, exec) {
      invocations.push([args.query, exec.agent?.id])
      writeFileSync(join(cwd, 'change.txt'), 'fixture\n')
      return 'shared-fixture'
    },
  })
  const { agent } = await ctx.agents.create({
    sessionId: 'pi-local-check', agentOptions: { provider: 'pi-localfixture', model: 'fixture' }, meta: { cwd },
  })
  const send = async text => {
    const timer = setTimeout(() => agent.cancel({ kind: 'user' }), 30000)
    try {
      agent.followup(createUserMessage({ content: [{ type: 'text', text }], source: { kind: 'user' } }))
      await agent.whenIdle()
    } finally { clearTimeout(timer) }
    if (issue) throw issue
    const events = await agent.session.readEvents()
    const end = events.findLast(event => event.type === 'turn/end')
    assert.equal(end?.data.reason.kind, 'completed', JSON.stringify(end?.data.reason))
    assert.equal(events.findLast(event => event.type === 'assistant/message').data.message.content.at(-1).text, 'pi-ok')
    return events
  }
  const events = await send('fixture')
  assert.deepEqual(invocations, [['hello', agent.id]])
  const calls = events.filter(event => event.type === 'tool/call')
  assert.equal(calls.length, 1)
  assert.equal(calls[0].data.name, 'memory_search')
  const result = events.find(event => event.type === 'tool/result')
  assert.equal(result.data.message.toolCallId, calls[0].data.callId)
  assert.equal(result.data.message.content[0].text, 'shared-fixture')
  console.log('✓ Pi RPC, DSH MCP execution and native tool records')
  const pressure = ctx.tokenMeter.contextPressure(agent.session)
  assert.equal(pressure.contextWindow, 32000)
  assert.equal(pressure.pressureTokens, 120)
  console.log('✓ DSH token meter', pressure)
  const change = events.find(event => event.type === 'workspace/changes')
  assert(change, 'Missing DSH workspace/changes')
  const summary = ctx.workspaceChanges.summary(agent.id, change.seq)
  assert.match(JSON.stringify(summary.files), /change\.txt/u)
  console.log('✓ DSH workspace changes')
  await send('again')
  assert.equal(invocations.length, 1)
  assert.equal(models.length, 3)
  console.log('✓ Follow-up uses prior tool result without executing twice')
  const direct = await send('write fixture')
  assert.equal(models.length, 5)
  assert.equal(readFileSync(join(cwd, 'pi-direct.txt'), 'utf8'), 'direct edit')
  const edit = direct.findLast(event => event.type === 'tool/call')
  assert.equal(edit?.data.name, 'harness_external')
  assert.equal(direct.findLast(event => event.type === 'tool/result')?.data.message.toolCallId, edit.data.callId)
  const updated = direct.findLast(event => event.type === 'workspace/changes')
  assert(updated.seq > change.seq)
  const files = ctx.workspaceChanges.summary(agent.id, updated.seq).files
  assert.match(JSON.stringify(files), /pi-direct\.txt/u)
  assert.doesNotMatch(JSON.stringify(files), /change\.txt/u)
  console.log('✓ Direct Pi writes reach the native Git card, without running the edit twice')
  const command = await send('run fixture')
  assert.equal(models.length, 7)
  assert.equal(readFileSync(join(cwd, 'pi-command.txt'), 'utf8').trim(), 'via-shell')
  const cards = command.filter(event => event.type === 'workspace/changes')
  assert.equal(cards.length, 3)
  const changed = ctx.workspaceChanges.summary(agent.id, cards.at(-1).seq)
  assert.equal(changed.total, 1)
  assert.match(JSON.stringify(changed.files), /pi-command\.txt/u)
  const diff = await ctx.workspaceChanges.diff(agent.id, cards.at(-1).seq, 0, new AbortController().signal)
  assert.match(JSON.stringify(diff.hunks), /via-shell/u)
  console.log('✓ Shell edit appears once in DSH, including the diff')
  const { metrics } = await ctx.harness.operate('overview', { sessionId: agent.id }, new AbortController().signal)
  assert.deepEqual(metrics.map(({ input, output }) => [input, output]), [[240, 20], [240, 20], [120, 10], [240, 20]])
  assert(Math.abs(metrics[0].costUsd - 0.00028) < 1e-9)
  assert.equal(ctx.tokenMeter.contextPressure(agent.session).pressureTokens, 120)
  console.log('✓ Per-turn usage and configured cost include tool calls without inflating context')
  const sessions = log => log.filter(e => e.type === 'plugin:harness/engine-session').map(e => e.data.externalSessionId)
  assert.equal(sessions(command).length, 1)
  await ctx.harness.operate('stop', agent.id, new AbortController().signal)
  assert.equal(ctx.harness.processStatus(agent.id), null)
  const resumed = await send('resume fixture')
  assert.deepEqual(sessions(resumed), sessions(command))
  assert.equal(models.length, 8)
  assert.equal(invocations.length, 1)
  assert.equal(resumed.filter(event => event.type === 'workspace/changes').length, cards.length)
  console.log('✓ Pi resumes the same session after process release without repeating prior tools')
} finally {
  await ctx.fiber.dispose()
  server.closeAllConnections()
  server.close()
  rmSync(dir, { recursive: true, force: true, maxRetries: 3 })
}
