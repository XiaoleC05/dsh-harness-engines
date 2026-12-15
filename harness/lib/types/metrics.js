import { assistantStreamFirstTokenTime, lastAssistantStreamChunk } from '@deepseek-ai/dsh-llm';
export class NativeMetrics {
    turns = new WeakMap();
    record(agent, event, binding) {
        if (event.type === 'turn/start') {
            if (!binding || binding.engine === 'deepseek-harness') {
                this.turns.set(agent, { turn: event.data.turn, started: event.time, latest: new Map() });
            }
            return;
        }
        const active = this.turns.get(agent);
        if (!active)
            return;
        if (event.type === 'assistant/message' || event.type === 'assistant/attempt') {
            if (event.data.turn !== active.turn)
                return;
            const { stream, step } = event.data;
            const usage = (event.type === 'assistant/message' ? event.data.usage : undefined)
                ?? lastAssistantStreamChunk(stream, 'usage')?.usage;
            if (usage)
                active.latest.set(step, usage);
            const first = assistantStreamFirstTokenTime(stream);
            if (first !== undefined)
                active.firstMs ??= Math.max(0, first - active.started);
            return;
        }
        if (event.type !== 'turn/end' || event.data.turn !== active.turn)
            return;
        this.turns.delete(agent);
        if (binding?.engine !== 'deepseek-harness')
            return;
        let input = 0;
        let output = 0;
        for (const usage of active.latest.values()) {
            input += usage.inputTokens + (usage.cacheReadTokens ?? 0) + (usage.cacheWriteTokens ?? 0);
            output += usage.outputTokens;
        }
        return {
            engine: binding.engine, provider: binding.provider, model: binding.model, sessionId: agent.id,
            started: active.started, durationMs: Math.max(0, event.time - active.started), status: event.data.reason.kind,
            ...active.firstMs === undefined ? {} : { firstMs: active.firstMs },
            ...active.latest.size ? { input, output } : {},
        };
    }
}
//# sourceMappingURL=metrics.js.map