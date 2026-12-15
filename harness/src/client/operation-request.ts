import type { Context } from '@deepseek-ai/cordis'
import type { SessionId } from '@deepseek-ai/dsh-session/types'
import type {} from '@deepseek-ai/dsh-api-session-controller/client'
import type {} from '@deepseek-ai/dsh-api-remotes/client'
import type { EngineActions } from '../preferences.ts'

export function makeOperationsRequest(ctx: Context, request: NonNullable<EngineActions['request']>) {
  return async (method: string, data?: unknown, signal?: AbortSignal): Promise<unknown> => {
    if (method !== 'fork' && method !== 'open') return request(method, data, signal)
    const workspace = ctx.get('uiWorkspace' as never) as {
      forkSession(sessionId: SessionId): Promise<SessionId>
      openSession(sessionId: SessionId): void
    } | undefined
    if (!workspace?.openSession) throw new Error('unsupported')
    const { sessionId, provider, model } = data as { sessionId: SessionId; provider: string; model: string }
    if (method === 'open') return workspace.openSession(sessionId)
    const id = await workspace.forkSession(sessionId)
    const result = await ctx.remote.session.selectModel({ sessionId: id, provider, model })
    workspace.openSession(id)
    if (!result.ok) throw new Error('fork-selection')
    return id
  }
}
