/** Simplified Chinese dictionary, the key-set source of truth. */
export declare const zh: {
    'engine.menu': string;
    'engine.aria': string;
    'header.aria': string;
    'error.action': string;
};
/** Engine copy keys. */
export type HarnessKey = keyof typeof zh;
/** Locale namespace owned by this plugin. */
export declare const NS = "harness";
/** English dictionary, checked complete against the zh key set. */
export declare const en: {
    'engine.menu': string;
    'engine.aria': string;
    'header.aria': string;
    'error.action': string;
};
/** Japanese dictionary. */
export declare const ja: {
    'engine.menu': string;
    'engine.aria': string;
    'header.aria': string;
    'error.action': string;
};
/** Spanish dictionary. */
export declare const es: {
    'engine.menu': string;
    'engine.aria': string;
    'header.aria': string;
    'error.action': string;
};
/** French dictionary. */
export declare const fr: {
    'engine.menu': string;
    'engine.aria': string;
    'header.aria': string;
    'error.action': string;
};
/** German dictionary. */
export declare const de: {
    'engine.menu': string;
    'engine.aria': string;
    'header.aria': string;
    'error.action': string;
};
/** Russian dictionary. */
export declare const ru: {
    'engine.menu': string;
    'engine.aria': string;
    'header.aria': string;
    'error.action': string;
};
/** Portuguese dictionary. */
export declare const pt: {
    'engine.menu': string;
    'engine.aria': string;
    'header.aria': string;
    'error.action': string;
};
declare module '@deepseek-ai/dsh-client-ui-slots/client' {
    interface LocaleNamespaceMap {
        /** Engine row and session header copy. */
        harness: HarnessKey;
    }
}
//# sourceMappingURL=locales.d.ts.map