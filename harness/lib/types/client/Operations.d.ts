import type { EngineActions, EngineView, RunSnapshot, SwitchProvider } from '../preferences.ts';
interface Props {
    request: EngineActions['request'];
    sessionId: string | undefined;
    current: EngineView | undefined;
    engines: readonly EngineView[];
    providers: readonly SwitchProvider[];
    snapshot?: RunSnapshot | undefined;
    editing?: boolean | undefined;
    refresh(): void;
}
export declare function Operations(props: Props): import("react").JSX.Element | null;
export {};
//# sourceMappingURL=Operations.d.ts.map