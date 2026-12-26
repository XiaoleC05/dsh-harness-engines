/**
 * Bilingual copy for the external engine tool card. Every key begins with
 * `tool.` so the host dictionary can spread these directly into the harness
 * namespace; zh is the key-set source of truth and en must stay complete.
 */
declare const zh: {
    readonly 'tool.variant.execute': "执行";
    readonly 'tool.variant.edit': "编辑";
    readonly 'tool.variant.read': "读取";
    readonly 'tool.variant.search': "搜索";
    readonly 'tool.variant.web': "网页";
    readonly 'tool.variant.generic': "工具";
    readonly 'tool.engine.codex': "Codex";
    readonly 'tool.engine.claude': "Claude Code";
    readonly 'tool.engine.acp': "ACP";
    readonly 'tool.engine.pi': "Pi";
    readonly 'tool.engine.unknown': "外部引擎";
    readonly 'tool.status.running': "运行中";
    readonly 'tool.status.completed': "已完成";
    readonly 'tool.status.failed': "失败";
    readonly 'tool.status.pending': "待处理";
    readonly 'tool.duration': "耗时 {duration}";
    readonly 'tool.exitCode': "退出码 {code}";
    readonly 'tool.signal': "信号 {signal}";
    readonly 'tool.expand': "展开";
    readonly 'tool.collapse': "收起";
    readonly 'tool.toggleAria': "展开或收起 {title}";
    readonly 'tool.error': "错误";
    readonly 'tool.detail.empty': "没有可显示的细节";
    readonly 'tool.section.input': "输入";
    readonly 'tool.section.output': "输出";
    readonly 'tool.rawInput': "原始输入";
    readonly 'tool.rawOutput': "原始输出";
    readonly 'tool.noInput': "无输入";
    readonly 'tool.noOutput': "无输出";
    readonly 'tool.noReturn': "无返回内容";
    readonly 'tool.truncated': "已截断";
    readonly 'tool.truncatedHint': "已截断：仅显示前 {max} 个字符（共 {total} 个字符）";
    readonly 'tool.copy': "复制";
    readonly 'tool.copied': "已复制";
    readonly 'tool.collapseAria': "收起";
    readonly 'tool.expandAria': "展开其余 {hidden} 行";
    readonly 'tool.expandRest': "展开其余 {hidden} 行";
    readonly 'tool.code.label': "代码";
    readonly 'tool.code.wrap': "自动换行";
    readonly 'tool.code.unwrap': "不换行";
    readonly 'tool.term.commandLine': "第 {line} 行命令";
    readonly 'tool.term.signal': "信号 {signal}";
    readonly 'tool.term.exitCode': "退出码 {code}";
    readonly 'tool.term.noExitCode': "无退出码";
    readonly 'tool.term.running': "运行中";
    readonly 'tool.term.failed': "失败";
    readonly 'tool.term.done': "完成";
    readonly 'tool.term.noOutput': "无输出";
    readonly 'tool.read.window': "显示 {shown} / {total} 行";
    readonly 'tool.search.paths': "{shown} 个路径";
    readonly 'tool.search.paths.truncated': "显示 {shown} / 共 {total} 个路径";
    readonly 'tool.search.matches': "{shown} 处匹配 · {files} 个文件";
    readonly 'tool.search.matches.truncated': "显示 {shown} / 共 {total} 处匹配 · {files} 个文件";
    readonly 'tool.search.noResults': "没有结果";
    readonly 'tool.field.command': "命令";
    readonly 'tool.field.cwd': "工作目录";
    readonly 'tool.field.path': "路径";
    readonly 'tool.field.pattern': "匹配模式";
    readonly 'tool.field.query': "查询";
    readonly 'tool.field.url': "网址";
    readonly 'tool.field.locations': "位置";
    readonly 'tool.field.description': "说明";
    readonly 'tool.field.tool': "工具";
    readonly 'tool.field.engine': "引擎";
    readonly 'tool.generic.input': "输入参数";
    readonly 'tool.generic.output': "输出结果";
    readonly 'tool.web.search': "网页搜索";
    readonly 'tool.web.fetch': "获取网页";
    readonly 'tool.web.noContent': "没有返回正文";
    readonly 'tool.edit.noDiff': "没有可显示的差异";
    readonly 'tool.diff.added': "新增 {n} 行";
    readonly 'tool.diff.removed': "删除 {n} 行";
    readonly 'tool.diff.files': "{n} 个文件";
};
/** Locale keys owned by the external tool card. */
export type ExternalToolLocaleKey = keyof typeof zh;
/** External tool card dictionaries, checked complete across both languages. */
export declare const externalToolLocales: {
    readonly zh: Record<ExternalToolLocaleKey, string>;
    readonly en: Record<ExternalToolLocaleKey, string>;
};
export {};
//# sourceMappingURL=tool-locales.d.ts.map