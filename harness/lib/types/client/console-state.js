import { activeEngine, NATIVE_ENGINE_ID } from "./route.js";
function installedTone(value) {
    const text = value.trim();
    if (/未找到|检测失败|失败|错误/u.test(text))
        return 'error';
    if (['已安装', '已加载', '由宿主管理'].includes(text))
        return 'ok';
    return 'unknown';
}
function authTone(value) {
    const text = value.trim();
    if (['已登录', '由 DSH 管理'].includes(text))
        return 'ok';
    if (/无法确认|未验证|需由引擎确认/u.test(text))
        return 'warn';
    if (/请登录|请检查|失败/u.test(text))
        return 'error';
    return 'unknown';
}
function networkTone(value) {
    const text = value.trim();
    if (text.startsWith('地址可达'))
        return 'ok';
    if (/服务异常|连接失败|未配置服务地址|需检查地址|失败/u.test(text))
        return 'error';
    if (/未知|已取消/u.test(text))
        return 'unknown';
    return 'unknown';
}
function modelsTone(value) {
    const text = value.trim();
    if (/^(已配置 |目录中有 |本机已列出 |已发现可用配置)/u.test(text))
        return 'ok';
    if (/不在目录|未列出|请检查|失败/u.test(text))
        return 'error';
    return 'unknown';
}
/** 一行检测的四个维度各自保留语义，整体取最严重的已知状态。 */
export function assessCheck(row) {
    const fields = [
        { key: 'installed', value: row.installed, tone: installedTone(row.installed) },
        { key: 'auth', value: row.auth, tone: authTone(row.auth) },
        { key: 'network', value: row.network, tone: networkTone(row.network) },
        { key: 'models', value: row.models, tone: modelsTone(row.models) },
    ];
    const tone = fields.some(field => field.tone === 'error')
        ? 'critical'
        : fields.some(field => field.tone === 'warn') ? 'warn'
            : fields.every(field => field.tone === 'ok') ? 'ok' : 'unknown';
    return { name: row.name, tone, fields };
}
export function summarizeHealth(rows) {
    if (!rows?.length)
        return { total: 0, healthy: 0, warning: 0, critical: 0, unknown: 0, state: 'pending' };
    const assessments = rows.map(assessCheck);
    const healthy = assessments.filter(row => row.tone === 'ok').length;
    const critical = assessments.filter(row => row.tone === 'critical').length;
    const warning = assessments.filter(row => row.tone === 'warn').length;
    const unknown = assessments.length - healthy - warning - critical;
    const state = critical > 0 ? 'critical' : warning > 0 ? 'warning' : unknown > 0 ? 'unknown' : 'ok';
    return { total: assessments.length, healthy, warning, critical, unknown, state };
}
/** 与引擎编辑器相同：内置目录加用户覆盖，仅统计实际可选模型。 */
export function countAvailableModels(engines, catalog) {
    const groups = catalog?.groups ?? [];
    if (!engines?.length) {
        if (!catalog)
            return undefined;
        const pairs = new Set();
        for (const group of groups)
            for (const model of group.models)
                pairs.add(JSON.stringify([group.id, model.id]));
        return pairs.size;
    }
    const pairs = new Set();
    for (const engine of engines) {
        const rows = [...engine.models, ...engine.preferences.models];
        for (const row of rows)
            pairs.add(JSON.stringify([row.provider, row.id]));
        if (engine.id === NATIVE_ENGINE_ID) {
            for (const group of groups) {
                if (activeEngine(engines, group.id)?.id !== NATIVE_ENGINE_ID)
                    continue;
                for (const model of group.models)
                    pairs.add(JSON.stringify([group.id, model.id]));
            }
        }
    }
    return pairs.size;
}
export function callOutcome(status) {
    if (status === 'completed')
        return 'completed';
    if (status === 'failed' || status === 'error' || status === 'max-tokens')
        return 'issue';
    if (status === 'cancelled' || status === 'aborted')
        return 'cancelled';
    return 'other';
}
export function summarizeMetrics(metrics) {
    let completed = 0;
    let issues = 0;
    let cancelled = 0;
    let other = 0;
    let costUsd = 0;
    let hasCost = false;
    let input = 0;
    let output = 0;
    let hasTokens = false;
    for (const row of metrics) {
        const outcome = callOutcome(row.status);
        if (outcome === 'completed')
            completed++;
        else if (outcome === 'issue')
            issues++;
        else if (outcome === 'cancelled')
            cancelled++;
        else
            other++;
        if (typeof row.costUsd === 'number' && Number.isFinite(row.costUsd) && row.costUsd >= 0) {
            costUsd += row.costUsd;
            hasCost = true;
        }
        if (typeof row.input === 'number' && Number.isFinite(row.input) && row.input >= 0) {
            input += row.input;
            hasTokens = true;
        }
        if (typeof row.output === 'number' && Number.isFinite(row.output) && row.output >= 0) {
            output += row.output;
            hasTokens = true;
        }
    }
    const total = metrics.length;
    return {
        total, completed, issues, cancelled, other, costUsd, hasCost, input, output, hasTokens,
        ...total > 0 ? { successRate: Math.round(completed / total * 100) } : {},
    };
}
export function formatDuration(ms) {
    if (ms === undefined || !Number.isFinite(ms) || ms < 0)
        return '—';
    if (ms < 1000)
        return Math.round(ms) + ' ms';
    const seconds = ms / 1000;
    return (seconds < 10 ? seconds.toFixed(2) : seconds < 100 ? seconds.toFixed(1) : seconds.toFixed(0)) + ' s';
}
export function formatCount(value) {
    if (value === undefined || !Number.isFinite(value) || value < 0)
        return '—';
    return Math.round(value).toLocaleString('en-US');
}
export function formatCost(cost) {
    if (cost === undefined || !Number.isFinite(cost) || cost < 0)
        return '—';
    if (cost === 0)
        return '$0.00000';
    if (cost < 0.00001)
        return '< $0.00001';
    return cost >= 1 ? '$' + cost.toFixed(2) : '$' + cost.toFixed(5);
}
export function formatClock(timestamp) {
    if (timestamp === undefined || !Number.isFinite(timestamp))
        return '—';
    const date = new Date(timestamp);
    if (Number.isNaN(date.getTime()))
        return '—';
    return [date.getHours(), date.getMinutes(), date.getSeconds()]
        .map(part => String(part).padStart(2, '0')).join(':');
}
export function shortId(id) {
    if (!id)
        return '—';
    return id.length <= 12 ? id : id.slice(0, 8) + '…';
}
//# sourceMappingURL=console-state.js.map