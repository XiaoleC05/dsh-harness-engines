/** Shared workspace discovery and isolated package mirrors for build and test. */
import { cp, mkdir, mkdtemp, readdir, rm, symlink } from 'node:fs/promises'
import { existsSync, realpathSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'

export const REPO = resolve(import.meta.dirname, '..')
export const ENGINES = ['harness-engine-acp', 'harness-engine-claude', 'harness-engine-codex', 'harness-engine-pi']

/**
 * Find the Harness workspace that the repository's `node_modules` links point at.
 * `harness/node_modules/@deepseek-ai/cordis` is a link to `<workspace>/vendor/cordis`.
 * @returns the workspace root.
 */
export function findWorkspace() {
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

export function selectPackages(available, selected) {
  const unknown = selected.filter(name => !available.includes(name))
  if (unknown.length > 0) throw new Error(`未知包: ${unknown.join(', ')}`)
  return selected.length === 0 ? available : available.filter(name => selected.includes(name))
}

/** Only this invocation's directory is ours, even if copying a package fails. */
export async function withMirror(workspace, names, run, { tests = false } = {}) {
  const root = await mkdtemp(join(workspace, 'packages', '.dsh-harness-'))
  try {
    const entries = ['src', 'package.json', 'tsconfig.json', 'tsconfig.host.json', 'tsconfig.client.json', 'locale',
      ...tests ? ['tests', 'cordis.patch.yml'] : ['tsdown.config.ts']]
    for (const name of names) {
      const from = join(REPO, name)
      const to = join(root, name)
      await mkdir(to)
      for (const entry of entries) {
        const source = join(from, entry)
        if (existsSync(source)) await cp(source, join(to, entry), { recursive: true })
      }
      const modules = join(from, 'node_modules')
      const linked = join(to, 'node_modules')
      if (ENGINES.includes(name)) {
        // Keep the repository's dependency links intact. Point the local peer at this run's harness.
        await mkdir(linked)
        for (const dep of await readdir(modules)) {
          if (dep === 'dsh-harness' || dep.startsWith('.')) continue
          await symlink(join(modules, dep), join(linked, dep), 'junction')
        }
        await symlink(join(root, 'harness'), join(linked, 'dsh-harness'), 'junction')
      } else {
        await symlink(modules, linked, 'junction')
      }
    }
    await run(root)
  } finally {
    if (tests && process.env.KEEP_MIRROR === '1') process.stdout.write(`镜像保留在: ${root}\n`)
    else await rm(root, { recursive: true, force: true, maxRetries: 3 })
  }
}
