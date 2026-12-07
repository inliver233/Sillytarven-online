import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test, { after } from 'node:test';
import git from 'isomorphic-git';

const roots = [];
after(() => roots.forEach(root => fs.rmSync(root, { recursive: true, force: true })));

const who = { name: 't', email: 't@example.invalid', timestamp: 1, timezoneOffset: 0 };

/** Writes a commit from { 'path/to/file': { link: target } | { text } } and returns its id. */
async function writeCommit(gitdir, files) {
    async function writeLevel(prefix) {
        const names = new Map();
        for (const [filepath, content] of Object.entries(files)) {
            if (!filepath.startsWith(prefix)) continue;
            const [name, ...rest] = filepath.slice(prefix.length).split('/');
            names.set(name, rest.length ? null : content);
        }
        const tree = [];
        for (const [name, content] of names) {
            if (content === null) {
                tree.push({ mode: '040000', path: name, oid: await writeLevel(`${prefix}${name}/`), type: 'tree' });
            } else {
                const oid = await git.writeBlob({ fs, gitdir, blob: Buffer.from(content.link ?? content.text) });
                tree.push({ mode: content.link === undefined ? '100644' : '120000', path: name, oid, type: 'blob' });
            }
        }
        return git.writeTree({ fs, gitdir, tree });
    }
    return git.writeCommit({ fs, gitdir, commit: { message: 'from a remote', tree: await writeLevel(''), parent: [], author: who, committer: who } });
}

async function createRepository() {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'tavern-git-links-'));
    roots.push(root);
    globalThis.DATA_ROOT = root;
    const { getRepoContext, ensureRepo, applyCommitToWorkTree } = await import('../src/git-sync/repo.js');
    const dir = path.join(root, 'tester');
    fs.mkdirSync(path.join(dir, 'user', 'files'), { recursive: true });
    const outside = path.join(root, 'cookie-secret.txt');
    fs.writeFileSync(outside, 'server secret');
    const fresh = () => getRepoContext('tester', dir);
    await ensureRepo(fresh());
    return { root, dir, outside, fresh, applyCommitToWorkTree };
}

function assertPlainFile(file, content) {
    assert.equal(fs.lstatSync(file).isSymbolicLink(), false, `${file} must not be a symbolic link`);
    assert.equal(fs.readFileSync(file, 'utf8'), content);
}

test('symbolic links in a commit are written into the data as plain files', async () => {
    const { root, dir, outside, fresh, applyCommitToWorkTree } = await createRepository();
    const commit = await writeCommit(fresh().gitdir, {
        'settings.json': { text: '{}' },
        'user/files/secret.txt': { link: outside },
        'user/files/relative.txt': { link: '../../../cookie-secret.txt' },
        'user/files/server': { link: root },
        'assets': { link: '/' },
    });

    await applyCommitToWorkTree(fresh(), commit, { moveBranch: 'main' });
    assertPlainFile(path.join(dir, 'settings.json'), '{}');
    assertPlainFile(path.join(dir, 'user/files/secret.txt'), outside);
    assertPlainFile(path.join(dir, 'user/files/relative.txt'), '../../../cookie-secret.txt');
    assertPlainFile(path.join(dir, 'user/files/server'), root);
    assertPlainFile(path.join(dir, 'assets'), '/');

    // Restoring single files from a commit goes the same way
    fs.rmSync(path.join(dir, 'user/files/secret.txt'));
    await applyCommitToWorkTree(fresh(), commit, { paths: ['user/files/secret.txt'] });
    assertPlainFile(path.join(dir, 'user/files/secret.txt'), outside);
    assert.equal(fs.readFileSync(outside, 'utf8'), 'server secret');
});

test('a link that is already in the data is replaced, never written through', async () => {
    const { dir, outside, fresh, applyCommitToWorkTree } = await createRepository();
    fs.symlinkSync(outside, path.join(dir, 'user/files/report.txt'));
    fs.symlinkSync(outside, path.join(dir, 'user/files/was-a-link.txt'));
    const commit = await writeCommit(fresh().gitdir, {
        'user/files/report.txt': { text: 'from the commit' },
        'user/files/was-a-link.txt': { link: 'somewhere' },
    });

    await applyCommitToWorkTree(fresh(), commit, { moveBranch: 'main' });
    assert.equal(fs.readFileSync(outside, 'utf8'), 'server secret', 'the file the link pointed at is untouched');
    assertPlainFile(path.join(dir, 'user/files/report.txt'), 'from the commit');
    assertPlainFile(path.join(dir, 'user/files/was-a-link.txt'), 'somewhere');
});
