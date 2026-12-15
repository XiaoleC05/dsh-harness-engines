#!/usr/bin/env node
/**
 * Production-form check of engine image input.
 *
 * Use built host and engine modules with local CLI fixtures. No provider login is needed.
 * Usage: node scripts/verify-image-input.mjs [acp|claude|codex|text-only...]
 */
import { existsSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'

import { REPO, selectPackages } from './workspace.mjs'

const kinds = selectPackages(['acp', 'claude', 'codex', 'text-only'], process.argv.slice(2))
const HOST_MODULES = join(REPO, 'harness-engine-acp', 'node_modules', '@deepseek-ai')
const PNG = new Uint8Array([0x89, 0x50, 0x4e, 0x47])

/** Import one host package from its built entry, through the junction the engines already use. */
async function host(name) {
  const packageDir = realpathSync(join(HOST_MODULES, name))
  return import(pathToFileURL(join(packageDir, 'lib', 'index.js')).href)
}

/** Import one engine plugin from its built entry. */
function engine(pkg) {
  return import(pathToFileURL(join(REPO, pkg, 'lib', 'index.js')).href)
}

const { Context } = await host('cordis')
const Loader = (await host('cordis-plugin-loader')).default
const Group = (await host('cordis-plugin-group')).default
const { mountAgentLoopTestDependencies } = await host('dsh-agent-loop-testkit')
const JsonlSessionPersistence = await host('dsh-session-persistence-jsonl')
const AgentLoop = (await host('dsh-agent-loop')).default
const AgentPresets = (await host('dsh-agent-preset-registry')).default
const LocalSubprocessRuntime = (await host('dsh-subprocess-local')).default
const { brandString } = await host('dsh-brand')
const { createUserMessage } = await host('dsh-llm')
const HarnessService = (await engine('harness')).default

const directories = []
const contexts = new Set()
function directory(prefix) {
  const path = mkdtempSync(join(tmpdir(), prefix))
  directories.push(path)
  return path
}

function imageBlock() {
  return {
    type: 'image',
    attachment: {
      attachmentId: brandString('sha256:0123456789abcdef'),
      mediaType: 'image/png',
      bytes: PNG.length,
      width: 2,
      height: 2,
      name: 'shot.png',
    },
  }
}

function texts(agent) {
  return agent.session.deriveMessages()
    .filter(message => message.role === 'assistant')
    .map(message => message.content.flatMap(block => block.type === 'text' ? [block.text] : []).join(''))
}

async function lastTurnEnd(agent) {
  return (await agent.session.readEvents()).filter(event => event.type === 'turn/end').at(-1)?.data
}

async function rig(plugin, config, statePrefix) {
  const state = directory(statePrefix)
  const sessions = directory(`${statePrefix}sessions-`)
  const workspace = directory(`${statePrefix}workspace-`)
  const ctx = new Context()
  contexts.add(ctx)
  ctx.baseUrl = new URL('../', import.meta.url).href
  await ctx.plugin(Loader)
  ctx.loader.builtins.group = Group
  await mountAgentLoopTestDependencies(ctx)
  await ctx.plugin(JsonlSessionPersistence, { root: sessions, compression: 'none' })
  await ctx.plugin(AgentLoop, {})
  await ctx.plugin(AgentPresets, { default: 'harness-mock' })
  await ctx.plugin({
    inject: ['agentPresets'],
    async* apply(child) { yield await child.agentPresets.register({ id: 'harness-mock', plugins: [] }) },
  })
  await ctx.plugin(LocalSubprocessRuntime)
  const original = join(state, 'original.png')
  writeFileSync(original, 'original version')
  ctx.provide('attachments', {
    imageHostPath: () => original,
    readImageRequest: ref => Promise.resolve({ data: PNG, mediaType: ref.mediaType, width: ref.width, height: ref.height }),
  })
  await ctx.plugin(HarnessService, {})
  await ctx.plugin(plugin, { ...config, routes: { mock: { ...config.routes.mock, env: { ...config.routes.mock.env, MOCK_STATE_DIR: state } } } })
  return {
    ctx,
    state,
    create: id => ctx.agents.create({
      sessionId: brandString(id),
      agentOptions: { provider: 'mock', model: config.routes.mock.models[0].id },
      meta: { cwd: workspace, agentPreset: 'harness-mock' },
      setup: async agentCtx => { await ctx.agentPresets.mount(agentCtx, 'harness-mock') },
    }),
  }
}

async function send(agent, content) {
  agent.followup(createUserMessage({ content, source: { kind: 'user' } }))
  await agent.whenIdle()
}

const checks = []
function check(name, ok, detail = '') {
  checks.push({ name, ok })
  process.stdout.write(`${ok ? '  ✓' : '  ✗'} ${name}${detail.length > 0 ? ` — ${detail}` : ''}\n`)
}

const MODELS = [{ id: 'm1', name: 'Mock', inputModalities: ['text', 'image'] }]
const TEXT_ONLY = [{ id: 'm1', name: 'Mock' }]

async function verify(kind, agentImages = true) {
  const name = kind === 'text-only' ? 'claude' : kind
  const pkg = `harness-engine-${name}`
  const mock = join(REPO, pkg, 'tests', name === 'acp' ? 'mock-acp-agent.ts' : `mock-${name}.ts`)
  const models = kind === 'text-only' ? TEXT_ONLY : [...MODELS, { ...MODELS[0], id: 'm2', name: 'Second' }]
  const env = name === 'acp' && agentImages ? { MOCK_IMAGES: '1' } : {}
  const { ctx, state, create } = await rig(await engine(pkg), {
    engine: name,
    displayName: name,
    preset: 'harness-mock',
    command: process.execPath,
    args: [mock],
    ...name === 'acp' ? { configOptions: { model: 'model' } } : {},
    routes: { mock: { displayName: name, env, models } },
  }, `dsh-verify-${kind}-`)
  process.stdout.write(`\n${kind}${agentImages ? '' : ' (no image capability)'}\n`)
  const declared = await ctx.llm.resolveModelInfo('mock', 'm1')
  check('model declares the configured input types',
    declared.inputModalities?.join() === (kind === 'text-only' ? 'text' : 'text,image'))
  const { agent } = await create(`${kind}-image`)
  await send(agent, [{ type: 'text', text: 'before' }, imageBlock(), { type: 'text', text: 'after' }])
  const answer = texts(agent).at(-1) ?? ''
  check('turn completed', (await lastTurnEnd(agent))?.reason?.kind === 'completed', answer.trim())
  const file = join(state, 'input.json')
  if (kind === 'text-only' || !agentImages) {
    check('sends a placeholder in place of the image', /before.*image omitted.*after/.test(answer) && !existsSync(file))
  } else {
    const blocks = existsSync(file) ? JSON.parse(readFileSync(file, 'utf8')) : []
    const input = name === 'acp' && blocks.length === 4 && blocks[0]?.type === 'text'
      && blocks[0]?.text?.includes('Execution environment') ? blocks.slice(1) : blocks
    const image = input[1]
    const type = name === 'codex' ? 'localImage' : 'image'
    check('preserves input order', input.length === 3 && input[0].text === 'before' && image?.type === type && input[2].text === 'after')
    check('sends the requested image bytes', (image?.source?.data ?? image?.data) === Buffer.from(PNG).toString('base64'))
    if (name === 'codex') {
      check('cleans up staged images and keeps the original', !!image?.path && !existsSync(image.path) && existsSync(join(state, 'original.png')))
    } else {
      check('sends the image media type', (image?.source?.media_type ?? image?.mimeType) === 'image/png')
    }
  }
  if (kind === 'codex') {
    const boundary = (await agent.session.readEvents()).findLast(event => event.type === 'turn/end')
    const data = await agent.session.data.fork(brandString('codex-fork'), {
      at: boundary.seq, meta: { cwd: agent.session.header.cwd, agentPreset: 'harness-mock' },
    })
    const { agent: child } = await ctx.agents.createFromData(data, {
      mode: 'create', agentOptions: { provider: 'mock', model: 'm1' },
      setup: async childCtx => { await ctx.agentPresets.mount(childCtx, 'harness-mock') },
    })
    child.model.select({ provider: 'mock', model: 'm2' })
    await send(child, [{ type: 'text', text: 'continue' }])
    const first = texts(child).at(-1) ?? ''
    check('fork transmits text history and one new message', first.includes('before') && first.includes('continue'), first.slice(-400))
    await send(child, [{ type: 'text', text: 'again' }])
    const second = texts(child).at(-1) ?? ''
    check('fork does not resend history', second.includes('again') && !second.includes('before'), second.slice(-400))
    const locked = (target, model) => {
      try { target.model.select({ provider: 'mock', model }) }
      catch (error) { return error.code === 'HARNESS_MODEL_LOCKED' }
      return false
    }
    check('parent and child have independent locks', locked(agent, 'm2') && locked(child, 'm1'))
    await send(agent, [{ type: 'text', text: 'parent' }])
    check('parent is still usable', texts(agent).at(-1)?.includes('parent'))
  }
  await ctx.fiber.dispose()
  contexts.delete(ctx)
}

try {
  for (const kind of kinds) {
    await verify(kind)
    if (kind === 'acp') await verify(kind, false)
  }
} finally {
  for (const ctx of contexts) await ctx.fiber.dispose()
  for (const path of directories) rmSync(path, { recursive: true, force: true })
}

const failed = checks.filter(entry => !entry.ok)
process.stdout.write(`\n${checks.length - failed.length}/${checks.length} 项通过\n`)
process.exitCode = failed.length === 0 ? 0 : 1
