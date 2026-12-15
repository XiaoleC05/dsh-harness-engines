import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { afterEach, expect, it } from 'vitest'
import { readCcSwitchCredential } from '../src/credential.ts'

const directories: string[] = []
afterEach(() => {
  for (const directory of directories.splice(0)) rmSync(directory, { recursive: true, force: true })
})

function database(setup: (db: DatabaseSync) => void): string {
  const directory = mkdtempSync(join(tmpdir(), 'dsh-pi-ccswitch-'))
  directories.push(directory)
  const db = new DatabaseSync(join(directory, 'cc-switch.db'))
  try {
    db.exec('CREATE TABLE providers(app_type TEXT, name TEXT, settings_config TEXT)')
    setup(db)
  } finally { db.close() }
  return directory
}

it('resolves exactly one Codex provider key from the read-only CC Switch database', async () => {
  const directory = database(db => {
    const insert = db.prepare('INSERT INTO providers VALUES (?, ?, ?)')
    insert.run('codex', 'Local', JSON.stringify({ auth: { OPENAI_API_KEY: 'local-test-key' }, config: '' }))
    insert.run('claude', 'Local', JSON.stringify({ auth: { OPENAI_API_KEY: 'wrong-app' } }))
  })
  await expect(readCcSwitchCredential('Local', directory)).resolves.toBe('local-test-key')
})

it('refuses missing, duplicate, other-app and malformed credentials without returning their contents', async () => {
  const directory = database(db => {
    const insert = db.prepare('INSERT INTO providers VALUES (?, ?, ?)')
    insert.run('codex', 'Duplicate', JSON.stringify({ auth: { OPENAI_API_KEY: 'private-one' } }))
    insert.run('codex', 'Duplicate', JSON.stringify({ auth: { OPENAI_API_KEY: 'private-two' } }))
    insert.run('codex', 'Malformed', '{')
    insert.run('codex', 'Multiline', JSON.stringify({ auth: { OPENAI_API_KEY: 'private\nvalue' } }))
    insert.run('claude', 'OnlyOtherApp', JSON.stringify({ auth: { OPENAI_API_KEY: 'private-three' } }))
  })
  for (const name of ['', 'Missing', 'Duplicate', 'Malformed', 'Multiline', 'OnlyOtherApp']) {
    const error = await readCcSwitchCredential(name, directory).catch((reason: unknown) => reason)
    expect(error).toBeInstanceOf(Error)
    expect(String(error)).toContain('ccswitch-credential-unavailable')
    expect(String(error)).not.toMatch(/private|local-test/u)
  }
  const empty = mkdtempSync(join(tmpdir(), 'dsh-pi-ccswitch-empty-'))
  directories.push(empty)
  await expect(readCcSwitchCredential('Any', empty)).rejects.toThrow('ccswitch-credential-unavailable')
})
