/** Engine row, session header, and resident panel copy. */
import type {} from '@deepseek-ai/dsh-client-ui-slots/client'
import { agentLocales, processLocales } from './process-locales.ts'
import { settingsLocales } from './settings-locales.ts'

/** Simplified Chinese dictionary, the key-set source of truth. */
export const zh = {
  ...processLocales.zh,
  ...agentLocales.zh,
  ...settingsLocales.zh,
  'context.label': '上下文',
  'context.limit': '上下文上限 {limit} tokens',
  'context.usage': '上下文已用约 {used} / {limit} tokens（{percent}），剩余约 {remaining} tokens',
  'context.pending': '上下文上限 {limit} tokens，尚无用量数据',
  'context.used': '上下文已用约 {used} tokens，窗口上限未知',
  'engine.menu': '引擎',
  'engine.aria': '选择引擎，当前 {engine}',
  'header.aria': '当前 {summary}',
  'error.action': '切换引擎失败：{message}',
  'panel.title': '引擎',
  'panel.noSession': '打开一个会话后，这里会显示它使用的引擎。',
  'panel.empty': '宿主还没有发布引擎列表。',
  'panel.unbound': '这个会话还没有锁定引擎',
  'panel.native': '原生 Agent 循环',
  'panel.hint': '切换引擎请用输入框旁的模型菜单。',
  'panel.locked': '本会话已锁定引擎与模型，要换引擎请新建会话。',
} satisfies Record<string, string>

/** Engine copy keys. */
export type HarnessKey = keyof typeof zh

/** Locale namespace owned by this plugin. */
export const NS = 'harness'

/** English dictionary, checked complete against the zh key set. */
export const en = {
  ...processLocales.en,
  ...agentLocales.en,
  ...settingsLocales.en,
  'context.label': 'Context',
  'context.limit': 'Context window of {limit} tokens',
  'context.usage': 'Context usage ~{used} / {limit} tokens ({percent}) · ~{remaining} remaining',
  'context.pending': 'Context limit {limit} tokens · Usage unavailable',
  'context.used': 'Context usage ~{used} tokens · Unknown limit',
  'engine.menu': 'Engine',
  'engine.aria': 'Select engine, current {engine}',
  'header.aria': 'Current {summary}',
  'error.action': 'Engine selection failed: {message}',
  'panel.title': 'Engines',
  'panel.noSession': 'Open a session to see the engine it uses.',
  'panel.empty': 'The host has not published an engine roster yet.',
  'panel.unbound': 'This session has not locked an engine yet',
  'panel.native': 'Native agent loop',
  'panel.hint': 'Switch engines from the model menu beside the composer.',
  'panel.locked': 'This session is locked to one engine and model. Start a new session to switch.',
} satisfies Record<HarnessKey, string>

/** Japanese dictionary. */
export const ja = {
  ...processLocales.ja,
  ...agentLocales.ja,
  ...settingsLocales.ja,
  'context.label': 'コンテキスト',
  'context.limit': 'コンテキスト上限 {limit} トークン',
  'context.usage': 'コンテキスト使用量 約 {used} / {limit} トークン（{percent}）、残り約 {remaining} トークン',
  'context.pending': '上限 {limit} トークン、使用量は未取得',
  'context.used': '使用量 約 {used} トークン、上限不明',
  'engine.menu': 'エンジン',
  'engine.aria': 'エンジンを選択、現在 {engine}',
  'header.aria': '現在 {summary}',
  'error.action': 'エンジンの選択に失敗しました: {message}',
  'panel.title': 'エンジン',
  'panel.noSession': 'セッションを開くと、そのセッションのエンジンが表示されます。',
  'panel.empty': 'ホストがまだエンジン一覧を公開していません。',
  'panel.unbound': 'このセッションはまだエンジンを固定していません',
  'panel.native': 'ネイティブ Agent ループ',
  'panel.hint': 'エンジンの切り替えは入力欄横のモデルメニューから行います。',
  'panel.locked': 'このセッションはエンジンとモデルが固定されています。切り替えるには新しいセッションを開始してください。',
} satisfies Record<HarnessKey, string>

/** Spanish dictionary. */
export const es = {
  ...processLocales.es,
  ...agentLocales.es,
  ...settingsLocales.es,
  'context.label': 'Contexto',
  'context.limit': 'Ventana de contexto de {limit} tokens',
  'context.usage': 'Contexto usado ~{used} / {limit} tokens ({percent}) · Quedan ~{remaining}',
  'context.pending': 'Límite de {limit} tokens · Uso no disponible',
  'context.used': 'Contexto usado ~{used} tokens · Límite desconocido',
  'engine.menu': 'Motor',
  'engine.aria': 'Seleccionar motor, actual {engine}',
  'header.aria': 'Actual {summary}',
  'error.action': 'No se pudo seleccionar el motor: {message}',
  'panel.title': 'Motores',
  'panel.noSession': 'Abre una sesión para ver el motor que usa.',
  'panel.empty': 'El host todavía no ha publicado la lista de motores.',
  'panel.unbound': 'Esta sesión aún no ha fijado un motor',
  'panel.native': 'Bucle de agente nativo',
  'panel.hint': 'Cambia de motor desde el menú de modelos junto al cuadro de entrada.',
  'panel.locked': 'Esta sesión está fijada a un motor y un modelo. Inicia una sesión nueva para cambiar.',
} satisfies Record<HarnessKey, string>

