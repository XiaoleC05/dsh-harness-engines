import type { SwitchProvider } from './preferences.ts';
export declare function readSwitch(directory?: string): Promise<SwitchProvider[]>;
/** Only fixed local application paths. No command or arguments are accepted from the client. */
export declare function switchLauncher(): [string, string[]] | undefined;
export declare function openSwitch(): Promise<void>;
/** 只向选定引擎子进程传入必要配置。 */
export declare function switchEnvironment(engine: string, name: string, directory?: string): Promise<Record<string, string>>;
//# sourceMappingURL=switch.d.ts.map