import type { PropsLocale } from '@deepseek-ai/dsh-client-ui-slots/client';
import type { NS } from './locales.ts';
import type { EnginePreferences, EngineView, ModelRow } from '../preferences.ts';
import { type RouteSelection } from './route.ts';
type EditorProps = PropsLocale<typeof NS> & {
    engine: EngineView;
    models: readonly ModelRow[];
    selection: RouteSelection | null;
    writable: boolean;
    pending: boolean;
    onEdit(dirty: boolean): void;
    onSave(value: EnginePreferences): Promise<boolean>;
    onSelect?(model: ModelRow): Promise<void>;
};
export declare function EngineEditor({ engine, models, selection, writable, pending, onEdit, onSave, onSelect, t }: EditorProps): import("react").JSX.Element;
export {};
//# sourceMappingURL=EngineEditor.d.ts.map