/** French dictionary. */
export const fr = {
  ...processLocales.fr,
  ...agentLocales.fr,
  ...settingsLocales.fr,
  'context.label': 'Contexte',
  'context.limit': 'Fenêtre de contexte de {limit} jetons',
  'context.usage': 'Contexte utilisé ~{used} / {limit} jetons ({percent}) · ~{remaining} restants',
  'context.pending': 'Limite de {limit} jetons · Utilisation indisponible',
  'context.used': 'Contexte utilisé ~{used} jetons · Limite inconnue',
  'engine.menu': 'Moteur',
  'engine.aria': 'Sélectionner le moteur, actuel {engine}',
  'header.aria': 'Actuel {summary}',
  'error.action': 'Impossible de sélectionner le moteur : {message}',
  'panel.title': 'Moteurs',
  'panel.noSession': 'Ouvrez une session pour voir le moteur utilisé.',
  'panel.empty': "L'hôte n'a pas encore publié la liste des moteurs.",
  'panel.unbound': "Cette session n'a pas encore fixé de moteur",
  'panel.native': 'Boucle d’agent native',
  'panel.hint': 'Changez de moteur depuis le menu des modèles à côté de la zone de saisie.',
  'panel.locked': 'Cette session est fixée à un moteur et un modèle. Démarrez une nouvelle session pour changer.',
} satisfies Record<HarnessKey, string>

/** German dictionary. */
export const de = {
  ...processLocales.de,
  ...agentLocales.de,
  ...settingsLocales.de,
  'context.label': 'Kontext',
  'context.limit': 'Kontextfenster mit {limit} Tokens',
  'context.usage': 'Kontextnutzung ~{used} / {limit} Tokens ({percent}) · ~{remaining} übrig',
  'context.pending': 'Kontextlimit {limit} Tokens · Nutzung unbekannt',
  'context.used': 'Kontextnutzung ~{used} Tokens · Limit unbekannt',
  'engine.menu': 'Engine',
  'engine.aria': 'Engine auswählen, aktuell {engine}',
  'header.aria': 'Aktuell {summary}',
  'error.action': 'Engine-Auswahl fehlgeschlagen: {message}',
  'panel.title': 'Engines',
  'panel.noSession': 'Öffnen Sie eine Sitzung, um ihre Engine zu sehen.',
  'panel.empty': 'Der Host hat noch keine Engine-Liste veröffentlicht.',
  'panel.unbound': 'Diese Sitzung hat noch keine Engine festgelegt',
  'panel.native': 'Nativer Agent-Loop',
  'panel.hint': 'Engines wechseln Sie über das Modellmenü neben dem Eingabefeld.',
  'panel.locked': 'Diese Sitzung ist auf eine Engine und ein Modell festgelegt. Starten Sie eine neue Sitzung zum Wechseln.',
} satisfies Record<HarnessKey, string>

/** Russian dictionary. */
export const ru = {
  ...processLocales.ru,
  ...agentLocales.ru,
  ...settingsLocales.ru,
  'context.label': 'Контекст',
  'context.limit': 'Окно контекста на {limit} токенов',
  'context.usage': 'Использовано ~{used} / {limit} токенов ({percent}) · Осталось ~{remaining}',
  'context.pending': 'Лимит {limit} токенов · Нет данных об использовании',
  'context.used': 'Использовано ~{used} токенов · Лимит неизвестен',
  'engine.menu': 'Движок',
  'engine.aria': 'Выберите движок, текущий {engine}',
  'header.aria': 'Текущий {summary}',
  'error.action': 'Не удалось выбрать движок: {message}',
  'panel.title': 'Движки',
  'panel.noSession': 'Откройте сессию, чтобы увидеть её движок.',
  'panel.empty': 'Хост ещё не опубликовал список движков.',
  'panel.unbound': 'Эта сессия ещё не закрепила движок',
  'panel.native': 'Нативный цикл агента',
  'panel.hint': 'Меняйте движок в меню моделей рядом с полем ввода.',
  'panel.locked': 'Эта сессия закреплена за одним движком и моделью. Чтобы сменить, начните новую сессию.',
} satisfies Record<HarnessKey, string>

/** Portuguese dictionary. */
export const pt = {
  ...processLocales.pt,
  ...agentLocales.pt,
  ...settingsLocales.pt,
  'context.label': 'Contexto',
  'context.limit': 'Janela de contexto de {limit} tokens',
  'context.usage': 'Contexto usado ~{used} / {limit} tokens ({percent}) · Restam ~{remaining}',
  'context.pending': 'Limite de {limit} tokens · Uso indisponível',
  'context.used': 'Contexto usado ~{used} tokens · Limite desconhecido',
  'engine.menu': 'Mecanismo',
  'engine.aria': 'Selecionar o mecanismo, atual {engine}',
  'header.aria': 'Atual {summary}',
  'error.action': 'Falha ao selecionar o mecanismo: {message}',
  'panel.title': 'Mecanismos',
  'panel.noSession': 'Abra uma sessão para ver o mecanismo que ela usa.',
  'panel.empty': 'O host ainda não publicou a lista de mecanismos.',
  'panel.unbound': 'Esta sessão ainda não fixou um mecanismo',
  'panel.native': 'Loop de agente nativo',
  'panel.hint': 'Troque de mecanismo no menu de modelos junto ao campo de entrada.',
  'panel.locked': 'Esta sessão está fixada a um mecanismo e modelo. Inicie uma nova sessão para trocar.',
} satisfies Record<HarnessKey, string>

declare module '@deepseek-ai/dsh-client-ui-slots/client' {
  interface LocaleNamespaceMap {
    /** Engine row, session header, and resident panel copy. */
    harness: HarnessKey
  }
}
