/** Engine row and session header copy. */
import type {} from '@deepseek-ai/dsh-client-ui-slots/client'

/** Simplified Chinese dictionary, the key-set source of truth. */
export const zh = {
  'engine.menu': '引擎',
  'engine.aria': '选择引擎，当前 {engine}',
  'header.aria': '当前 {summary}',
  'error.action': '切换引擎失败：{message}',
} satisfies Record<string, string>

/** Engine copy keys. */
export type HarnessKey = keyof typeof zh

/** Locale namespace owned by this plugin. */
export const NS = 'harness'

/** English dictionary, checked complete against the zh key set. */
export const en = {
  'engine.menu': 'Engine',
  'engine.aria': 'Select engine, current {engine}',
  'header.aria': 'Current {summary}',
  'error.action': 'Engine selection failed: {message}',
} satisfies Record<HarnessKey, string>

/** Japanese dictionary. */
export const ja = {
  'engine.menu': 'エンジン',
  'engine.aria': 'エンジンを選択、現在 {engine}',
  'header.aria': '現在 {summary}',
  'error.action': 'エンジンの選択に失敗しました: {message}',
} satisfies Record<HarnessKey, string>

/** Spanish dictionary. */
export const es = {
  'engine.menu': 'Motor',
  'engine.aria': 'Seleccionar motor, actual {engine}',
  'header.aria': 'Actual {summary}',
  'error.action': 'No se pudo seleccionar el motor: {message}',
} satisfies Record<HarnessKey, string>

/** French dictionary. */
export const fr = {
  'engine.menu': 'Moteur',
  'engine.aria': 'Sélectionner le moteur, actuel {engine}',
  'header.aria': 'Actuel {summary}',
  'error.action': 'Impossible de sélectionner le moteur : {message}',
} satisfies Record<HarnessKey, string>

/** German dictionary. */
export const de = {
  'engine.menu': 'Engine',
  'engine.aria': 'Engine auswählen, aktuell {engine}',
  'header.aria': 'Aktuell {summary}',
  'error.action': 'Engine-Auswahl fehlgeschlagen: {message}',
} satisfies Record<HarnessKey, string>

/** Russian dictionary. */
export const ru = {
  'engine.menu': 'Движок',
  'engine.aria': 'Выберите движок, текущий {engine}',
  'header.aria': 'Текущий {summary}',
  'error.action': 'Не удалось выбрать движок: {message}',
} satisfies Record<HarnessKey, string>

/** Portuguese dictionary. */
export const pt = {
  'engine.menu': 'Mecanismo',
  'engine.aria': 'Selecionar o mecanismo, atual {engine}',
  'header.aria': 'Atual {summary}',
  'error.action': 'Falha ao selecionar o mecanismo: {message}',
} satisfies Record<HarnessKey, string>

declare module '@deepseek-ai/dsh-client-ui-slots/client' {
  interface LocaleNamespaceMap {
    /** Engine row and session header copy. */
    harness: HarnessKey
  }
}
