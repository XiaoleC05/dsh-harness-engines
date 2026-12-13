import { jsx as _jsx, jsxs as _jsxs, Fragment as _Fragment } from "react/jsx-runtime";
/** Engine defaults and provider models are profile settings, independent of the conversation lock. */
import { useEffect, useState } from 'react';
import { IconCheckOutlineRegular, IconHubOutlineRegular } from '@deepseek-ai/dsh-client-ui-primitives/client';
import { activeEngine, contextWindowOf, NATIVE_ENGINE_ID, routeSummary } from "./route.js";
import { EngineEditor } from "./EngineEditor.js";
import css from './EnginePanel.module.css';
export const PANEL_ID = 'harness-engines';
export function EnginePanelFrame({ renderSlot }) {
    return _jsx("div", { className: css.frame, children: renderSlot('harness.panel', {}) });
}
export function EnginePanelBody({ sessionId, useProjection, useCatalog, t, actions, selectModel, }) {
    const roster = useProjection('harnessEngines');
    const recorded = useProjection('modelSelection')?.next ?? null;
    const lock = useProjection('modelSelectionLock');
    const catalog = useCatalog(value => value);
    const [doc, setDoc] = useState();
    const [focus, setFocus] = useState();
    const [refresh, setRefresh] = useState(0);
    const [pending, setPending] = useState(true);
    const [editing, setEditing] = useState(false);
    const [notice, setNotice] = useState();
    const [error, setError] = useState();
    useEffect(() => {
        let live = true;
        setPending(true);
        setError(undefined);
        setNotice(undefined);
        void actions.load().then(value => {
            if (live)
                setDoc(value);
        }, () => { if (live)
            setError('settings.loadError'); }).finally(() => {
            if (live)
                setPending(false);
        });
        return () => { live = false; };
    }, [actions, refresh]);
    const engines = doc?.engines ?? catalog?.engines ?? roster?.engines ?? [];
    const selection = sessionId === undefined ? null : lock?.selection ?? recorded;
    const active = selection === null ? undefined : activeEngine(engines, selection.provider);
    const summary = routeSummary({ engines, selection, groups: catalog?.groups ?? [] });
    const locked = lock != null;
    const current = doc?.engines.find(row => row.id === (focus ?? active?.id)) ?? doc?.engines[0];
    const providers = doc?.providers.filter(row => row.engine === current?.id) ?? [];
    const nativeRows = () => (catalog?.groups ?? []).flatMap(group => activeEngine(engines, group.id)?.id === NATIVE_ENGINE_ID
        ? group.models.map(model => {
            const limit = contextWindowOf(model);
            return {
                id: model.id, name: model.name, provider: group.id,
                ...limit && { contextWindow: limit },
                ...model.reasoning?.defaultEffort && { defaultEffort: model.reasoning.defaultEffort },
            };
        }) : []);
    const start = () => {
        setPending(true);
        setError(undefined);
        setNotice(undefined);
    };
    const save = async (preferences) => {
        if (pending || doc?.revision == null)
            return false;
        start();
        try {
            setDoc(await actions.save(preferences, doc.revision));
            setNotice('settings.saved');
            setEditing(false);
            return true;
        }
        catch (reason) {
            const code = reason instanceof Error ? reason.message : '';
            setError(code === 'conflict' ? 'settings.conflict' : code === 'invalid' ? 'settings.invalid' : 'settings.saveError');
            return false;
        }
        finally {
            setPending(false);
        }
    };
    const applyModel = async (row) => {
        if (!selectModel || pending || locked || sessionId === undefined)
            return;
        start();
        try {
            const failure = await selectModel({
                provider: row.provider, model: row.id, ...row.defaultEffort && { reasoningEffort: row.defaultEffort },
            });
            if (failure)
                setError('settings.selectError');
            else
                setNotice('settings.savedSelection');
        }
        catch {
            setError('settings.selectError');
        }
        finally {
            setPending(false);
        }
    };
    const open = async () => {
        start();
        try {
            await actions.openSwitch();
        }
        catch {
            setError('settings.openError');
        }
        finally {
            setPending(false);
        }
    };
    return (_jsxs("section", { className: css.panel, "aria-label": t('panel.title'), children: [_jsxs("header", { className: css.head, children: [_jsxs("div", { className: css.grow, children: [_jsx("h2", { className: css.title, children: t('panel.title') }), _jsx("p", { className: css.hint, children: summary ?? (sessionId ? t('panel.unbound') : t('panel.noSession')) })] }), _jsx("button", { type: "button", disabled: pending || editing, onClick: () => setRefresh(value => value + 1), children: t('settings.refresh') })] }), pending && !doc && _jsx("p", { role: "status", children: t('settings.loading') }), !pending && !error && !engines.length && _jsx("p", { children: t('panel.empty') }), _jsxs("div", { className: css.layout, children: [_jsx("ul", { className: css.list, children: engines.map(engine => {
                            const selected = engine.id === active?.id;
                            const detail = selected && selection
                                ? selection.provider + '/' + selection.model
                                : engine.provider === '' ? t('panel.native') : engine.provider + '/' + engine.model;
                            return (_jsx("li", { "aria-current": selected ? 'true' : undefined, children: _jsxs("button", { type: "button", className: css.option, "aria-pressed": current?.id === engine.id, disabled: !doc || pending || editing, title: editing ? t('settings.pending') : detail, onClick: () => { setFocus(engine.id); setNotice(undefined); setError(undefined); }, children: [_jsxs("span", { className: css.grow, children: [_jsx("strong", { children: engine.name }), _jsx("span", { className: css.detail, children: detail })] }), selected && _jsx("span", { className: css.check, "aria-label": t('settings.current'), children: _jsx(IconCheckOutlineRegular, { size: 15 }) })] }) }, engine.id));
                        }) }), _jsxs("div", { className: css.content, children: [locked && _jsx("p", { className: css.hint, children: t('settings.locked') }), doc?.revision === null && _jsx("p", { className: css.hint, children: t('settings.readonly') }), error && _jsx("p", { role: "alert", className: css.error, children: t(error) }), notice && _jsx("p", { role: "status", className: css.notice, children: t(notice) }), doc && current && _jsxs(_Fragment, { children: [_jsx(EngineEditor, { engine: current, models: current.id === NATIVE_ENGINE_ID ? nativeRows() : current.models, selection: selection, writable: doc.revision !== null, pending: pending, onEdit: dirty => {
                                            if (dirty)
                                                setFocus(current.id);
                                            setEditing(dirty);
                                            setNotice(undefined);
                                            if (error !== 'settings.conflict')
                                                setError(undefined);
                                        }, onSave: save, t: t, ...!locked && selectModel && sessionId !== undefined ? { onSelect: applyModel } : {} }, current.id + '/' + String(doc.revision) + '/' + String(refresh)), (providers.length > 0 || doc.canOpenSwitch) && _jsxs("section", { className: css.switch, children: [_jsxs("div", { className: css.bar, children: [_jsx("h3", { children: "CC Switch" }), doc.canOpenSwitch && _jsx("button", { type: "button", disabled: pending, onClick: () => { void open(); }, children: t('settings.open') })] }), providers.length > 0 && _jsxs(_Fragment, { children: [_jsx("div", { className: css.providers, children: providers.map((row, index) => (_jsxs("span", { "data-active": row.current, children: [row.current && _jsx(IconCheckOutlineRegular, { size: 14 }), row.name, row.current && _jsx("span", { className: css.hint, children: t('settings.current') })] }, index))) }), _jsx("p", { className: css.hint, children: t('settings.providers') })] })] })] })] })] })] }));
}
export function EnginePanelIcon({ size }) {
    return _jsx(IconHubOutlineRegular, { size: size });
}
//# sourceMappingURL=EnginePanel.js.map