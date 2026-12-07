import fs from 'node:fs';
import path from 'node:path';

import { isPathUnderParent } from './util.js';

/**
 * Finds the file a request asks for inside a served folder, following symbolic links.
 *
 * Checking the requested path alone is not enough: an extension is a git repository somebody
 * else wrote, and a repository can contain symbolic links to any path. A link inside the served
 * folder that points outside of it (another user's data, the server's secrets, system files)
 * passed the path check, and the file behind it was sent. Here the real location of the file,
 * after every link, has to be inside the real served folder.
 *
 * @param {string} directory Served folder
 * @param {string} requestedPath Path inside it, as requested
 * @returns {{ status: 403 | 404 } | { status: 0, root: string, file: string }}
 *   The real folder and the file's real path relative to it, or the status to answer with
 */
export function resolveServedFile(directory, requestedPath) {
    const fullPath = path.join(directory, requestedPath);
    if (!isPathUnderParent(directory, path.resolve(fullPath))) {
        return { status: 403 };
    }

    let root;
    let real;
    try {
        root = fs.realpathSync.native(directory);
        real = fs.realpathSync.native(fullPath);
    } catch {
        // Missing, or a link that leads nowhere
        return { status: 404 };
    }

    if (real === root || !isPathUnderParent(root, real)) {
        return { status: 403 };
    }

    return { status: 0, root, file: path.relative(root, real) };
}
