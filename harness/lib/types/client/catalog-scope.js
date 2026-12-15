import { visibleProviderIds } from "./route.js";
export function registerCatalogScope(ctx, roster, scope) {
    ctx.inject(['modelDirectories'], child => {
        const service = child.modelDirectories;
        child.effect(() => {
            if (typeof service.registerCatalogScope === 'function')
                return service.registerCatalogScope(scope);
            const original = service.directoryFor;
            const wrappers = new WeakMap();
            service.directoryFor = function (sessionId) {
                const directory = original.call(this, sessionId);
                const prior = wrappers.get(directory);
                if (prior)
                    return prior;
                const lock = () => ctx.sessions.binding(sessionId)?.session.projections.faceOf('modelSelectionLock');
                const source = directory.store;
                let previous;
                let key = '';
                let snapshot;
                const getSnapshot = () => {
                    const state = source.getSnapshot();
                    const selected = lock()?.getSnapshot()?.selection;
                    const ids = visibleProviderIds(roster(sessionId), state.current?.provider, state.groups);
                    const next = JSON.stringify([selected ?? null, ids]);
                    if (previous === state && next === key)
                        return snapshot;
                    previous = state;
                    key = next;
                    if (!selected) {
                        snapshot = ids ? { ...state, groups: state.groups.filter(group => ids.includes(group.id)) } : state;
                        return snapshot;
                    }
                    const group = state.groups.find(row => row.id === selected.provider);
                    const model = group?.models.find(row => row.id === selected.model);
                    const reasoning = model?.reasoning;
                    const effort = selected.reasoningEffort ?? reasoning?.defaultEffort;
                    const label = reasoning?.efforts.find(row => row.id === effort)?.name ?? effort;
                    const { reasoning: _reasoning, ...selectedModel } = model ?? { id: selected.model, name: selected.model };
                    snapshot = {
                        ...state, current: selected, groups: group ? [{ ...group, models: [selectedModel] }] : [],
                        ...label === undefined ? {} : { retainedEffort: label },
                        failures: [], pending: null, status: 'ready',
                    };
                    return snapshot;
                };
                const store = {
                    ...source, getSnapshot,
                    subscribe(change) {
                        const disposers = [source.subscribe(change), lock()?.subscribe(change), scope.watch(sessionId, change)];
                        return () => { for (const dispose of disposers)
                            dispose?.(); };
                    },
                };
                // 旧版菜单没有锁定投影。
                const wrapper = new Proxy(directory, {
                    get(target, property) {
                        if (property === 'store')
                            return store;
                        if (property === 'load')
                            return async () => { await target.load(); return getSnapshot(); };
                        if (property === 'select')
                            return (selection) => {
                                if (lock()?.getSnapshot()?.selection) {
                                    return Promise.resolve({ ok: false, error: {
                                            code: 'session/model-locked', message: '当前会话已锁定。请带历史新建会话来切换。', details: {},
                                        } });
                                }
                                return target.select(selection);
                            };
                        const value = Reflect.get(target, property);
                        return typeof value === 'function' ? value.bind(target) : value;
                    },
                });
                wrappers.set(directory, wrapper);
                return wrapper;
            };
            return () => { service.directoryFor = original; };
        }, 'harness: model catalog');
    });
}
//# sourceMappingURL=catalog-scope.js.map