import { LlmAdapter } from '@deepseek-ai/dsh-llm'
import type { GenerateOptions, LlmModelInfo, LlmProviderInfo, StreamChunk } from '@deepseek-ai/dsh-llm'

/** Native provider used by live tests to observe where one-shot requests are routed. */
export class NativeAuxAdapter extends LlmAdapter {
  override providerInfo(provider: string): LlmProviderInfo {
    return { id: provider, name: 'Native Aux' }
  }

  override listModels(provider: string): Promise<readonly LlmModelInfo[]> {
    return Promise.resolve([{ provider, id: 'aux-flash', name: 'Aux Flash' }])
  }

  // oxlint-disable-next-line typescript/require-await -- the adapter contract is an AsyncIterable; the echo needs no await
  override async * stream(options: GenerateOptions): AsyncIterable<StreamChunk> {
    const user = options.messages.findLast(message => message.role === 'user')
    const input = user?.content.flatMap(block => block.type === 'text' ? [block.text] : []).join('') ?? ''
    const text = `${options.provider}/${options.model}:${options.purpose ?? 'one-shot'}:${input}`
    yield { type: 'block-start', index: 0, blockType: 'text' }
    yield { type: 'text-delta', index: 0, text }
    yield { type: 'block-end', index: 0, block: { type: 'text', text } }
    yield { type: 'finish', reason: { kind: 'stop' } }
  }
}
