export interface CcSwitchCredentialConfig {
    /** Exact provider name stored by CC Switch under the Codex application. */
    readonly name: string;
}
/** Fixed child-only variable referenced as `$DSH_PI_API_KEY` in models.json. */
export declare const PI_CCSWITCH_VARIABLE = "DSH_PI_API_KEY";
/**
 * Read the stored OpenAI-compatible key without copying it to another file or exposing it to the catalog.
 * @param name - unique CC Switch Codex provider name.
 * @param directory - CC Switch data directory; overridable in tests.
 */
export declare function readCcSwitchCredential(name: string, directory?: string): Promise<string>;
//# sourceMappingURL=credential.d.ts.map