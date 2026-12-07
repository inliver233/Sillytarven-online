import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

import { resolveServedFile } from '../src/served-file.js';

function createTree(t) {
    const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'st-served-file-')));
    t.after(() => fs.rmSync(root, { recursive: true, force: true }));
    const served = path.join(root, 'data', 'alice', 'extensions');
    fs.mkdirSync(path.join(served, 'ext', 'docs'), { recursive: true });
    fs.mkdirSync(path.join(root, 'data', 'bob'), { recursive: true });
    fs.writeFileSync(path.join(served, 'ext', 'index.js'), 'ok');
    fs.writeFileSync(path.join(served, 'ext', 'docs', 'guide.md'), 'guide');
    fs.writeFileSync(path.join(root, 'data', 'bob', 'secrets.json'), '{"key":"other user"}');
    fs.writeFileSync(path.join(root, 'data', 'alice', 'secrets.json'), '{"key":"own"}');
    fs.writeFileSync(path.join(root, 'data', 'cookie-secret.txt'), 'server secret');
    return { root, served };
}

test('a file inside the served folder is found, with its real location', t => {
    const { served } = createTree(t);
    assert.deepEqual(resolveServedFile(served, 'ext/index.js'), { status: 0, root: served, file: path.join('ext', 'index.js') });
    assert.deepEqual(resolveServedFile(served, 'ext/missing.js'), { status: 404 });
    assert.deepEqual(resolveServedFile(served, '../secrets.json'), { status: 403 });
    assert.deepEqual(resolveServedFile(served, ''), { status: 403 });
});

test('a link that stays inside the served folder still works', t => {
    const { served } = createTree(t);
    fs.symlinkSync('docs/guide.md', path.join(served, 'ext', 'README.md'));
    fs.symlinkSync('docs', path.join(served, 'ext', 'manual'));
    assert.deepEqual(resolveServedFile(served, 'ext/README.md'), { status: 0, root: served, file: path.join('ext', 'docs', 'guide.md') });
    assert.deepEqual(resolveServedFile(served, 'ext/manual/guide.md'), { status: 0, root: served, file: path.join('ext', 'docs', 'guide.md') });
});

test('files reached through a link that leaves the served folder are refused', t => {
    const { root, served } = createTree(t);
    const extension = path.join(served, 'ext');
    fs.symlinkSync('../../../bob/secrets.json', path.join(extension, 'other-user.txt'));
    fs.symlinkSync('../../secrets.json', path.join(extension, 'own-keys.txt'));
    fs.symlinkSync(path.join(root, 'data', 'cookie-secret.txt'), path.join(extension, 'absolute.txt'));
    fs.symlinkSync('/', path.join(extension, 'rootdir'));
    fs.symlinkSync('../../..', path.join(extension, 'dataroot'));
    // Each ".." here is cancelled by a name before it, so the path looks harmless; followed for
    // real, every "loop" is the extension folder itself and the path ends up three levels above it.
    fs.symlinkSync('.', path.join(extension, 'loop'));
    fs.symlinkSync('loop/loop/loop/../../../bob/secrets.json', path.join(extension, 'looks-inside.txt'));
    fs.symlinkSync('nowhere', path.join(extension, 'dangling.txt'));

    for (const requested of ['ext/other-user.txt', 'ext/own-keys.txt', 'ext/absolute.txt', 'ext/rootdir/etc/hostname', 'ext/dataroot/bob/secrets.json', 'ext/dataroot', 'ext/looks-inside.txt']) {
        assert.deepEqual(resolveServedFile(served, requested), { status: 403 }, requested);
    }
    assert.deepEqual(resolveServedFile(served, 'ext/dangling.txt'), { status: 404 });
});

test('the served folder itself may be reached through a link (data folder linked into a release)', t => {
    const { root, served } = createTree(t);
    const linkedData = path.join(root, 'release-data');
    fs.symlinkSync(path.join(root, 'data'), linkedData);
    const viaLink = path.join(linkedData, 'alice', 'extensions');
    assert.deepEqual(resolveServedFile(viaLink, 'ext/index.js'), { status: 0, root: served, file: path.join('ext', 'index.js') });
    fs.symlinkSync('../../../bob/secrets.json', path.join(served, 'ext', 'other-user.txt'));
    assert.deepEqual(resolveServedFile(viaLink, 'ext/other-user.txt'), { status: 403 });
});
