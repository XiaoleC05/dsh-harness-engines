export declare function invalidateCodexConfig(file?: string): void;
export interface CodexConfigModel {
    readonly id: string;
    readonly contextWindow?: number;
    readonly effort?: string;
    readonly catalogFile?: string;
}
interface CodexModels {
    readonly primary?: CodexConfigModel;
    readonly models: ReadonlyMap<string, CodexConfigModel>;
    readonly catalogFile?: string;
}
export interface CodexCatalogModel {
    readonly efforts: readonly string[];
    readonly defaultEffort?: string;
    readonly contextWindow?: number;
}
interface CodexCatalogEntry extends CodexCatalogModel {
    readonly name?: string;
    readonly inputModalities?: ('text' | 'image')[];
    readonly hidden: boolean;
}
export declare function codexModelFromConfig(source: string): CodexConfigModel | undefined;
export declare function readCodexModels(file: string): CodexModels | undefined;
export declare function readCodexConfigFile(file: string): CodexConfigModel | undefined;
export declare function readCodexCatalog(file: string): ReadonlyMap<string, CodexCatalogEntry> | undefined;
export declare function codexCatalogModel(value: unknown, modelId: string): CodexCatalogModel | undefined;
export declare function readCodexCatalogModel(file: string, modelId: string): CodexCatalogModel | undefined;
export {};
//# sourceMappingURL=config-model.d.ts.map