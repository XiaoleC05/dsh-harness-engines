#!/usr/bin/env node
/**
 * Pack the standalone GitHub Release tarball from the repository sources.
 *
 * Usage: node scripts/release-pack.mjs [--out <directory>]
 *
 * The command requires a clean main branch that matches origin/main. It derives
 * the release version from the six package manifests, normalizes workspace
 * dependencies for npm consumers, embeds the five member packages inside
 * dsh-harness-bundle as bundleDependencies, and writes one deterministic tarball.
 */
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { pathToFileURL } from 'node:url'
import { gunzipSync, gzipSync } from 'node:zlib'

export const REPO = resolve(import.meta.dirname, '..')
export const PACKAGES = ['harness-bundle', 'harness', 'harness-engine-acp', 'harness-engine-claude', 'harness-engine-codex', 'harness-engine-pi']
export const MEMBERS = ['dsh-harness', 'dsh-harness-engine-acp', 'dsh-harness-engine-claude', 'dsh-harness-engine-codex', 'dsh-harness-engine-pi']
export const RELEASE_ENGINES = Object.freeze({ node: '>=22', dsh: '^0.4.0-rc.1' })
export const HOST_RANGES = Object.freeze({
  '@deepseek-ai/cordis': '^4.2.0',
  '@deepseek-ai/schemastery': '^3.20.0',
})
const DSH_HOST_RANGE = '^0.4.0-rc.1'
const REMOVED_FIELDS = ['scripts', 'devDependencies', 'private', 'peerDependenciesMeta']
const PACKAGED_DOCS = ['cordis.patch.yml', 'README.md', 'README.zh.md', 'LICENSE', 'icon.svg']
const REQUIRED_DOCS = ['README.md', 'LICENSE']
const INTERNAL = new Set(MEMBERS)
const FIXED_MTIME = 0
const GZIP_OS_UNIX = 3

/** @param {string} name @returns {string | undefined} */
function hostRange(name) {
  if (name === '@deepseek-ai/cordis') return HOST_RANGES['@deepseek-ai/cordis']
  if (name === '@deepseek-ai/schemastery') return HOST_RANGES['@deepseek-ai/schemastery']
  if (name.startsWith('@deepseek-ai/dsh-')) return DSH_HOST_RANGE
  return undefined
}

/** @param {unknown} value @returns {value is Record<string, string>} */
function isStringMap(value) {
  return typeof value === 'object' && value !== null && !Array.isArray(value) && Object.values(value).every(entry => typeof entry === 'string')
}

/**
 * Normalize one package manifest for npm install from the Release assets.
 * Host DSH packages are peers with host-runtime ranges; only repository members
 * resolve to the release version. Host packages declared as workspace
 * dependencies move into peerDependencies so pnpm never fetches them from the
 * registry.
 * @param {string} id - repository package directory.
 * @param {Record<string, any>} source - raw package.json object.
 * @param {string} version - release version shared by all six packages.
 * @returns {Record<string, any>} normalized manifest.
 */
