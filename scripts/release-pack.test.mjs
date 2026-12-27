import assert from 'node:assert/strict'
import test from 'node:test'
import { mkdtempSync, readdirSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { MEMBERS, PACKAGES, RELEASE_ENGINES, REPO, normalizeManifest, packRelease, validateManifest } from './release-pack.mjs'

const VERSION = '0.5.0-alpha.2'
const HOST_DSH_RANGE = '^0.4.0-rc.1'
const sourceManifest = id => JSON.parse(readFileSync(join(REPO, id, 'package.json'), 'utf8'))
const normalized = id => normalizeManifest(id, sourceManifest(id), VERSION)

test('normalizeManifest maps repository members and host packages separately', () => {
  const harness = normalized('harness')
  assert.equal(harness.version, VERSION)
  assert.deepEqual(harness.engines, RELEASE_ENGINES)
  assert.deepEqual(harness.dependencies, {
    '@modelcontextprotocol/node': '^2.0.0',
    '@modelcontextprotocol/server': '^2.2.0',
    'zod': '4.6.6',
  })
  assert.equal(harness.peerDependencies['@deepseek-ai/cordis'], '^4.2.0')
  assert.equal(harness.peerDependencies['@deepseek-ai/schemastery'], '^3.20.0')
  assert.equal(harness.peerDependencies['@deepseek-ai/dsh-brand'], HOST_DSH_RANGE)
  assert.equal(harness.peerDependencies['@deepseek-ai/dsh-system-prompt'], HOST_DSH_RANGE)
  assert.equal(harness.peerDependencies['@deepseek-ai/dsh-agent'], HOST_DSH_RANGE)
  assert.equal(Object.keys(harness.peerDependencies).length, 17)

  const acp = normalized('harness-engine-acp')
  assert.deepEqual(acp.dependencies, { '@agentclientprotocol/sdk': '1.4.0', 'zod': '4.6.6' })
  assert.equal(acp.peerDependencies['dsh-harness'], VERSION)
  assert.equal(acp.peerDependencies['@deepseek-ai/cordis'], '^4.2.0')
  assert.equal(acp.peerDependencies['@deepseek-ai/schemastery'], '^3.20.0')
  assert.equal(acp.peerDependencies['@deepseek-ai/dsh-error'], HOST_DSH_RANGE)

  for (const id of ['harness-engine-claude', 'harness-engine-codex', 'harness-engine-pi']) {
    const engine = normalized(id)
    assert.deepEqual(engine.dependencies, {})
    assert.equal(engine.peerDependencies['dsh-harness'], VERSION)
    assert.equal(engine.peerDependencies['@deepseek-ai/schemastery'], '^3.20.0')
    assert.equal(engine.peerDependencies['@deepseek-ai/cordis'], '^4.2.0')
    assert.equal(engine.peerDependencies['@deepseek-ai/dsh-error'], HOST_DSH_RANGE)
    if (id === 'harness-engine-codex') assert.equal(engine.peerDependencies['@deepseek-ai/dsh-sdk-protocol'], HOST_DSH_RANGE)
  }

  for (const id of PACKAGES.filter(name => name !== 'harness-bundle')) {
    const manifest = normalized(id)
    for (const field of ['dependencies', 'peerDependencies']) {
      for (const [name, spec] of Object.entries(manifest[field])) {
        if (!name.startsWith('@deepseek-ai/')) continue
        assert.equal(field, 'peerDependencies', `${id}: ${name} 应只在 peers`)
        assert.ok(!spec.includes(VERSION), `${id}: ${name} 不得解析为仓库版本 (${spec})`)
        const expected = name === '@deepseek-ai/cordis' ? '^4.2.0' : name === '@deepseek-ai/schemastery' ? '^3.20.0' : HOST_DSH_RANGE
        assert.equal(spec, expected, `${id}: ${name} 宿主范围`)
      }
    }
    for (const key of ['scripts', 'devDependencies', 'private', 'peerDependenciesMeta']) assert.equal(Object.hasOwn(manifest, key), false)
    assert.ok(!JSON.stringify(manifest).includes('workspace:'))
  }
})

test('normalizeManifest emits relative member tarballs for the bundle', () => {
  const bundle = normalized('harness-bundle')
  assert.deepEqual(Object.keys(bundle.dependencies), MEMBERS)
  for (const name of MEMBERS) assert.equal(bundle.dependencies[name], `file:dsh-harness-release/${name}-${VERSION}.tgz`)
  assert.deepEqual(bundle.peerDependencies, {})
  assert.equal(bundle.version, VERSION)
  assert.deepEqual(bundle.engines, RELEASE_ENGINES)
})

test('normalizeManifest rejects unknown workspace dependencies instead of resolving them to the repo version', () => {
  const harness = sourceManifest('harness')
  assert.throws(
    () => normalizeManifest('harness', { ...harness, dependencies: { ...harness.dependencies, '@deepseek-ai/unknown-host': 'workspace:*' } }, VERSION),
    /未知 workspace 依赖/,
  )
  assert.throws(
    () => normalizeManifest('harness', { ...harness, dependencies: { ...harness.dependencies, 'left-pad': 'workspace:*' } }, VERSION),
    /未知 workspace 依赖/,
  )
  assert.throws(() => normalizeManifest('harness', { ...harness, engines: { node: '>=22', dsh: '^0.4.0' } }, VERSION), /engines/)
})

test('validateManifest rejects host packages resolved to the repository version', () => {
  const harness = normalized('harness')
  assert.throws(
    () => validateManifest('harness', { ...harness, dependencies: { ...harness.dependencies, '@deepseek-ai/schemastery': `^${VERSION}` } }, VERSION),
    /不得留在 dependencies/,
  )
  assert.throws(
    () => validateManifest('harness', { ...harness, peerDependencies: { ...harness.peerDependencies, '@deepseek-ai/schemastery': `^${VERSION}` } }, VERSION),
    /应为 \^3\.20\.0/,
  )
  assert.throws(
    () => validateManifest('harness', { ...harness, peerDependencies: { ...harness.peerDependencies, 'dsh-harness': `workspace:*` } }, VERSION),
    /workspace 协议/, 
  )
})

test('packRelease writes six deterministic, normalized tarballs', () => {
  const root = mkdtempSync(join(tmpdir(), 'dsh-release-pack-test-'))
  try {
    const first = packRelease({ repo: REPO, outDir: join(root, 'first') })
    const second = packRelease({ repo: REPO, outDir: join(root, 'second') })
    assert.equal(first.version, VERSION)
    assert.equal(first.assets.length, 6)
    const expectedNames = MEMBERS.concat('dsh-harness-bundle').map(name => `${name}-${VERSION}.tgz`).sort()
    assert.deepEqual(first.assets.map(asset => asset.assetName).sort(), expectedNames)
    assert.deepEqual(readdirSync(join(root, 'first')).sort(), expectedNames)
    assert.deepEqual(readdirSync(join(root, 'second')).sort(), expectedNames)
    for (let index = 0; index < first.assets.length; index += 1) {
      const asset = first.assets[index]
      assert.equal(asset.size, second.assets[index].size, asset.assetName)
      assert.equal(asset.sha256, second.assets[index].sha256, `${asset.assetName} 两次打包应字节一致`)
      assert.match(asset.sha256, /^[0-9a-f]{64}$/u)
      validateManifest(asset.id, {
        name: asset.packageName,
        version: asset.version,
        engines: asset.engines,
        dependencies: asset.dependencies,
        peerDependencies: asset.peerDependencies,
      }, VERSION)
      if (asset.id === 'harness-bundle') {
        assert.deepEqual(asset.peerDependencies, {})
      } else {
        for (const name of Object.keys(asset.peerDependencies)) if (name.startsWith('@deepseek-ai/')) assert.ok(!asset.peerDependencies[name].includes(VERSION))
      }
    }
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})
