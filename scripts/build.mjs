#!/usr/bin/env node
/**
 * Build the dsh-harness plugin packages against the DeepSeek Harness workspace.
 *
 * The packages in this repository are an extraction of `packages/<group>/<package>/` from the Harness
 * workspace, so their tsconfigs and `harness/tsdown.config.ts` resolve against that depth:
 * `../../../tsconfig.base.json`, `../../client/tsdown.client.ts`, `../../core/agent`. Building them in
 * place is impossible, and the bundler (`tsdown`) only resolves from the workspace.
 *
 * This script mirrors each package into `<workspace>/packages/.build/`, compiles it with the workspace's
 * own `tsc` and `tsdown`, copies `lib/` back, and removes the mirror. The dot-directory keeps the mirror
 * out of the workspace's `packages/*`+`packages/*` glob, so `pnpm install` never sees it.
 *
 * Usage: node scripts/build.mjs [package...]
 */
import { cp, mkdir, readFile, readdir, rm, symlink, writeFile } from 'node:fs/promises'
import { existsSync, realpathSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { execFile } from 'node:child_process'
import { promisify } from 'node:util'

const exec = promisify(execFile)
const REPO = resolve(import.meta.dirname, '..')

/** Packages in build order: the engines type-check against the harness project. */
const PACKAGES = [
  { name: 'harness', tsconfigs: ['tsconfig.host.json', 'tsconfig.client.json'], faces: ['host', 'client'] },
  { name: 'harness-engine-acp', tsconfigs: ['tsconfig.json'], faces: [undefined] },
  { name: 'harness-engine-claude', tsconfigs: ['tsconfig.json'], faces: [undefined] },
  { name: 'harness-engine-codex', tsconfigs: ['tsconfig.json'], faces: [undefined] },
]

/** Files every package needs in the mirror; tsconfig variants and locale are optional. */
const ALWAYS = ['src', 'package.json', 'tsconfig.json', 'tsdown.config.ts']

/**
 * Find the Harness workspace that the repository's `node_modules` links point at.
 * `harness/node_modules/@deepseek-ai/cordis` is a link to `<workspace>/vendor/cordis`.
 * @returns the workspace root.
 */
async function findWorkspace() {
  const marker = join('packages', 'client', 'tsdown.client.ts')
  const isWorkspace = dir => existsSync(join(dir, 'tsconfig.base.json')) && existsSync(join(dir, marker))
  if (process.env.DSH_WORKSPACE) {
    const given = resolve(process.env.DSH_WORKSPACE)
    if (!isWorkspace(given)) throw new Error(`DSH_WORKSPACE=${given} 不是 DeepSeek Harness 工作区`)
    return given
  }
  const link = join(REPO, 'harness', 'node_modules', '@deepseek-ai', 'cordis')
  if (!existsSync(link)) throw new Error(`找不到 ${link}；先按 README 把各包的 node_modules 指向一份 DeepSeek Harness 安装`)
  let dir = dirname(realpathSync(link))
  while (dirname(dir) !== dir) {
    if (isWorkspace(dir)) return dir
    dir = dirname(dir)
  }
  throw new Error('沿 node_modules 链接没有找到 DeepSeek Harness 工作区，可用 DSH_WORKSPACE 指定')
}

/**
 * Run one executable and fail the build with its stderr on a non-zero exit.
 * @param command - executable path.
 * @param args - argument vector.
 * @param cwd - working directory.
 */
async function run(command, args, cwd) {
  try {
    await exec(command, args, { cwd, maxBuffer: 32 * 1024 * 1024 })
  } catch (error) {
    const detail = [error.stdout, error.stderr].filter(Boolean).join('\n').trim()
    throw new Error(`${command.split(/[\\/]/).pop()} ${args.join(' ')} 失败:\n${detail}`)
  }
}

/**
 * Drop project references that do not exist in the workspace the mirror sits in.
 *
 * The packages were extracted from one Harness release, and the release line moves packages
 * between groups (`core/session-store` was folded into `core/session` after 0.2.2). A dangling
 * reference is a hard `TS6053`, so the mirror prunes whatever the checked-out workspace does not
 * have instead of pinning every release line into the source tree.
 * @param dir - mirror directory.
 */
async function pruneReferences(dir) {
  for (const entry of await readdir(dir)) {
    if (!/^tsconfig(\..+)?\.json$/.test(entry)) continue
    const file = join(dir, entry)
    const config = JSON.parse(await readFile(file, 'utf8'))
    if (!Array.isArray(config.references)) continue
    const kept = config.references.filter(ref => {
      const target = resolve(dir, ref.path)
      return existsSync(target.endsWith('.json') ? target : join(target, 'tsconfig.json'))
    })
    if (kept.length === config.references.length) continue
    for (const ref of config.references) {
      if (!kept.includes(ref)) process.stdout.write(`  - ${entry}: 跳过不存在的引用 ${ref.path}\n`)
    }
    config.references = kept
    await writeFile(file, `${JSON.stringify(config, null, 2)}\n`)
  }
}

/**
 * Copy one package into the workspace mirror and link its `node_modules` back to this repository.
 * @param workspace - Harness workspace root.
 * @param pkg - package descriptor.
 * @returns the mirror directory.
 */
async function mirror(workspace, pkg) {
  const from = join(REPO, pkg.name)
  const to = join(workspace, 'packages', '.build', pkg.name)
  await rm(to, { recursive: true, force: true })
  await mkdir(to, { recursive: true })
  const wanted = [...ALWAYS, ...pkg.tsconfigs.filter(name => name !== 'tsconfig.json'), 'locale']
  for (const entry of wanted) {
    const source = join(from, entry)
    if (!existsSync(source)) continue
    await cp(source, join(to, entry), { recursive: true })
  }
  await symlink(join(from, 'node_modules'), join(to, 'node_modules'), 'junction')
  await pruneReferences(to)
  return to
}

/**
 * Build every requested package.
 * @param workspace - Harness workspace root.
 * @param selected - package names to build; empty builds all.
 */
async function build(workspace, selected) {
  const node = process.execPath
  const tsc = join(workspace, 'node_modules', 'typescript', 'bin', 'tsc')
  const tsdown = join(workspace, 'node_modules', 'tsdown', 'dist', 'run.mjs')
  for (const entry of [tsc, tsdown]) {
    if (!existsSync(entry)) throw new Error(`工作区缺少构建工具: ${entry}`)
  }

  const targets = selected.length === 0 ? PACKAGES : PACKAGES.filter(pkg => selected.includes(pkg.name))
  if (targets.length === 0) throw new Error(`没有匹配的包: ${selected.join(', ')}`)

  // Every mirror must exist at once: an engine's tsconfig references `../harness/tsconfig.host.json`.
  const mirrors = []
  try {
    for (const pkg of targets) mirrors.push([pkg, await mirror(workspace, pkg)])
    for (const [pkg, dir] of mirrors) {
      const configPath = join('packages', '.build', pkg.name, 'tsdown.config.ts')
      for (const tsconfig of pkg.tsconfigs) {
        process.stdout.write(`  tsc ${pkg.name}/${tsconfig}\n`)
        await run(node, [tsc, '-p', join('packages', '.build', pkg.name, tsconfig)], workspace)
      }
      for (const face of pkg.faces) {
        process.stdout.write(`  tsdown ${pkg.name}${face === undefined ? '' : ` (${face})`}\n`)
        const args = [tsdown, '--config', configPath]
        if (face !== undefined) args.push(`--env.DSH_BUILD_FACE=${face}`)
        await run(node, args, workspace)
      }
      await cp(join(dir, 'lib'), join(REPO, pkg.name, 'lib'), { recursive: true, force: true })
      process.stdout.write(`  ✓ ${pkg.name}\n`)
    }
  } finally {
    for (const [, dir] of mirrors) await rm(dir, { recursive: true, force: true })
    await rm(join(workspace, 'packages', '.build'), { recursive: true, force: true })
  }
}

const workspace = await findWorkspace()
process.stdout.write(`工作区: ${workspace}\n`)
await build(workspace, process.argv.slice(2))
process.stdout.write('构建完成\n')