export function normalizeManifest(id, source, version) {
  if (!PACKAGES.includes(id)) throw new Error(`未知包目录: ${id}`)
  if (typeof version !== 'string' || version === '') throw new Error('缺少发布版本号')
  const pkg = structuredClone(source)
  if (pkg.name !== `dsh-${id}`) throw new Error(`${id}: 包名 ${pkg.name} 不匹配`)
  if (pkg.version !== version) throw new Error(`${id}: 版本 ${pkg.version} 与发布版本 ${version} 不一致`)
  assert.deepStrictEqual(pkg.engines, RELEASE_ENGINES, `${id}: 发布 engines 必须为 DSH 0.4.0-rc.1 / Node.js >=22`)
  for (const key of REMOVED_FIELDS) delete pkg[key]

  const resolveWorkspace = (field, name, spec) => {
    if (!['workspace:*', 'workspace:~', 'workspace:^'].includes(spec)) {
      throw new Error(`${id}.${field}.${name}: 不支持的 workspace 协议 ${spec}`)
    }
    if (INTERNAL.has(name)) return version
    const range = hostRange(name)
    if (range !== undefined) return range
    throw new Error(`${id}.${field}.${name}: 未知 workspace 依赖 ${spec}`)
  }

  if (id === 'harness-bundle') {
    const keys = pkg.dependencies === undefined ? [] : Object.keys(pkg.dependencies)
    assert.deepStrictEqual(keys, MEMBERS, 'harness-bundle 的成员依赖顺序与名称不符')
    pkg.dependencies = Object.fromEntries(MEMBERS.map(name => [name, version]))
    pkg.bundleDependencies = [...MEMBERS]
    pkg.peerDependencies = {}
  } else {
    if (pkg.dependencies !== undefined && !isStringMap(pkg.dependencies)) throw new Error(`${id}: dependencies 格式无效`)
    if (pkg.peerDependencies !== undefined && !isStringMap(pkg.peerDependencies)) throw new Error(`${id}: peerDependencies 格式无效`)
    const peers = { ...(pkg.peerDependencies ?? {}) }
    for (const [name, spec] of Object.entries(peers)) {
      if (spec.startsWith('workspace:')) peers[name] = resolveWorkspace('peerDependencies', name, spec)
    }
    const dependencies = {}
    const moved = []
    for (const [name, spec] of Object.entries(pkg.dependencies ?? {})) {
      if (!spec.startsWith('workspace:')) {
        dependencies[name] = spec
        continue
      }
      const resolved = resolveWorkspace('dependencies', name, spec)
      if (INTERNAL.has(name)) {
        dependencies[name] = resolved
        continue
      }
      if (Object.hasOwn(peers, name)) throw new Error(`${id}: ${name} 同时出现在 dependencies 与 peerDependencies`)
      moved.push([name, resolved])
    }
    for (const [name, spec] of moved) peers[name] = spec
    pkg.dependencies = dependencies
    pkg.peerDependencies = peers
  }

  const serialized = JSON.stringify(pkg)
  if (serialized.includes('workspace:')) throw new Error(`${id}: 规范化后仍残留 workspace 协议`)
  for (const key of REMOVED_FIELDS) if (Object.hasOwn(pkg, key)) throw new Error(`${id}: 未移除字段 ${key}`)
  return pkg
}

/**
 * Assert that a normalized manifest follows the release dependency contract.
 * @param {string} id - repository package directory.
 * @param {Record<string, any>} manifest - normalized manifest.
 * @param {string} version - release version.
 */
export function validateManifest(id, manifest, version) {
  if (manifest.name !== `dsh-${id}`) throw new Error(`${id}: 产物包名错误`)
  if (manifest.version !== version) throw new Error(`${id}: 产物版本错误`)
  assert.deepStrictEqual(manifest.engines, RELEASE_ENGINES, `${id}: engines 不符合要求`)
  for (const key of REMOVED_FIELDS) if (Object.hasOwn(manifest, key)) throw new Error(`${id}: 产物泄漏字段 ${key}`)
  const text = JSON.stringify(manifest)
  if (text.includes('workspace:')) throw new Error(`${id}: 产物残留 workspace 协议`)

  if (id === 'harness-bundle') {
    const expectedDeps = Object.fromEntries(MEMBERS.map(name => [name, version]))
    assert.deepStrictEqual(manifest.dependencies, expectedDeps, 'harness-bundle: dependencies 必须为五个成员的精确版本')
    assert.deepStrictEqual(manifest.bundleDependencies, [...MEMBERS], 'harness-bundle: bundleDependencies 必须列出五个成员')
    assert.deepStrictEqual(manifest.peerDependencies, {}, 'harness-bundle: peerDependencies 必须为空')
    return
  }

  const dependencies = manifest.dependencies ?? {}
  const peers = manifest.peerDependencies ?? {}
  for (const [name, spec] of Object.entries(dependencies)) {
    if (typeof spec !== 'string' || spec === '' || spec.startsWith('workspace:')) throw new Error(`${id}: dependencies.${name} 无效`)
    if (name.startsWith('@deepseek-ai/')) throw new Error(`${id}: 宿主包 ${name} 不得留在 dependencies`)
    if (INTERNAL.has(name)) {
      if (spec !== version) throw new Error(`${id}: 成员依赖 ${name}@${spec} 必须为 ${version}`)
    } else if (spec.includes(version)) {
      throw new Error(`${id}: 外部依赖 ${name}@${spec} 不得引用仓库版本`)
    }
  }
  for (const [name, spec] of Object.entries(peers)) {
    if (typeof spec !== 'string' || spec === '' || spec.startsWith('workspace:')) throw new Error(`${id}: peerDependencies.${name} 无效`)
    if (INTERNAL.has(name)) {
      if (spec !== version) throw new Error(`${id}: 成员 peer ${name}@${spec} 必须为 ${version}`)
    } else if (name.startsWith('@deepseek-ai/')) {
      const expected = hostRange(name)
      if (expected === undefined) throw new Error(`${id}: 未知宿主包 ${name}`)
      if (spec !== expected) throw new Error(`${id}: 宿主包 ${name}@${spec} 应为 ${expected}`)
      if (spec.includes(version)) throw new Error(`${id}: 宿主包 ${name} 被解析为仓库版本`)
    }
  }
}

