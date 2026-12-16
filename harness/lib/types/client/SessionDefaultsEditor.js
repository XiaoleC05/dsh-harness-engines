import { jsx as _jsx, jsxs as _jsxs } from "react/jsx-runtime";
/** Defaults editor for newly created ordinary Sessions. */
import { useMemo, useState } from 'react';
import { NATIVE_ENGINE_ID } from "./route.js";
import css from './EnginePanel.module.css';
function modelKey(row) {
    return JSON.stringify([row.provider, row.id]);
}
function providersOf(engine, nativeModels) {
    if (engine.id === NATIVE_ENGINE_ID)
        return [...new Set(nativeModels.map(row => row.provider))];
    return engine.providers ?? (engine.provider ? [engine.provider] : []);
}
function modelsOf(engine, nativeModels) {
    if (engine === undefined)
        return [];
    const rows = new Map();
    const source = engine.id === NATIVE_ENGINE_ID
        ? nativeModels
        : [...engine.models, ...engine.preferences.models];
    for (const row of source)
        rows.set(modelKey(row), row);
    return [...rows.values()];
}
/** Match a saved provider even while its native catalog has not arrived yet. */
function engineForProvider(provider, engines, nativeModels) {
    if (provider === '')
        return '';
    const external = engines.find(engine => engine.id !== NATIVE_ENGINE_ID
        && providersOf(engine, nativeModels).includes(provider));
    if (external !== undefined)
        return external.id;
    return engines.find(engine => engine.id === NATIVE_ENGINE_ID)?.id ?? '';
}
/** Edit, validate at the host, and persist the defaults applied to a new Session. */
export function SessionDefaultsEditor({ defaults, engines, nativeModels, writable, pending, blocked = false, onEdit, onSave, t, }) {
    const [initial] = useState(() => {
        const selection = defaults.selection;
        const engine = selection === undefined
            ? ''
            : engineForProvider(selection.provider, engines, nativeModels);
        return {
            engine,
            model: selection === undefined ? '' : modelKey({ provider: selection.provider, id: selection.model }),
            effort: selection?.reasoningEffort ?? '',
            collaboration: (defaults.collaboration === undefined ? '' : defaults.collaboration ? 'on' : 'off'),
        };
    });
    const [engineId, setEngineId] = useState(initial.engine);
    const [model, setModel] = useState(initial.model);
    const [effort, setEffort] = useState(initial.effort);
    const [collaboration, setCollaboration] = useState(initial.collaboration);
    const currentEngine = engines.find(entry => entry.id === engineId);
    const modelOptions = useMemo(() => modelsOf(currentEngine, nativeModels), [currentEngine, nativeModels]);
    const selectedModel = modelOptions.find(row => modelKey(row) === model);
    const efforts = selectedModel?.efforts ?? [];
    const unresolved = model !== '' && selectedModel === undefined;
    const preservingInitial = engineId === initial.engine && model === initial.model && defaults.selection !== undefined;
    const dirty = engineId !== initial.engine || model !== initial.model
        || effort !== initial.effort || collaboration !== initial.collaboration;
    const disabled = blocked || !writable || pending;
    const edit = (next) => {
        const value = { engineId, model, effort, collaboration, ...next };
        setEngineId(value.engineId);
        setModel(value.model);
        setEffort(value.effort);
        setCollaboration(value.collaboration);
        onEdit(value.engineId !== initial.engine || value.model !== initial.model
            || value.effort !== initial.effort || value.collaboration !== initial.collaboration);
    };
    const chooseEngine = (id) => {
        const engine = engines.find(entry => entry.id === id);
        const rows = modelsOf(engine, nativeModels);
        const preferred = engine?.preferences.preferred;
        const selected = (preferred === undefined ? undefined : rows.find(row => row.provider === preferred.provider && row.id === preferred.model))
            ?? rows.find(row => row.provider === engine?.provider && row.id === engine.model)
            ?? rows[0];
        edit({ engineId: id, model: selected === undefined ? '' : modelKey(selected), effort: '' });
    };
    const chooseModel = (next) => { edit({ model: next, effort: '' }); };
    const save = (event) => {
        event.preventDefault();
        if (disabled || !dirty || (engineId !== '' && selectedModel === undefined && !preservingInitial))
            return;
        const selection = selectedModel !== undefined ? {
            provider: selectedModel.provider,
            model: selectedModel.id,
            ...effort === '' ? {} : { reasoningEffort: effort },
        } : preservingInitial ? defaults.selection : undefined;
        void onSave({
            ...selection === undefined ? {} : { selection },
            ...collaboration === '' ? {} : { collaboration: collaboration === 'on' },
        });
    };
    return (_jsxs("div", { className: css.editorRoot, children: [_jsxs("div", { children: [_jsx("h3", { id: "console-defaults-title", children: t('console.defaults.title') }), _jsx("p", { className: css.hint, children: t('console.defaults.subtitle') })] }), _jsxs("form", { className: css.defaults, onSubmit: save, children: [_jsxs("fieldset", { className: css.fields, disabled: disabled, children: [_jsxs("label", { children: [t('console.defaults.engine'), _jsxs("select", { value: engineId, onChange: event => { chooseEngine(event.target.value); }, children: [_jsx("option", { value: "", children: t('console.defaults.follow') }), engines.map(engine => _jsx("option", { value: engine.id, children: engine.name }, engine.id))] })] }), _jsxs("label", { children: [t('console.defaults.model'), _jsxs("select", { value: model, disabled: engineId === '' || modelOptions.length === 0, onChange: event => { chooseModel(event.target.value); }, children: [unresolved && _jsx("option", { value: model, children: t('console.defaults.unavailableModel') }), modelOptions.length === 0 && !unresolved && _jsx("option", { value: "", children: t('console.defaults.noModels') }), modelOptions.map(row => _jsx("option", { value: modelKey(row), children: row.provider === currentEngine?.provider ? row.name : row.provider + ' / ' + row.name }, modelKey(row)))] })] }), _jsxs("label", { children: [t('console.defaults.effort'), _jsxs("select", { value: effort, disabled: !selectedModel || efforts.length === 0, onChange: event => { edit({ effort: event.target.value }); }, children: [_jsx("option", { value: "", children: t('console.defaults.modelDefault') }), efforts.map(level => _jsx("option", { value: level, children: level }, level))] })] }), _jsxs("label", { children: [t('console.defaults.collaboration'), _jsxs("select", { value: collaboration, onChange: event => { edit({ collaboration: event.target.value }); }, children: [_jsx("option", { value: "", children: t('console.defaults.collabUnset') }), _jsx("option", { value: "on", children: t('console.defaults.collabOn') }), _jsx("option", { value: "off", children: t('console.defaults.collabOff') })] })] })] }), _jsxs("div", { className: css.bar, children: [_jsx("p", { className: css.hint, children: t('console.defaults.hint') }), dirty && _jsxs("div", { className: css.actions, children: [_jsx("button", { type: "button", disabled: pending || blocked, onClick: () => { edit({ engineId: initial.engine, model: initial.model, effort: initial.effort, collaboration: initial.collaboration }); }, children: t('settings.cancel') }), _jsx("button", { className: css.primary, disabled: disabled || (engineId !== '' && selectedModel === undefined && !preservingInitial), children: t('settings.save') })] })] })] })] }));
}
//# sourceMappingURL=SessionDefaultsEditor.js.map