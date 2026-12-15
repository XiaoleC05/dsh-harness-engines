import { jsx as _jsx, jsxs as _jsxs } from "react/jsx-runtime";
import { useEffect, useRef, useState } from 'react';
import css from './Operations.module.css';
const errors = {
    invalid: '请检查选中的模型或输入内容。',
    'no-process': '目标进程已结束，请刷新后重试。',
    'invalid-engine': '请检查引擎标识是否重复，并确认 ACP 插件已加载。',
    'unsupported-provider': '仅支持名称唯一、已配置 API 密钥和有效服务地址的供应商。',
    'subagents-unavailable': '本机未启用 DSH 子代理。',
    'fork-selection': '已创建会话，但选择模型失败，请在新会话中重新选择。',
    readonly: '当前配置只读。', conflict: '配置已变化，请刷新再试。',
    unsupported: '该引擎在当前状态下不支持此操作。',
    unavailable: '宿主服务暂不可用，请稍后重试。',
    forbidden: '当前权限不允许这项操作。',
};
const states = {
    completed: '完成', cancelled: '已取消', failed: '失败', error: '失败', 'max-tokens': '达到上限',
};
export function Operations(props) {
    if (!props.request || !props.current)
        return null;
    return _jsx(Controls, { ...props, request: props.request, current: props.current }, JSON.stringify([props.sessionId, props.current.id]));
}
/** 受控工具区：快照与检测由控制台统一获取，这里只提交显式目标的操作。 */
function Controls({ request, sessionId, current, engines, providers, snapshot, refresh, editing }) {
    const [results, setResults] = useState([]);
    const [pending, setPending] = useState('');
    const active = useRef(null);
    const alive = useRef(true);
    const [feedback, setFeedback] = useState('');
    const [error, setError] = useState('');
    const [target, setTarget] = useState('');
    const [probeTarget, setProbeTarget] = useState('');
    const [selection, setSelection] = useState([]);
    const [roles, setRoles] = useState({});
    const [mode, setMode] = useState('compare');
    const [prompt, setPrompt] = useState('');
    const [steer, setSteer] = useState('');
    const id = current.id;
    const options = engines.flatMap(engine => {
        const merged = new Map([...engine.models, ...engine.preferences.models].map(row => [JSON.stringify([row.provider, row.id]), row]));
        return [...merged].map(([key, row]) => ({
            key, label: engine.name + ' · ' + row.name + ' (' + row.provider + ')',
            route: { provider: row.provider, model: row.id },
        }));
    });
    const route = options.find(option => option.key === target)?.route;
    const probeRoute = options.find(option => option.key === probeTarget)?.route;
    useEffect(() => {
        alive.current = true;
        return () => {
            alive.current = false;
            active.current?.abort();
        };
    }, []);
    const act = async (method, data, success = '') => {
        if (pending || active.current)
            return;
        const controller = new AbortController();
        const cancellable = ['probe', 'collaborate'].includes(method);
        if (cancellable)
            active.current = controller;
        setError('');
        setPending(method);
        setFeedback('');
        if (method === 'collaborate')
            setResults([]);
        try {
            const result = cancellable ? await request(method, data, controller.signal) : await request(method, data);
            controller.signal.throwIfAborted();
            if (!alive.current)
                return;
            if (method === 'collaborate')
                setResults(result);
            if (method === 'steer')
                setSteer('');
            if (['provider', 'fallback', 'add-engine', 'remove-engine'].includes(method))
                refresh();
            setFeedback(method === 'probe' ? String(result) : success);
        }
        catch (reason) {
            if (!alive.current)
                return;
            if (controller.signal.aborted) {
                setFeedback('已取消。');
                return;
            }
            const code = reason instanceof Error ? reason.message : '';
            setError(errors[code] ?? (method === 'fork'
                ? '无法创建分支。请先完成一轮对话，再检查目标模型。' : '操作失败，请检查引擎连接和权限。'));
        }
        finally {
            if (alive.current) {
                active.current = null;
                setPending('');
            }
        }
    };
    const add = (event) => {
        event.preventDefault();
        const fields = new FormData(event.currentTarget);
        const get = (key) => String(fields.get(key) ?? '').trim();
        void act('add-engine', { id: 'acp-' + get('id'), name: get('name'), command: get('command'), model: get('model'),
            args: get('args').split(/\r?\n/u).map(item => item.trim()).filter(Boolean) }, '引擎已添加。');
    };
    const live = snapshot?.current;
    const busy = !!pending;
    const savingDisabled = busy || editing;
    const fallback = snapshot?.fallback;
    return _jsxs("section", { className: css.root, "aria-label": "\u5F15\u64CE\u8FD0\u7EF4\u5DE5\u5177", children: [['probe', 'collaborate'].includes(pending) && _jsx("div", { className: css.line, children: _jsx("button", { type: "button", onClick: () => active.current?.abort(), children: pending === 'collaborate' ? '取消协作' : '取消实测' }) }), live?.capabilities?.includes('compact') && _jsx("div", { className: css.line, children: _jsx("button", { type: "button", disabled: busy || live.busy || !sessionId, onClick: () => { void act('compact', { sessionId }, '已请求压缩目标会话的上下文。'); }, children: "\u538B\u7F29\u76EE\u6807\u4F1A\u8BDD\u4E0A\u4E0B\u6587" }) }), sessionId && live?.modes?.length && live.capabilities?.includes('setMode') ? _jsxs("label", { children: ["\u76EE\u6807\u4F1A\u8BDD\u6A21\u5F0F", _jsxs("select", { value: live.mode ?? '', disabled: busy || live.busy, onChange: e => { void act('mode', { sessionId, value: e.target.value }); }, children: [_jsx("option", { value: "", disabled: true, children: "\u5207\u6362\u6A21\u5F0F" }), live.modes.map(m => _jsx("option", { children: m }, m))] })] }) : null, sessionId && live?.busy && live.capabilities?.includes('steer') && _jsxs("div", { className: css.line, children: [_jsx("input", { placeholder: "\u8865\u5145\u76EE\u6807\u4F1A\u8BDD\u7684\u5F53\u524D\u6307\u4EE4", "aria-label": "\u8865\u5145\u5F53\u524D\u6307\u4EE4", value: steer, onChange: e => setSteer(e.target.value) }), _jsx("button", { type: "button", disabled: busy || !steer.trim(), onClick: () => { void act('steer', { sessionId, value: steer }, '已追加到目标会话。'); }, children: "\u8FFD\u52A0" })] }), !sessionId && _jsx("p", { className: css.note, children: "\u5148\u5728\u63A7\u5236\u53F0\u9009\u62E9\u76EE\u6807\u4F1A\u8BDD\uFF0C\u4F1A\u8BDD\u7EA7\u64CD\u4F5C\u624D\u4F1A\u542F\u7528\u3002" }), error && _jsx("p", { role: "alert", children: error }), feedback && _jsx("p", { role: "status", children: feedback }), snapshot?.recovery && _jsxs("button", { type: "button", disabled: busy, onClick: () => { void act('open', snapshot.recovery); }, children: ["\u6253\u5F00\u5DF2\u51C6\u5907\u7684\u5907\u7528\u4F1A\u8BDD \u00B7 ", snapshot.recovery.model] }), providers.length > 0 && ['codex', 'claude-code'].includes(id) && _jsxs("label", { children: [current.name, " \u65B0\u8FDB\u7A0B\u4F7F\u7528\u7684\u4F9B\u5E94\u5546", _jsxs("select", { disabled: savingDisabled, value: snapshot?.selected ?? '', onChange: e => {
                            void act('provider', { id, value: e.target.value || null }, '设置已保存，新进程生效。');
                        }, children: [_jsx("option", { value: "", children: "\u8DDF\u968F CC Switch" }), providers.map((p, i) => _jsx("option", { value: p.name, children: p.name }, i))] })] }), _jsxs("details", { children: [_jsx("summary", { children: "\u5E26\u5386\u53F2\u5207\u6362\u6A21\u578B\u4E0E\u6545\u969C\u6062\u590D" }), _jsx("p", { children: "\u65B0\u4F1A\u8BDD\u4FDD\u7559\u6700\u8FD1\u7684\u6587\u5B57\u8BB0\u5F55\u3002\u6545\u969C\u6062\u590D\u65F6\u8BF7\u786E\u8BA4\u64CD\u4F5C\u8FDB\u5EA6\uFF0C\u518D\u53D1\u7EED\u63A5\u6307\u4EE4\u3002\u76EE\u6807\u548C\u9ED8\u8BA4\u503C\u5C5E\u4E8E\u6240\u9009\u5F15\u64CE\u3002" }), _jsxs("select", { "aria-label": "\u76EE\u6807\u6A21\u578B", value: target, onChange: e => setTarget(e.target.value), children: [_jsx("option", { value: "", children: "\u8BF7\u9009\u62E9\u6A21\u578B" }), options.map(o => _jsx("option", { value: o.key, children: o.label }, o.key))] }), _jsxs("div", { className: css.line, children: [_jsx("button", { type: "button", disabled: busy || !sessionId || !route, onClick: () => { void act('fork', { sessionId, ...route }); }, children: "\u5E26\u5386\u53F2\u65B0\u5EFA\u4F1A\u8BDD" }), _jsx("button", { type: "button", disabled: savingDisabled || !route, onClick: () => { void act('fallback', { id, value: route }, '备用模型已保存。'); }, children: "\u8BBE\u4E3A\u5907\u7528" })] }), fallback && _jsxs("label", { className: css.line, children: [_jsx("input", { type: "checkbox", checked: !!fallback.automatic, disabled: savingDisabled, onChange: e => {
                                    void act('fallback', { id, value: { ...fallback, automatic: e.target.checked } }, '故障恢复设置已保存。');
                                } }), "\u51FA\u9519\u65F6\u81EA\u52A8\u65B0\u5EFA\u5907\u7528\u4F1A\u8BDD\uFF0C\u7B49\u6211\u53D1\u9001\u540E\u518D\u7EE7\u7EED"] }), fallback && _jsxs("div", { className: css.line, children: [_jsxs("button", { type: "button", disabled: busy || !sessionId, onClick: () => { void act('fork', { sessionId, ...fallback }); }, children: ["\u7528 ", fallback.model, " \u7EED\u804A"] }), _jsx("button", { type: "button", disabled: savingDisabled, onClick: () => { void act('fallback', { id, value: null }); }, children: "\u6E05\u9664\u5907\u7528" })] })] }), _jsxs("details", { children: [_jsx("summary", { children: "\u5B9E\u6D4B\u6A21\u578B" }), _jsx("p", { children: "\u53EA\u53D1\u9001\u56FA\u5B9A\u77ED\u53E5\uFF0C\u8981\u6C42\u56DE\u590D OK\u3002\u4F1A\u4F7F\u7528\u4F9B\u5E94\u5546\u989D\u5EA6\uFF0C\u4E0D\u9644\u5E26\u76EE\u6807\u4F1A\u8BDD\u7684\u5BF9\u8BDD\u5185\u5BB9\u3002" }), _jsxs("label", { children: ["\u5B9E\u6D4B\u6A21\u578B", _jsxs("select", { value: probeTarget, disabled: busy, onChange: e => setProbeTarget(e.target.value), children: [_jsx("option", { value: "", children: "\u8BF7\u9009\u62E9\u6A21\u578B" }), options.map(o => _jsx("option", { value: o.key, children: o.label }, o.key))] })] }), _jsx("button", { type: "button", disabled: busy || !sessionId || !probeRoute, onClick: () => { void act('probe', { sessionId, ...probeRoute }); }, children: pending === 'probe' ? '等待模型回复…' : '发送测试短句' }), !sessionId && _jsx("p", { className: css.note, children: "\u9700\u8981\u5148\u9009\u62E9\u76EE\u6807\u4F1A\u8BDD\u3002" })] }), _jsxs("details", { children: [_jsx("summary", { children: "\u591A\u6A21\u578B\u5BF9\u6BD4\u4E0E\u534F\u4F5C" }), _jsx("p", { children: "\u9009\u62E9 2 \u5230 4 \u4E2A\u6A21\u578B\u3002\u6309\u52FE\u9009\u987A\u5E8F\u590D\u6838\u3002\u5404\u6A21\u578B\u5171\u7528\u5DE5\u4F5C\u76EE\u5F55\uFF0C\u5E76\u884C\u4EFB\u52A1\u8BF7\u907F\u514D\u4FEE\u6539\u540C\u4E00\u6587\u4EF6\u3002\u79BB\u5F00\u8FD0\u7EF4\u5206\u533A\u4F1A\u53D6\u6D88\u672C\u6B21\u534F\u4F5C\u3002" }), mode === 'assign' && _jsx("p", { children: "\u6BCF\u884C\u4E00\u4E2A\u4EFB\u52A1\uFF0C\u53EF\u7528 [\u4EE3\u7801]\u3001[\u6587\u6863]\u3001[\u5BA1\u67E5] \u6216 [\u901A\u7528] \u6307\u5B9A\u7C7B\u578B\u3002\u540C\u7C7B\u6309\u8FD1\u671F\u8017\u65F6\u5206\u914D\u3002" }), _jsxs("select", { "aria-label": "\u5206\u5DE5\u65B9\u5F0F", disabled: busy, value: mode, onChange: e => setMode(e.target.value), children: [_jsx("option", { value: "compare", children: "\u540C\u9898\u5BF9\u6BD4" }), _jsx("option", { value: "assign", children: "\u81EA\u52A8\u5206\u914D\uFF0C\u6BCF\u884C\u4E00\u4E2A\u4EFB\u52A1" }), _jsx("option", { value: "relay", children: "\u4F9D\u6B21\u590D\u6838" })] }), _jsx("div", { className: css.scroll, children: options.map(o => _jsxs("div", { className: css.line, children: [_jsxs("label", { children: [_jsx("input", { type: "checkbox", disabled: busy || (selection.length >= 4 && !selection.includes(o.key)), checked: selection.includes(o.key), onChange: e => setSelection(e.target.checked ? [...selection, o.key] : selection.filter(k => k !== o.key)) }), o.label] }), mode === 'assign' && selection.includes(o.key) && _jsxs("select", { "aria-label": o.label + ' 的任务类型', value: roles[o.key] ?? '', onChange: e => setRoles({ ...roles, [o.key]: e.target.value }), disabled: busy, children: [_jsx("option", { value: "", children: "\u4E0D\u9650" }), _jsx("option", { value: "code", children: "\u4EE3\u7801" }), _jsx("option", { value: "review", children: "\u5BA1\u67E5" }), _jsx("option", { value: "docs", children: "\u6587\u6863" }), _jsx("option", { value: "general", children: "\u901A\u7528" })] })] }, o.key)) }), _jsx("textarea", { "aria-label": "\u534F\u4F5C\u4EFB\u52A1", rows: 3, value: prompt, disabled: busy, placeholder: "\u8F93\u5165\u4EFB\u52A1", onChange: e => setPrompt(e.target.value) }), _jsx("button", { type: "button", disabled: !sessionId || busy || selection.length < 2 || !prompt.trim(), onClick: () => {
                            const routes = selection.flatMap(key => {
                                const option = options.find(o => o.key === key);
                                if (!option)
                                    return [];
                                const prefer = mode === 'assign' ? roles[key] : undefined;
                                return [{ ...option.route, ...prefer ? { prefer } : {} }];
                            });
                            void act('collaborate', { sessionId, prompt, mode, routes });
                        }, children: pending === 'collaborate' ? '协作中…' : '开始' }), !sessionId && _jsx("p", { className: css.note, children: "\u9700\u8981\u5148\u9009\u62E9\u76EE\u6807\u4F1A\u8BDD\u3002" }), results.map((row, i) => _jsxs("article", { className: css.item, children: [_jsxs("strong", { children: [row.model, " \u00B7 ", states[row.status] ?? row.status] }), mode === 'assign' && _jsx("p", { children: row.task }), _jsx("pre", { children: row.text })] }, i))] }), _jsxs("details", { children: [_jsx("summary", { children: "\u6DFB\u52A0 ACP \u5F15\u64CE" }), _jsxs("form", { onSubmit: add, className: css.form, children: [_jsxs("label", { children: ["\u6807\u8BC6", _jsx("input", { required: true, name: "id", pattern: "[a-z][a-z0-9\\-]{0,42}", placeholder: "my-engine" })] }), _jsxs("label", { children: ["\u663E\u793A\u540D", _jsx("input", { required: true, name: "name" })] }), _jsxs("label", { children: ["\u542F\u52A8\u7A0B\u5E8F", _jsx("input", { required: true, name: "command", placeholder: "\u53EF\u6267\u884C\u6587\u4EF6\u8DEF\u5F84" })] }), _jsxs("label", { children: ["\u542F\u52A8\u53C2\u6570", _jsx("textarea", { rows: 2, name: "args", placeholder: "\u6BCF\u884C\u4E00\u4E2A\u53C2\u6570\uFF0C\u8BF7\u52FF\u586B\u5199\u5BC6\u94A5" })] }), _jsxs("label", { children: ["\u6A21\u578B ID", _jsx("input", { required: true, name: "model" })] }), _jsx("button", { type: "submit", disabled: savingDisabled, children: "\u6DFB\u52A0\u5F15\u64CE" })] }), snapshot?.isCustom && _jsxs("button", { type: "button", disabled: savingDisabled, onClick: () => {
                            if (window.confirm('移除 ' + current.name + ' 并停止其进程？'))
                                void act('remove-engine', id);
                        }, children: ["\u79FB\u9664 ", current.name] })] })] });
}
//# sourceMappingURL=Operations.js.map