function encodeOctal(buffer, offset, length, value) {
  const encoded = value.toString(8).padStart(length - 1, '0')
  if (encoded.length > length - 1) throw new Error(`tar 数值溢出: ${value}`)
  buffer.write(encoded, offset, length - 1, 'ascii')
  buffer[offset + length - 1] = 0
}

function splitUstarPath(fullPath) {
  if (Buffer.byteLength(fullPath, 'utf8') <= 100) return { name: fullPath, prefix: '' }
  for (let index = fullPath.length - 1; index >= 0; index -= 1) {
    if (fullPath[index] !== '/') continue
    const prefix = fullPath.slice(0, index)
    const name = fullPath.slice(index + 1)
    const nameBytes = Buffer.byteLength(name, 'utf8')
    const prefixBytes = Buffer.byteLength(prefix, 'utf8')
    if (nameBytes > 0 && nameBytes <= 100 && prefixBytes <= 155) return { name, prefix }
  }
  throw new Error(`tar 路径过长: ${fullPath}`)
}

function createUstarHeader(entry) {
  const header = Buffer.alloc(512)
  const { name, prefix } = splitUstarPath(entry.path)
  Buffer.from(name, 'utf8').copy(header, 0, 0, 100)
  encodeOctal(header, 100, 8, entry.directory ? 0o755 : 0o644)
  encodeOctal(header, 108, 8, 0)
  encodeOctal(header, 116, 8, 0)
  const size = entry.directory ? 0 : entry.data.length
  encodeOctal(header, 124, 12, size)
  encodeOctal(header, 136, 12, FIXED_MTIME)
  header.fill(0x20, 148, 156)
  header[156] = entry.directory ? 0x35 : 0x30
  header.write('ustar\0', 257, 6, 'ascii')
  header.write('00', 263, 2, 'ascii')
  encodeOctal(header, 329, 8, 0)
  encodeOctal(header, 337, 8, 0)
  Buffer.from(prefix, 'utf8').copy(header, 345, 0, 155)
  let checksum = 0
  for (const byte of header) checksum += byte
  const encoded = checksum.toString(8).padStart(6, '0')
  if (encoded.length > 6) throw new Error(`tar 校验和溢出: ${checksum}`)
  header.write(encoded, 148, 6, 'ascii')
  header[154] = 0
  header[155] = 0x20
  return header
}

function buildTar(entries) {
  const blocks = []
  for (const entry of entries) {
    blocks.push(createUstarHeader(entry))
    if (!entry.directory && entry.data.length > 0) {
      blocks.push(entry.data)
      const remainder = entry.data.length % 512
      if (remainder !== 0) blocks.push(Buffer.alloc(512 - remainder))
    }
  }
  blocks.push(Buffer.alloc(1024))
  return Buffer.concat(blocks)
}

