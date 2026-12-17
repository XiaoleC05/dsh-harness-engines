import { ENGINE_CENTER_ENTRIES, isEngineCenterRegistered } from "./engine-center-data.js";
import { NATIVE_ENGINE_ID } from "./route.js";
/** Parse a receipt without trusting an arbitrary RPC result. */
export function asEngineProbeReceipt(value) {
    if (typeof value !== 'object' || value === null)
        return undefined;
    const accepted = Reflect.get(value, 'accepted');
    const completed = Reflect.get(value, 'completed');
    const upstreamConfirmed = Reflect.get(value, 'upstreamConfirmed');
    const message = Reflect.get(value, 'message');
    if (typeof accepted !== 'boolean' || typeof completed !== 'boolean' || typeof upstreamConfirmed !== 'boolean'
        || typeof message !== 'string' || message.trim() === '')
        return undefined;
    return { accepted, completed, upstreamConfirmed, message };
}
/** List host catalog sessions in host order; no session is selected implicitly. */
export function probeSessionOptions(list) {
    if (list === undefined)
        return [];
    const options = [];
    for (const id of list.ids) {
        const row = list.byId[id];
        if (row === undefined || row.id !== id)
            continue;
        const title = row.displayTitle.trim();
        const label = title !== '' && title !== id ? title + ' · ' + id : id;
        options.push({ id, label });
    }
    return options;
}
function providersOf(choice) {
    if (choice.providers !== undefined)
        return [...choice.providers];
    return choice.provider === '' ? [] : [choice.provider];
}
/** Build target choices from the public model catalog snapshot; the current engine is selected by the page. */
export function probeEngineOptions(catalog) {
    const choices = catalog?.engines ?? [];
    const groups = catalog?.groups ?? [];
    const byId = new Map(choices.map(choice => [choice.id, choice]));
    const externalProviders = new Set(choices.filter(choice => choice.id !== NATIVE_ENGINE_ID).flatMap(providersOf));
    return ENGINE_CENTER_ENTRIES.filter(isEngineCenterRegistered).map((entry) => {
        // Engine ids and engine-center entry ids differ for Kimi Code (kimi-code vs kimi-code-cli).
        const choice = byId.get(entry.id === 'kimi-code-cli' ? 'kimi-code' : entry.id);
        const providers = new Set(choice === undefined ? [] : providersOf(choice));
        if (entry.id === NATIVE_ENGINE_ID && providers.size === 0) {
            for (const group of groups)
                if (!externalProviders.has(group.id))
                    providers.add(group.id);
        }
        const models = [];
        const seen = new Set();
        const add = (provider, model, label) => {
            if (provider === '' || model === '')
                return;
            const key = JSON.stringify([provider, model]);
            if (seen.has(key))
                return;
            seen.add(key);
            models.push({ key, provider, model, label });
        };
        if (choice !== undefined) {
            for (const group of groups) {
                if (!providers.has(group.id))
                    continue;
                for (const row of group.models) {
                    const name = row.name.trim() !== '' && row.name !== row.id ? row.name + ' (' + row.id + ')' : row.id;
                    add(group.id, row.id, group.id + ' · ' + name);
                }
            }
            if (choice.provider !== '' && choice.model !== '')
                add(choice.provider, choice.model, choice.provider + ' · ' + choice.model);
        }
        const preferred = choice === undefined ? undefined
            : models.find(row => row.provider === choice.provider && row.model === choice.model);
        const defaultOption = preferred ?? models[0];
        return {
            id: entry.id, name: entry.name, models,
            ...(defaultOption === undefined ? {} : { defaultKey: defaultOption.key }),
        };
    });
}
//# sourceMappingURL=engine-center-probe.js.map