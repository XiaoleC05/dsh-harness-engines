import type { PropsLocale } from '@deepseek-ai/dsh-client-ui-slots/client';
import type { EngineView, ModelRow, NewSessionDefaults } from '../preferences.ts';
import type { NS } from './locales.ts';
type Props = PropsLocale<typeof NS> & {
    defaults: NewSessionDefaults;
    engines: readonly EngineView[];
    nativeModels: readonly ModelRow[];
    writable: boolean;
    pending: boolean;
    blocked?: boolean;
    onEdit(dirty: boolean): void;
    onSave(value: NewSessionDefaults): Promise<boolean>;
};
/** Edit, validate at the host, and persist the defaults applied to a new Session. */
export declare function SessionDefaultsEditor({ defaults, engines, nativeModels, writable, pending, blocked, onEdit, onSave, t, }: Props): import("react").JSX.Element;
export {};
//# sourceMappingURL=SessionDefaultsEditor.d.ts.map