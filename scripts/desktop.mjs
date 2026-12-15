#!/usr/bin/env node
/** Package and install the existing hoisted desktop profile without running package scripts. */
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { createRequire } from 'node:module'
import { existsSync, realpathSync, readFileSync, lstatSync } from 'node:fs'
import { cp, mkdir, mkdtemp, rename, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { parseArgs } from 'node:util'
import { ENGINES, findWorkspace, REPO } from './workspace.mjs'

const { values: { profile: userProfile, pnpm, apply, check } } = parseArgs({ options: {
  profile: { type: 'string' }, pnpm: { type: 'string' }, apply: { type: 'boolean' }, check: { type: 'boolean' },
} })
if (!userProfile || (apply && !pnpm)) throw new Error('用法见 README。请指定 --profile，安装时还需指定 --pnpm 和 --apply。')
const profile = realpathSync(resolve(userProfile))
const modules = join(profile, 'node_modules')
const profileFile = join(profile, 'package.json')
const read = path => JSON.parse(readFileSync(path, 'utf8'))
const json = value => JSON.stringify(value, null, 2) + '\n'
const hash = path => createHash('sha256').update(readFileSync(path)).digest('hex')
const bundle = 'dsh-harness-bundle'
const manifest = read(profileFile)
assert(manifest.dsh?.profile?.bundles?.includes(bundle) && manifest.dependencies?.[bundle]?.startsWith('file:'),
  '此命令只升级已通过本地压缩包安装的 Harness 组合包')
assert.equal(realpathSync(modules), modules)
const entries = ['harness', ...ENGINES, 'harness-bundle']
const nameOf = id => 'dsh-' + id
const files = id => id === 'harness-bundle' ? ['cordis.patch.yml']
  : id === 'harness' ? ['lib/index.js', 'lib/client.js'] : ['lib/index.js']

function verify(base) {
  const dependencies = read(join(base, bundle, 'package.json')).dependencies
  for (const id of entries) {
    const dir = join(base, nameOf(id))
    if (id !== 'harness-bundle') assert(dependencies[nameOf(id)]?.startsWith('file:'), id)
    for (const file of files(id)) {
      const digest = hash(join(REPO, id, file))
      assert.equal(hash(join(dir, file)), digest, nameOf(id) + '/' + file + ' 与工作区不一致')
      console.log('✓', nameOf(id), file, digest.slice(0, 16))
    }
  }
}

if (check) {
  verify(modules)
  process.exit(0)
}
const hostRequire = createRequire(join(findWorkspace(), 'package.json'))
const { create } = hostRequire('tar')
const yaml = createRequire(profileFile)('yaml')
const original = new Map()
for (const file of ['package.json', 'pnpm-lock.yaml', 'node_modules/.pnpm/lock.yaml', 'node_modules/.modules.yaml']) {
  original.set(file, hash(join(profile, file)))
}
const changes = []
const store = apply ? resolve(profile, '../../plugin-packages') : tmpdir()
const release = await mkdtemp(join(store, 'dsh-engines-'))
const stage = await mkdtemp(join(apply ? dirname(profile) : tmpdir(), 'harness-check-'))
const stageModules = join(stage, 'node_modules')
const backup = join(release, 'backup')
const paths = {}
let installed = false
let rollbackFailed = false

async function pack(id) {
  const source = join(REPO, id)
  const pkg = read(join(source, 'package.json'))
  assert.equal(pkg.name, nameOf(id))
  const installed = join(modules, pkg.name)
  if (existsSync(installed)) assert(!lstatSync(installed).isSymbolicLink(), '请勿替换联接目录')
  const template = read(join(modules, id === 'harness-engine-pi' ? 'dsh-harness-engine-claude' : pkg.name, 'package.json'))
  pkg.engines = template.engines
  pkg.peerDependencies = template.peerDependencies
  pkg.dependencies = id === 'harness-bundle' ? { ...paths }
    : Object.fromEntries(Object.entries(pkg.dependencies).filter(([, v]) => !v.startsWith('workspace:')))
  if (id !== 'harness-bundle') assert.deepEqual(pkg.dependencies, template.dependencies)
  for (const key of ['scripts', 'devDependencies', 'private', 'peerDependenciesMeta']) delete pkg[key]
  const dir = join(stage, 'pack', pkg.name)
  await mkdir(dir, { recursive: true })
  await writeFile(join(dir, 'package.json'), json(pkg))
  const parts = ['lib', 'src', 'locale', 'cordis.patch.yml', 'README.md', 'README.zh.md', 'LICENSE', 'icon.svg']
    .filter(part => existsSync(join(source, part)))
  for (const part of parts) await cp(join(source, part), join(dir, part), {
    recursive: true, filter: file => part !== 'lib' || !/\.(?:map|tsbuildinfo)$/u.test(file),
  })
  const file = join(release, pkg.name + '-' + pkg.version + '.tgz')
  await create({ gzip: true, portable: true, cwd: dir, prefix: 'package', file }, ['package.json', ...parts])
  paths[pkg.name] = 'file:' + file.replaceAll('\\', '/')
}

// 只交换本插件的目录和 pnpm 元数据。
async function install() {
  manifest.dependencies[bundle] = paths[bundle]
  await writeFile(join(stage, 'package.json'), json(manifest))
  for (const file of ['pnpm-workspace.yaml', 'pnpm-lock.yaml', '.npmrc']) {
    if (existsSync(join(profile, file))) await cp(join(profile, file), join(stage, file))
  }
  execFileSync(process.execPath, [resolve(pnpm), 'install', '--offline', '--ignore-scripts', '--no-frozen-lockfile'], {
    cwd: stage, windowsHide: true, timeout: 120000, stdio: 'inherit',
  })
  verify(stageModules)
  const unrelated = dir => {
    const lock = yaml.parse(readFileSync(join(dir, 'pnpm-lock.yaml'), 'utf8'))
    const deps = lock.importers['.'].dependencies
    delete deps[bundle]
    for (const table of [lock.packages, lock.snapshots]) {
      for (const key of Object.keys(table)) if (entries.some(id => key.startsWith(nameOf(id) + '@'))) delete table[key]
    }
    return lock
  }
  assert.deepEqual(unrelated(stage), unrelated(profile), '其他插件的锁定版本发生了变化，已停止安装')
  const metaFile = 'node_modules/.modules.yaml'
  const meta = read(join(profile, metaFile))
  const fresh = read(join(stage, metaFile))
  for (const key of Object.keys(meta.hoistedLocations)) {
    if (entries.some(id => key.startsWith(nameOf(id) + '@'))) delete meta.hoistedLocations[key]
  }
  for (const [key, value] of Object.entries(fresh.hoistedLocations)) {
    if (entries.some(id => key.startsWith(nameOf(id) + '@'))) meta.hoistedLocations[key] = value
  }
  await writeFile(join(stage, metaFile), json(meta))
  for (const [file, digest] of original) assert.equal(hash(join(profile, file)), digest, file + ' 已变化')
  const selected = [...entries.map(id => join('node_modules', nameOf(id))), ...original.keys()]
  await mkdir(backup)
  for (const file of selected) {
    const dest = join(profile, file)
    const prior = join(backup, file)
    const from = join(stage, file)
    if (existsSync(dest)) {
      assert.equal(realpathSync(dest), dest)
      await mkdir(dirname(prior), { recursive: true })
      await rename(dest, prior)
      changes.push(() => rename(prior, dest))
    }
    await rename(from, dest)
    changes.push(() => rename(dest, from))
  }
  verify(modules)
  assert.equal(read(profileFile).dependencies[bundle], paths[bundle])
  console.log('桌面安装已核验，备份位于', backup)
}

try {
  for (const id of entries) await pack(id)
  verify(join(stage, 'pack'))
  if (apply) {
    await install()
    installed = true
  } else console.log('打包检查通过，未写入桌面。')
} catch (error) {
  for (const undo of changes.reverse()) {
    try { await undo() } catch (failure) { rollbackFailed = true; console.error(failure) }
  }
  if (rollbackFailed) console.error('保留现场', stage, backup)
  throw error
} finally {
  if (!rollbackFailed) {
    const options = { recursive: true, force: true, maxRetries: 3 }
    await Promise.all([rm(stage, options), ...(installed ? [] : [rm(release, options)])])
  }
}
