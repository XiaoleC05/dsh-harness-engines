import { jsx as _jsx, jsxs as _jsxs } from "react/jsx-runtime";
import { useState } from 'react';
import { formatTokenCount, NATIVE_ENGINE_ID } from "./route.js";
import css from './EnginePanel.module.css';
import { Tooltip } from "./Tooltip.js";
function key(row) { return JSON.stringify([row.provider, row.id]); }
function matches(row, route) {
    return row.provider === route?.provider && row.id === route.model;
}
export function EngineEditor({ engine, models, writable, pending, blocked = false, onEdit, onSave, t }) {
    const native = engine.id === NATIVE_ENGINE_ID;
    const settings = engine.preferences;
    const rows = new Map(models.map(row => [key(row), row]));
    for (const row of settings.models)
        rows.set(key(row), row);
    const list = Array.from(rows.values());
    const initial = list.find(row => matches(row, settings.preferred));
    const initialKey = initial ? key(initial) : '';
    const initialIdle = settings.idleTimeoutMs ? String(settings.idleTimeoutMs / 60000) : '';
    const [preferred, setPreferred] = useState(initialKey);
    const [idle, setIdle] = useState(initialIdle);
    const [edit, setEdit] = useState();
    const [invalid, setInvalid] = useState();
    const dirty = preferred !== initialKey || idle !== initialIdle;
    const change = (model, minutes) => {
        setPreferred(model);
        setIdle(minutes);
        onEdit(model !== initialKey || minutes !== initialIdle);
    };
    const editRow = (row) => {
        setEdit(row);
        setInvalid(undefined);
        onEdit(row !== undefined);
    };
    const saveEngine = (event) => {
        event.preventDefault();
        if (blocked)
            return;
        const chosen = rows.get(preferred);
        void onSave({
            id: engine.id, models: settings.models,
            ...settings.fallback && { fallback: settings.fallback },
            ...settings.switchName && { switchName: settings.switchName },
            ...chosen && { preferred: { provider: chosen.provider, model: chosen.id } },
            ...idle && { idleTimeoutMs: Math.round(Number(idle) * 60_000) },
        });
    };
    const saveModel = (event) => {
        event.preventDefault();
        if (blocked)
            return;
        const fields = new FormData(event.currentTarget);
        const field = (name) => String(fields.get(name) ?? '').trim();
        const id = field('modelId');
        const efforts = [...new Set(field('efforts').split(/[,，\s]+/u).filter(Boolean))];
        const defaultEffort = field('effort');
        const limit = field('window');
        if (!id || (defaultEffort && !efforts.includes(defaultEffort)) ||
            (limit && (!Number.isSafeInteger(Number(limit)) || Number(limit) < 1))) {
            setInvalid('settings.invalid');
            return;
        }
        const row = {
            id, provider: field('provider'), name: field('displayName') || id, efforts,
            inputModalities: fields.has('image') ? ['text', 'image'] : ['text'],
            ...limit && { contextWindow: Number(limit) },
            ...defaultEffort && { defaultEffort },
        };
        if (edit === 'add' && rows.has(key(row))) {
            setInvalid('settings.duplicate');
            return;
        }
        setInvalid(undefined);
        void onSave({ ...settings, models: [...settings.models.filter(m => key(m) !== key(row)), row] })
            .then(saved => { if (saved)
            setEdit(undefined); });
    };
    const remove = (row, original) => {
        if (blocked)
            return;
        const { preferred: choice, ...rest } = settings;
        void onSave({
            ...rest, ...choice && (original || !matches(row, choice)) && { preferred: choice },
            models: settings.models.filter(m => key(m) !== key(row)),
        });
    };
    const form = (row) => {
        const original = row && models.some(m => key(m) === key(row));
        const override = row && settings.models.some(m => key(m) === key(row));
        return (_jsxs("form", { className: css.editor, onSubmit: saveModel, children: [_jsxs("fieldset", { className: css.fields, disabled: blocked || pending, children: [_jsxs("label", { children: [t('settings.provider'), _jsx("select", { name: "provider", defaultValue: row?.provider ?? engine.provider, children: (row ? [row.provider] : engine.providers ?? [engine.provider]).map(p => _jsx("option", { children: p }, p)) })] }), _jsxs("label", { children: [t('settings.modelId'), _jsx("input", { name: "modelId", required: true, maxLength: 256, readOnly: !!row, defaultValue: row?.id, autoFocus: !row })] }), _jsxs("label", { children: [t('settings.name'), _jsx("input", { name: "displayName", maxLength: 256, defaultValue: row?.name, autoFocus: !!row })] }), _jsxs("label", { children: [t('settings.window'), _jsx("input", { name: "window", type: "number", min: "1", step: "1", placeholder: t('settings.auto'), defaultValue: row?.contextWindow })] }), _jsxs("label", { children: [t('settings.efforts'), _jsx("input", { name: "efforts", placeholder: "low, medium, high", defaultValue: row?.efforts?.join(', ') })] }), _jsxs("label", { children: [t('settings.effort'), _jsx("input", { name: "effort", maxLength: 256, placeholder: t('settings.auto'), defaultValue: row?.defaultEffort })] }), _jsxs("label", { className: css.checkbox, children: [_jsx("input", { name: "image", type: "checkbox", defaultChecked: row?.inputModalities?.includes('image') }), t('settings.image')] })] }), invalid && _jsx("p", { role: "alert", className: css.error, children: t(invalid) }), _jsxs("div", { className: css.actions, children: [override && _jsx("button", { type: "button", className: css.remove, disabled: blocked || pending || !writable, onClick: () => remove(row, !!original), children: t(original ? 'settings.reset' : 'settings.remove') }), _jsx("button", { type: "button", disabled: blocked || pending, onClick: () => editRow(), children: t('settings.cancel') }), _jsx("button", { className: css.primary, disabled: blocked || pending || !writable, children: t('settings.save') })] })] }));
    };
    return (_jsxs("div", { className: css.editorRoot, children: [_jsxs("form", { className: css.defaults, onSubmit: saveEngine, children: [_jsxs("h3", { children: [engine.name, " \u00B7 ", t('settings.engine')] }), _jsxs("fieldset", { className: css.fields, disabled: blocked || !writable || pending || !!edit, children: [_jsxs("label", { children: [t('settings.default'), _jsxs("select", { value: preferred, onChange: e => change(e.target.value, idle), children: [_jsx("option", { value: "", children: t('settings.follow') }), list.map(row => (_jsx("option", { value: key(row), children: row.provider === engine.provider ? row.name : row.provider + ' / ' + row.name }, key(row))))] })] }), !native && _jsxs("label", { children: [t('settings.idle'), _jsx("input", { type: "number", min: 1 / 60_000, step: "any", max: 2_147_483_647 / 60_000, placeholder: String((engine.idleTimeoutMs ?? 0) / 60_000), value: idle, onChange: e => change(preferred, e.target.value) })] })] }), _jsx("p", { className: css.hint, children: t('settings.applies') }), dirty && _jsxs("div", { className: css.actions, children: [_jsx("button", { type: "button", disabled: blocked || pending, onClick: () => change(initialKey, initialIdle), children: t('settings.cancel') }), _jsx("button", { className: css.primary, disabled: blocked || pending, children: t('settings.save') })] })] }), _jsxs("section", { children: [_jsxs("div", { className: css.bar, children: [_jsxs("h3", { children: [t('settings.models'), " ", _jsx("span", { className: css.count, children: list.length })] }), !native && writable && _jsxs("button", { type: "button", disabled: blocked || pending || !!edit || dirty, onClick: () => editRow('add'), children: ["+ ", t('settings.add')] })] }), edit === 'add' && form(), !list.length && _jsx("p", { className: css.hint, children: t('settings.noModels') }), list.map(row => (_jsxs("div", { className: css.model, children: [_jsxs("div", { className: css.bar, children: [_jsxs("div", { className: css.grow, children: [_jsx("strong", { children: row.name }), _jsxs("span", { className: css.detail, children: [row.provider, "/", row.id] })] }), _jsx(Tooltip, { label: row.contextWindow ? t('context.limit', { limit: row.contextWindow.toLocaleString() }) : undefined, side: "top", delayMs: 250, maxWidth: 280, children: _jsxs("span", { className: css.limit, children: [row.contextWindow ? formatTokenCount(row.contextWindow) : '—', row.defaultEffort && _jsx("span", { className: css.detail, children: row.defaultEffort })] }) }), matches(row, settings.preferred) && _jsx("span", { className: css.check, children: t('settings.defaultBadge') }), writable && !native && _jsx("button", { type: "button", className: css.quiet, disabled: blocked || pending || dirty || !!edit, onClick: () => editRow(row), children: t('settings.edit') })] }), edit && edit !== 'add' && key(row) === key(edit) && form(row)] }, key(row))))] })] }));
}
//# sourceMappingURL=EngineEditor.js.map