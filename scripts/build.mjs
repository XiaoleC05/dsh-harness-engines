#!/usr/bin/env node
/**
 * Build the dsh-harness plugin packages against the DeepSeek Harness workspace.
 *
 * The packages in this repository are an extraction of `packages/<group>/<package>/` from the Harness
 * workspace, so their tsconfigs and `harness/tsdown.config.ts` resolve against that depth:
 * `../../../tsconfig.base.json`, `../../client/tsdown.client.ts`, `../../core/agent`. Building them in
 * place is impossible, and the bundler (`tsdown`) only resolves from the workspace.
 *
 * This script mirrors each package into a private directory in `<workspace>/packages/`, compiles it with the workspace's
 * own `tsc` and `tsdown`, copies `lib/` back, and removes the mirror. The dot-directory keeps the mirror
 * out of the workspace's `packages/*`+`packages/*` glob, so `pnpm install` never sees it.
 *
 * Usage: node scripts/build.mjs [package...]
 */
import { cp, readFile, readdir, writeFile, unlink } from 'node:fs/promises'
import { existsSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import { ENGINES, findWorkspace, REPO, selectPackages, withMirror } from './workspace.mjs'

const exec = promisify(execFile)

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

/** The browser bundler writes workspace-relative paths. Keep maps usable after cleanup. */
async function fixClientMap(dir) {
  const file = join(dir, 'lib', 'client.js.map')
  const map = JSON.parse(await readFile(file, 'utf8'))
  map.sources = map.sources.map(source => source.replace(/^.*\/packages\/\.dsh-harness-[^/]+\/harness\/src\//, '../src/'))
  await writeFile(file, JSON.stringify(map))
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

  const targets = selectPackages(['harness', ...ENGINES], selected)
  // Engine types always come from the current harness sources, even for a single-engine build.
  const names = ['harness', ...targets.filter(name => name !== 'harness')]
  await withMirror(workspace, names, async root => {
    for (const name of names) {
      const dir = join(root, name)
      await pruneReferences(dir)
      const configs = name === 'harness'
        ? targets.includes(name) ? ['tsconfig.host.json', 'tsconfig.client.json'] : ['tsconfig.host.json']
        : ['tsconfig.json']
      for (const config of configs) {
        process.stdout.write(`  tsc ${name}/${config}\n`)
        await run(node, [tsc, '-p', join(dir, config)], workspace)
      }
      if (!targets.includes(name)) continue
      for (const face of name === 'harness' ? ['host', 'client'] : [undefined]) {
        process.stdout.write(`  tsdown ${name}${face === undefined ? '' : ` (${face})`}\n`)
        const args = [tsdown, '--config', join(dir, 'tsdown.config.ts')]
        if (face !== undefined) args.push(`--env.DSH_BUILD_FACE=${face}`)
        await run(node, args, workspace)
      }
      if (name === 'harness') await fixClientMap(dir)
    }
    // Publish only after all selected packages compile.
    for (const name of targets) {
      const dest = join(REPO, name, 'lib')
      const src = join(root, name, 'lib')
      await cp(src, dest, {
        recursive: true, force: true, filter: file => !file.endsWith('.tsbuildinfo'),
      })
      const types = join(dest, 'types')
      if (existsSync(types)) {
        for (const file of await readdir(types, { recursive: true })) {
          if (!/\.(?:js|d\.ts)(?:\.map)?$/u.test(file)) continue
          if (!existsSync(join(src, 'types', file))) await unlink(join(types, file))
        }
      }
      process.stdout.write(`  ✓ ${name}\n`)
    }
  })
}

const workspace = findWorkspace()
process.stdout.write(`工作区: ${workspace}\n`)
await build(workspace, process.argv.slice(2))
process.stdout.write('构建完成\n')
