function labels(background, children, busy, idle, jobs, commands) {
    return {
        'process.background': background,
        'process.children': children,
        'process.busy': busy,
        'process.idle': idle,
        'process.jobs': jobs,
        'process.commands': commands,
    };
}
function agents(label, summary, empty, unnamed, starting, running, waiting, completed, failed, stopped, idle) {
    return {
        'agents.label': label,
        'agents.summary': summary,
        'agents.empty': empty,
        'agents.unnamed': unnamed,
        'agents.starting': starting,
        'agents.running': running,
        'agents.waiting': waiting,
        'agents.completed': completed,
        'agents.failed': failed,
        'agents.stopped': stopped,
        'agents.idle': idle,
    };
}
export const agentLocales = {
    zh: agents('子代理', '活跃 {active} / 共 {total}', '当前会话暂无子代理', '子代理 {index}', '启动中', '运行中', '等待中', '已完成', '失败', '已停止', '空闲'),
    en: agents('Subagents', '{active} active / {total} total', 'No subagents in this session', 'Agent {index}', 'Starting', 'Running', 'Waiting', 'Completed', 'Failed', 'Stopped', 'Idle'),
    ja: agents('サブエージェント', '稼働中 {active} / 合計 {total}', 'このセッションにサブエージェントはいません', 'エージェント {index}', '起動中', '実行中', '待機中', '完了', '失敗', '停止', 'アイドル'),
    es: agents('Subagentes', '{active} activos / {total} en total', 'No hay subagentes en esta sesión', 'Agente {index}', 'Iniciando', 'En ejecución', 'En espera', 'Completado', 'Error', 'Detenido', 'Inactivo'),
    fr: agents('Sous-agents', '{active} actifs / {total} au total', 'Aucun sous-agent dans cette session', 'Agent {index}', 'Démarrage', 'En cours', 'En attente', 'Terminé', 'Échec', 'Arrêté', 'Inactif'),
    de: agents('Unteragenten', '{active} aktiv / {total} gesamt', 'Keine Unteragenten in dieser Sitzung', 'Agent {index}', 'Startet', 'Läuft', 'Wartet', 'Fertig', 'Fehler', 'Gestoppt', 'Inaktiv'),
    ru: agents('Субагенты', 'Активно {active} / всего {total}', 'В этом сеансе нет субагентов', 'Агент {index}', 'Запуск', 'Работает', 'Ожидает', 'Завершено', 'Ошибка', 'Остановлено', 'Неактивен'),
    pt: agents('Subagentes', '{active} ativos / {total} no total', 'Sem subagentes nesta sessão', 'Agente {index}', 'Iniciando', 'Em execução', 'Aguardando', 'Concluído', 'Falhou', 'Parado', 'Inativo'),
};
export const processLocales = {
    zh: labels('后台进程', '子进程', '{engine} 运行中', '{engine} 空闲', '会话后台任务 {count}', '引擎上报的活动命令 {count}'),
    en: labels('Background', 'Children', '{engine} running', '{engine} idle', 'Session jobs {count}', 'Active commands reported by the engine {count}'),
    ja: labels('バックグラウンド', '子プロセス', '{engine} 実行中', '{engine} 待機中', 'セッションのジョブ {count}', 'エンジンが報告した実行中のコマンド {count}'),
    es: labels('En segundo plano', 'Procesos hijos', '{engine} en ejecución', '{engine} inactivo', 'Tareas de la sesión {count}', 'Comandos activos del motor {count}'),
    fr: labels('En arrière-plan', 'Processus enfants', '{engine} en cours', '{engine} inactif', 'Tâches de la session {count}', 'Commandes actives signalées par le moteur {count}'),
    de: labels('Hintergrund', 'Kindprozesse', '{engine} läuft', '{engine} inaktiv', 'Sitzungsaufträge {count}', 'Vom Modul gemeldete aktive Befehle {count}'),
    ru: labels('Фоновые', 'Дочерние', '{engine} работает', '{engine} простаивает', 'Задачи сеанса {count}', 'Активные команды движка {count}'),
    pt: labels('Em segundo plano', 'Processos filhos', '{engine} em execução', '{engine} ocioso', 'Tarefas da sessão {count}', 'Comandos ativos informados pelo mecanismo {count}'),
};
//# sourceMappingURL=process-locales.js.map