function parseOctal(text) {
  const trimmed = text.replace(/[\0 ]+$/u, '')
  return trimmed === '' ? 0 : Number.parseInt(trimmed, 8)
}

function readTar(tar) {
  const entries = new Map()
  let offset = 0
  while (offset + 512 <= tar.length) {
    const header = tar.subarray(offset, offset + 512)
    if (header.every(byte => byte === 0)) break
    if (header.subarray(257, 262).toString('ascii') !== 'ustar') throw new Error('tar 头缺少 ustar 标记')
    const storedChecksum = parseOctal(header.subarray(148, 156).toString('ascii'))
    let checksum = 0
    for (let index = 0; index < 512; index += 1) checksum += index >= 148 && index < 156 ? 0x20 : header[index]
    if (checksum !== storedChecksum) throw new Error('tar 头校验和不匹配')
    const name = header.subarray(0, 100).toString('utf8').replace(/\0+$/u, '')
    const prefix = header.subarray(345, 500).toString('utf8').replace(/\0+$/u, '')
    const path = prefix === '' ? name : `${prefix}/${name}`
    const type = String.fromCharCode(header[156] ?? 0)
    const directory = type === '5'
    if (!directory && type !== '0') throw new Error(`不支持的 tar 条目类型 ${type}: ${path}`)
    const size = parseOctal(header.subarray(124, 136).toString('ascii'))
    const dataStart = offset + 512
    const dataEnd = dataStart + (directory ? 0 : size)
    if (dataEnd > tar.length) throw new Error(`tar 条目被截断: ${path}`)
    if (entries.has(path)) throw new Error(`tar 条目重复: ${path}`)
    entries.set(path, { directory, data: tar.subarray(dataStart, dataEnd) })
    offset = dataStart + Math.ceil((directory ? 0 : size) / 512) * 512
  }
  return entries
}

function expectedTreePaths(units) {
  const paths = new Set()
  for (const unit of units) {
    const addDir = path => {
      if (paths.has(path)) return
      const parent = path.slice(0, -1)
      const slash = parent.lastIndexOf('/')
      if (slash >= 0) addDir(`${parent.slice(0, slash + 1)}`)
      paths.add(path)
    }
    addDir(`${unit.prefix}/`)
    paths.add(`${unit.prefix}/package.json`)
    for (const rel of unit.files) {
      const parts = `${unit.prefix}/${rel}`.split('/')
      for (let index = 1; index < parts.length; index += 1) addDir(`${parts.slice(0, index).join('/')}/`)
      paths.add(`${unit.prefix}/${rel}`)
    }
  }
  return [...paths].sort()
}

/** @param {string} repo @param {string} id @returns {string[]} tracked package-relative paths */
export function collectTrackedFiles(repo, id) {
  const output = execFileSync('git', ['ls-files', '-z', '--', id], { cwd: repo, encoding: 'utf8', maxBuffer: 16 * 1024 * 1024 })
  return output.split('\0').filter(Boolean).map(full => {
    if (!full.startsWith(`${id}/`)) throw new Error(`未跟踪路径异常: ${full}`)
    return full.slice(id.length + 1)
  })
}

/**
 * Select release files from tracked package-relative paths, matching the
 * published release asset layout.
 * @param {string} id @param {string[]} tracked @returns {string[]} */
export function selectPackageFiles(id, tracked) {
  for (const doc of REQUIRED_DOCS) if (!tracked.includes(doc)) throw new Error(`${id}: 缺少 ${doc}`)
  if (!tracked.some(rel => rel.startsWith('lib/'))) throw new Error(`${id}: 缺少 lib 构建产物`)
  return tracked.filter(rel => {
    if (rel === 'package.json') return false
    if (rel.startsWith('lib/')) return !/\.(?:map|tsbuildinfo)$/u.test(rel)
    return rel.startsWith('src/') || rel.startsWith('locale/') || PACKAGED_DOCS.includes(rel)
  }).sort()
}

