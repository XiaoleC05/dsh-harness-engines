/** Resolve one CC Switch Codex provider key on demand for Pi's `$NAME` interpolation. */
import { existsSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'

export interface CcSwitchCredentialConfig {
  /** Exact provider name stored by CC Switch under the Codex application. */
  readonly name: string
}

/** Fixed child-only variable referenced as `$DSH_PI_API_KEY` in models.json. */
export const PI_CCSWITCH_VARIABLE = 'DSH_PI_API_KEY'

/**
 * Read the stored OpenAI-compatible key without copying it to another file or exposing it to the catalog.
 * @param name - unique CC Switch Codex provider name.
 * @param directory - CC Switch data directory; overridable in tests.
 */
export async function readCcSwitchCredential(name: string, directory = join(homedir(), '.cc-switch')): Promise<string> {
  const file = join(directory, 'cc-switch.db')
  if (name.length === 0 || !existsSync(file)) throw new Error('ccswitch-credential-unavailable')
  // Only this read-only lookup touches SQLite; the credential stays in memory.
  const { DatabaseSync } = await import('node:sqlite')
  const db = new DatabaseSync(file, { readOnly: true })
  try {
    const rows = db.prepare("SELECT settings_config FROM providers WHERE app_type = 'codex' AND name = ? LIMIT 2").all(name)
    if (rows.length !== 1 || typeof rows[0]?.settings_config !== 'string') throw new Error('ccswitch-credential-unavailable')
    const config: unknown = JSON.parse(rows[0].settings_config)
    const key = typeof config === 'object' && config !== null ? Reflect.get(Reflect.get(config, 'auth') ?? {}, 'OPENAI_API_KEY') : undefined
    if (typeof key !== 'string' || key.trim().length === 0 || /[\u0000-\u001f\u007f]/u.test(key)) {
      throw new Error('ccswitch-credential-unavailable')
    }
    return key.trim()
  } catch {
    throw new Error('ccswitch-credential-unavailable')
  } finally {
    db.close()
  }
}
