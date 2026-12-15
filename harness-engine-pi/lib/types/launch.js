import { existsSync, readFileSync, statSync } from 'node:fs';
import { delimiter, dirname, isAbsolute, join, resolve, sep } from 'node:path';
/** Npm's Windows shim needs a shell. Launch its package entry with Node. */
export function piLaunch(command, args, platform = process.platform, search = process.env.PATH ?? '') {
    if (platform !== 'win32' || !/(^|[\\/])pi(?:\.cmd|\.ps1)?$/iu.test(command))
        return { command, args };
    if (/(?:^|[\\/])pi$/iu.test(command) && !isAbsolute(command)) {
        for (const dir of search.split(delimiter).filter(isAbsolute)) {
            const binary = join(dir, 'pi.exe');
            if (existsSync(binary))
                return { command: binary, args };
            const launch = nodeEntry(dir);
            if (launch)
                return { command: process.execPath, args: [launch, ...args] };
        }
    }
    else {
        const launch = nodeEntry(dirname(resolve(command)));
        if (launch)
            return { command: process.execPath, args: [launch, ...args] };
    }
    return { command, args };
}
function nodeEntry(prefix) {
    for (const name of ['@earendil-works/pi-coding-agent', '@mariozechner/pi-coding-agent']) {
        const dir = resolve(prefix, 'node_modules', name);
        try {
            const { bin } = JSON.parse(readFileSync(join(dir, 'package.json'), 'utf8'));
            const relative = typeof bin === 'string' ? bin : bin?.pi;
            if (typeof relative !== 'string')
                continue;
            const script = resolve(dir, relative);
            if (script.startsWith(dir + sep) && statSync(script).isFile())
                return script;
        }
        catch { /* 继续查找 */ }
    }
    return undefined;
}
//# sourceMappingURL=launch.js.map