import type { SwitchProvider } from './preferences.ts';
export declare function readSwitch(directory?: string): Promise<SwitchProvider[]>;
/** Only fixed local application paths. No command or arguments are accepted from the client. */
export declare function switchLauncher(): [string, string[]] | undefined;
export declare function openSwitch(): Promise<void>;
//# sourceMappingURL=switch.d.ts.map