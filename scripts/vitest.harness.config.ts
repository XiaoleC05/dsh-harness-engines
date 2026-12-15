import host from '../../vitest.config.ts'
import ts from 'typescript'
import { existsSync, realpathSync, statSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { normalizePath } from 'vite'

const root = resolve(import.meta.dirname, '../..')
const { config } = ts.readConfigFile(join(root, 'tsconfig.base.json'), ts.sys.readFile)
const paths: Record<string, string[]> = config.compilerOptions.paths

function sourcePath(relative: string): string | undefined {
  const path = resolve(root, relative)
  const candidates = [path, path + '.ts', path + '.tsx', join(path, 'index.ts'), join(path, 'index.tsx')]
  const file = candidates.find(candidate => existsSync(candidate) && statSync(candidate).isFile())
  return file === undefined ? undefined : normalizePath(realpathSync(file))
}

// A test mirror's dependencies may resolve to old browser bundles.
const aliases = Object.entries(paths).flatMap(([id, candidates]) => {
  if (!id.startsWith('@deepseek-ai/') || id.includes('*')) return []
  const replacement = candidates.map(sourcePath).find(Boolean)
  const find = new RegExp('^' + id.replace(/[.*+?^${}()|[\]\\]/gu, '\\$&') + '$')
  return replacement ? [{ find, replacement }] : []
})

const enumPlugin = {
  name: 'harness-runtime-fiber-enum',
  enforce: 'pre' as const,
  transform(code: string, id: string) {
    // Source-mode tests consume the enum at runtime.
    if (normalizePath(id).endsWith('/vendor/cordis/src/fiber.ts')) {
      return code.replace('export const enum FiberState', 'export enum FiberState')
    }
  },
}

function withAliases<T extends { plugins?: unknown[]; resolve?: { alias?: unknown } }>(project: T) {
  const original = project.resolve?.alias ?? {}
  const inherited = Array.isArray(original)
    ? original : Object.entries(original).map(([find, replacement]) => ({ find, replacement }))
  return {
    ...project, plugins: [enumPlugin, ...project.plugins ?? []],
    resolve: { ...project.resolve, alias: [...inherited, ...aliases] },
  }
}

export default {
  ...withAliases(host),
  test: {
    ...host.test,
    projects: host.test?.projects?.map(project => typeof project === 'object' ? withAliases(project) : project),
  },
}