function createBundleArchive(repo, units) {
  const entries = new Map()
  const addDir = path => { if (!entries.has(path)) entries.set(path, { path, directory: true, data: Buffer.alloc(0) }) }
  const addFile = (path, data) => {
    if (entries.has(path)) throw new Error(`重复文件: ${path}`)
    entries.set(path, { path, directory: false, data })
  }
  for (const unit of units) {
    const parts0 = `${unit.prefix}/package.json`.split('/')
    for (let index = 1; index < parts0.length; index += 1) addDir(`${parts0.slice(0, index).join('/')}/`)
    addFile(`${unit.prefix}/package.json`, Buffer.from(`${JSON.stringify(unit.manifest, null, 2)}\n`, 'utf8'))
    for (const rel of unit.files) {
      if (rel.startsWith('/') || rel.includes('..') || rel.includes('\\')) throw new Error(`非法包内路径: ${rel}`)
      const parts = `${unit.prefix}/${rel}`.split('/')
      for (let index = 1; index < parts.length; index += 1) addDir(`${parts.slice(0, index).join('/')}/`)
      const source = join(repo, unit.id, rel)
      if (!existsSync(source)) throw new Error(`${unit.id}: 缺少文件 ${rel}`)
      addFile(`${unit.prefix}/${rel}`, readFileSync(source))
    }
  }
  const sorted = [...entries.values()].sort((left, right) => left.path < right.path ? -1 : left.path > right.path ? 1 : 0)
  const tar = buildTar(sorted)
  const gzip = gzipSync(tar, { level: 9 })
  gzip[4] = 0
  gzip[5] = 0
  gzip[6] = 0
  gzip[7] = 0
  gzip[9] = GZIP_OS_UNIX
  return gzip
}

function verifyBundleArchive(buffer, units, version) {
  const entries = readTar(gunzipSync(buffer))
  const expected = expectedTreePaths(units)
  const actual = [...entries.keys()].sort()
  if (JSON.stringify(actual) !== JSON.stringify(expected)) {
    const missing = expected.filter(path => !entries.has(path))
    const extra = actual.filter(path => !expected.includes(path))
    throw new Error(`归档条目与预期不符 missing=${JSON.stringify(missing.slice(0, 8))} extra=${JSON.stringify(extra.slice(0, 8))}`)
  }
  for (const [path, entry] of entries) {
    if (!path.startsWith('package/') || path.startsWith('/') || path.includes('../') || path.includes('\\')) throw new Error(`非法条目 ${path}`)
    if (entry.directory) continue
    if (/\.(?:map|tsbuildinfo)$|\/\.env/u.test(path)) throw new Error(`禁止打包条目 ${path}`)
  }
  for (const unit of units) {
    const manifestEntry = entries.get(`${unit.prefix}/package.json`)
    if (manifestEntry === undefined || manifestEntry.directory) throw new Error(`缺少 ${unit.prefix}/package.json`)
    const packed = JSON.parse(manifestEntry.data.toString('utf8'))
    assert.deepStrictEqual(packed, unit.manifest, `${unit.id}: 打包后的 manifest 与预期不一致`)
    validateManifest(unit.id, packed, version)
  }
  const fileEntries = [...entries.values()].filter(entry => !entry.directory).length
  return { files: fileEntries, entries: entries.size }
}

/** @param {string} repo @returns {string} */
export function readReleaseVersion(repo = REPO) {
  const versions = PACKAGES.map(id => JSON.parse(readFileSync(join(repo, id, 'package.json'), 'utf8')).version)
  const unique = new Set(versions)
  if (unique.size !== 1) throw new Error(`六个发布包版本不一致: ${JSON.stringify(versions)}`)
  const [version] = unique
  if (typeof version !== 'string' || !/^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?$/u.test(version)) throw new Error(`发布版本号无效: ${version}`)
  return version
}

/**
 * Build and validate the single self-contained release tarball into outDir.
 * @param {{repo?: string, outDir: string, version?: string}} options
 * @returns {{version: string, outDir: string, assets: Array<Record<string, any>>}}
 */
