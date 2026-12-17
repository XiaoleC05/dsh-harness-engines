/** Machine-routable harness binding and engine failures. @module */

import { HarnessError } from '@deepseek-ai/dsh-error'
import { LlmError } from '@deepseek-ai/dsh-llm'

/** `LlmError` of the Host that owns the agent loop, so `instanceof` keeps the harness code. */
let stepError: typeof LlmError = LlmError

/**
 * Use the Host's `LlmError` for step failures when it is a different copy from this package's import.
 * @param errorClass - `LlmError` exported by the Host's `@deepseek-ai/dsh-llm`.
 */
export function useHostLlmError(errorClass: typeof LlmError): void {
  stepError = errorClass
}

/**
 * Every {@link HarnessEngineError} code:
 * - `HARNESS_MODEL_LOCKED` — a model step or selection names another route than the Session's binding; start a new
 *   Session to use another harness or model.
 * - `HARNESS_CONFIG_LOCKED` — a Session-bound setting, such as agent teamwork, cannot change after the first binding.
 * - `HARNESS_COMPOSITION_MISMATCH` — the Session's preset and model belong to different engines; choose a model of
 *   the preset's engine, or another preset, before the first message.
 * - `HARNESS_ENGINE_INVALID` — an engine registration conflicts with another engine or names an unlisted model.
 * - `HARNESS_ENGINE_UNAVAILABLE` — an engine route was asked for something other than a live Session's
 *   conversation step.
 * - `HARNESS_ENGINE_START_FAILED` — the engine process, its protocol handshake, or a required credential failed;
 *   the message names the stage.
 * - `HARNESS_ENGINE_AUTH_REQUIRED` — the engine CLI has no usable sign-in; sign in with the CLI itself.
 * - `HARNESS_ENGINE_SESSION_LOST` — the recorded engine conversation could not be resumed; start a new Session.
 * - `HARNESS_ENGINE_FORK_UNSUPPORTED` — a fork inherited its source's engine conversation, which it cannot share.
 * - `HARNESS_ENGINE_NO_INPUT` — the step carries no new Session input for the engine; send a message.
 * - `HARNESS_ENGINE_UNSUPPORTED_CONTENT` — the input carries content the engine route does not accept, such as images.
 * - `HARNESS_ENGINE_TURN_FAILED` — the engine reported a failed turn, or its process ended during the turn.
 * - `HARNESS_ANSWER_MODE_RESTRICTED` — the Session's answer mode is Chat or Plan (or its answer-mode state is
 *   unavailable), so external engine conversations fail closed; switch to Agent or Debug to continue.
 * - `HARNESS_AUXILIARY_UNAVAILABLE` — an auxiliary or session-less one-shot request reached an engine route, but neither an explicit `auxiliaryRoute` nor a native host model could answer it.
 */
export const HARNESS_ERROR_CODES = [
  'HARNESS_MODEL_LOCKED',
  'HARNESS_CONFIG_LOCKED',
  'HARNESS_COMPOSITION_MISMATCH',
  'HARNESS_ENGINE_INVALID',
  'HARNESS_ENGINE_UNAVAILABLE',
  'HARNESS_ENGINE_START_FAILED',
  'HARNESS_ENGINE_AUTH_REQUIRED',
  'HARNESS_ENGINE_SESSION_LOST',
  'HARNESS_ENGINE_FORK_UNSUPPORTED',
  'HARNESS_ENGINE_NO_INPUT',
  'HARNESS_ENGINE_UNSUPPORTED_CONTENT',
  'HARNESS_ENGINE_TURN_FAILED',
  'HARNESS_ANSWER_MODE_RESTRICTED',
  'HARNESS_AUXILIARY_UNAVAILABLE',
] as const

/** One code from {@link HARNESS_ERROR_CODES}. */
export type HarnessErrorCode = typeof HARNESS_ERROR_CODES[number]

/** Harness failure carrying a stable {@link HarnessErrorCode}. */
export class HarnessEngineError extends HarnessError {
  override readonly code: HarnessErrorCode

  /**
   * @param message - names the failed operation and the safe next step.
   * @param code - failure class.
   * @param options - standard `cause` chaining.
   */
  constructor(message: string, code: HarnessErrorCode, options?: ErrorOptions) {
    super(message, code, options)
    this.name = 'HarnessEngineError'
    this.code = code
  }
}

/**
 * Build the failure a model step reports, so the turn ending keeps the harness code.
 * @param code - failure class.
 * @param message - safe, actionable account.
 * @param cause - original failure retained on the cause chain.
 * @returns an LLM failure carrying `code` and `message`.
 */
export function stepFailure(code: HarnessErrorCode, message: string, cause?: unknown): LlmError {
  return stepError.fromFailure({ message, code }, cause === undefined ? undefined : { cause })
}
