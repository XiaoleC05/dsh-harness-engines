import type { PropsLocale } from '@deepseek-ai/dsh-client-ui-slots/client';
import type { NS } from './locales.ts';
import type { EnginePreferences, EngineView, ModelRow } from '../preferences.ts';
type EditorProps = PropsLocale<typeof NS> & {
    engine: EngineView;
    models: readonly ModelRow[];
    writable: boolean;
    pending: boolean;
    blocked?: boolean;
    onEdit(dirty: boolean): void;
    onSave(value: EnginePreferences): Promise<boolean>;
};
export declare function EngineEditor({ engine, models, writable, pending, blocked, onEdit, onSave, t }: EditorProps): import("react").JSX.Element;
export {};
//# sourceMappingURL=EngineEditor.d.ts.map