export function packRelease({ repo = REPO, outDir, version = readReleaseVersion(repo) } = /** @type {any} */ ({})) {
  if (typeof outDir !== 'string' || outDir === '') throw new Error('缺少输出目录 outDir')
  const actualVersion = readReleaseVersion(repo)
  if (actualVersion !== version) throw new Error(`发布版本 ${version} 与包版本 ${actualVersion} 不一致`)
  mkdirSync(outDir, { recursive: true })
  const units = PACKAGES.map(id => {
    const source = JSON.parse(readFileSync(join(repo, id, 'package.json'), 'utf8'))
    const manifest = normalizeManifest(id, source, version)
    validateManifest(id, manifest, version)
    const files = selectPackageFiles(id, collectTrackedFiles(repo, id))
    return { id, prefix: id === 'harness-bundle' ? 'package' : `package/node_modules/${manifest.name}`, manifest, files }
  })
  const bundleUnit = units[0]
  const buffer = createBundleArchive(repo, units)
  const check = verifyBundleArchive(buffer, units, version)
  const assetName = `${bundleUnit.manifest.name}-${version}.tgz`
  const path = join(outDir, assetName)
  writeFileSync(path, buffer)
  const sha256 = createHash('sha256').update(buffer).digest('hex')
  const assets = [{ id: 'harness-bundle', packageName: bundleUnit.manifest.name, assetName, path, size: buffer.length, sha256, ...check, version, engines: bundleUnit.manifest.engines, dependencies: bundleUnit.manifest.dependencies, peerDependencies: bundleUnit.manifest.peerDependencies, bundleDependencies: bundleUnit.manifest.bundleDependencies }]
  return { version, outDir, assets }
}

function git(repo, args) {
  return execFileSync('git', args, { cwd: repo, encoding: 'utf8' }).trim()
}

function checkReleaseCheckout(repo) {
  const status = git(repo, ['status', '--porcelain', '--untracked-files=normal'])
  if (status !== '') throw new Error(`工作树不干净，先提交或清理改动:\n${status}`)
  const branch = git(repo, ['rev-parse', '--abbrev-ref', 'HEAD'])
  if (branch !== 'main') throw new Error(`发布打包必须在 main 上运行，当前为 ${branch}`)
  const head = git(repo, ['rev-parse', 'HEAD'])
  const origin = git(repo, ['rev-parse', 'origin/main'])
  if (head !== origin) throw new Error(`main (${head}) 与 origin/main (${origin}) 不一致，先同步`)
  return head
}

function parseArgs(argv) {
  const options = { outDir: undefined, help: false }
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index]
    if (arg === '--help' || arg === '-h') { options.help = true; continue }
    if (arg === '--out') {
      const value = argv[index + 1]
      if (value === undefined || value.startsWith('--')) throw new Error('--out 需要一个输出目录')
      options.outDir = value
      index += 1
      continue
    }
    throw new Error(`未知参数: ${arg}`)
  }
  return options
}

function main() {
  const options = parseArgs(process.argv.slice(2))
  if (options.help) {
    process.stdout.write('用法: node scripts/release-pack.mjs [--out <目录>]\n')
    return
  }
  const repo = REPO
  const head = checkReleaseCheckout(repo)
  const version = readReleaseVersion(repo)
  const outDir = options.outDir === undefined ? join(repo, 'dist', 'release', version) : resolve(options.outDir)
  const result = packRelease({ repo, outDir, version })
  process.stdout.write(`HEAD=${head}\n`)
  for (const asset of result.assets) {
    process.stdout.write(`PACKED ${asset.assetName} size=${asset.size} sha256=${asset.sha256} files=${asset.files} entries=${asset.entries}\n`)
  }
  process.stdout.write(`OUT=${result.outDir}\n`)
}

if (process.argv[1] !== undefined && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try {
    main()
  } catch (error) {
    process.stderr.write(`${error instanceof Error ? error.message : String(error)}\n`)
    process.exitCode = 1
  }
}
