export function makeOperationsRequest(ctx, request) {
    return async (method, data, signal) => {
        if (method !== 'fork' && method !== 'open')
            return request(method, data, signal);
        const workspace = ctx.get('uiWorkspace');
        if (!workspace?.openSession)
            throw new Error('unsupported');
        const { sessionId, provider, model } = data;
        if (method === 'open')
            return workspace.openSession(sessionId);
        const id = await workspace.forkSession(sessionId);
        const result = await ctx.remote.session.selectModel({ sessionId: id, provider, model });
        workspace.openSession(id);
        if (!result.ok)
            throw new Error('fork-selection');
        return id;
    };
}
//# sourceMappingURL=operation-request.js.map