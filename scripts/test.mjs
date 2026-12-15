#!/usr/bin/env node
/** Run the selected Vitest suites using the host workspace's configuration. */
import { spawn } from 'node:child_process'
import { readFile, writeFile } from 'node:fs/promises'
import { basename, join } from 'node:path'
import { ENGINES, findWorkspace, REPO, selectPackages, withMirror } from './workspace.mjs'

const targets = selectPackages(['harness', ...ENGINES, 'harness-bundle'], process.argv.slice(2))
const workspace = findWorkspace()
const names = new Set(targets)
if (targets.some(name => ENGINES.includes(name))) names.add('harness')

await withMirror(workspace, names, async root => {
  const filters = targets.map(name => `packages/${basename(root)}/${name}/tests/`)
  const config = join(root, 'vitest.harness.config.ts')
  await writeFile(config, await readFile(join(REPO, 'scripts', 'vitest.harness.config.ts')))
  const args = ['node_modules/vitest/vitest.mjs', 'run', '--config', config, ...filters, '--reporter=dot']
  process.stdout.write(`工作区: ${workspace}\n运行: ${targets.join(', ')}\n\n`)
  const child = spawn(process.execPath, args, { cwd: workspace, stdio: 'inherit' })
  process.exitCode = await new Promise((resolve, reject) => {
    child.once('error', reject)
    child.once('close', code => resolve(code ?? 1))
  })
}, { tests: true })
