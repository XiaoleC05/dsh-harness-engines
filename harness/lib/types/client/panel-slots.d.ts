declare module '@deepseek-ai/dsh-client-ui-slots/client' {
    interface SlotMap {
        /**
         * Body of the global engine console. Root-scoped: no Session id or session
         * projections are injected, so switching conversations cannot change its data.
         */
        'harness.panel': {
            kind: 'single';
            scope: 'root';
        };
    }
}
export {};
//# sourceMappingURL=panel-slots.d.ts.map