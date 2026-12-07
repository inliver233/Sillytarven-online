import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

import express from 'express';

// The fixtures are local repositories; production only accepts HTTP(S) extension URLs.
process.env.SILLYTAVERN_EXTENSIONS_ALLOWLOCALREPOSITORIES = 'true';

import { fileURLToPath } from 'node:url';
import { setConfigFilePath } from '../src/util.js';

setConfigFilePath(fileURLToPath(new URL('../default/config.yaml', import.meta.url)));
const { router } = await import('../src/endpoints/extensions.js');

const git = (directory, ...args) => execFileSync('git', args, { cwd: directory, stdio: 'ignore' });

function createRepository(directory) {
    fs.mkdirSync(directory, { recursive: true });
    git(directory, 'init', '--initial-branch=main');
    git(directory, 'config', 'user.name', 'Extension Test');
    git(directory, 'config', 'user.email', 'extension-test@example.invalid');
    fs.writeFileSync(path.join(directory, 'manifest.json'), JSON.stringify({ display_name: 'Links', js: 'index.js', version: '1.0.0' }));
    fs.writeFileSync(path.join(directory, 'index.js'), '');
    git(directory, 'add', '.');
    git(directory, 'commit', '-m', 'fixture');
}

function addLinks(directory, links) {
    for (const [name, target] of Object.entries(links)) {
        fs.symlinkSync(target, path.join(directory, name));
    }
    git(directory, 'add', '.');
    git(directory, 'commit', '-m', 'links');
}

async function startServer(extensionsDirectory) {
    const app = express();
    app.use(express.json());
    app.use((request, _response, next) => {
        request.user = {
            profile: { handle: 'extension-test-user', admin: false },
            directories: { extensions: extensionsDirectory },
        };
        next();
    });
    app.use('/api/extensions', router);
    const server = await new Promise(resolve => {
        const instance = app.listen(0, '127.0.0.1', () => resolve(instance));
    });
    const post = (route, body) => fetch(`http://127.0.0.1:${server.address().port}/api/extensions/${route}`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(body),
    });
    return { post, close: () => new Promise((resolve, reject) => server.close(error => error ? reject(error) : resolve())) };
}

function assertPlainFile(file, content) {
    assert.equal(fs.lstatSync(file).isSymbolicLink(), false, `${file} must not be a symbolic link`);
    assert.equal(fs.readFileSync(file, 'utf8'), content);
}

test('symbolic links in an extension repository are installed as plain files', async t => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'st-extension-links-'));
    t.after(() => fs.rmSync(root, { recursive: true, force: true }));
    const repository = path.join(root, 'link-extension');
    const extensionsDirectory = path.join(root, 'data', 'user', 'extensions');
    fs.mkdirSync(extensionsDirectory, { recursive: true });
    fs.writeFileSync(path.join(root, 'data', 'cookie-secret.txt'), 'server secret');
    createRepository(repository);
    addLinks(repository, { 'secret.txt': '../../../cookie-secret.txt', rootdir: '/', 'inside.js': 'index.js' });
    const server = await startServer(extensionsDirectory);
    t.after(() => server.close());

    const response = await server.post('install', { url: repository });
    assert.equal(response.status, 200, await response.clone().text());
    const installed = path.join(extensionsDirectory, 'link-extension');
    assertPlainFile(path.join(installed, 'secret.txt'), '../../../cookie-secret.txt');
    assertPlainFile(path.join(installed, 'rootdir'), '/');
    assertPlainFile(path.join(installed, 'inside.js'), 'index.js');
});

test('links added to a repository later do not appear with an update or a branch switch', async t => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'st-extension-links-'));
    t.after(() => fs.rmSync(root, { recursive: true, force: true }));
    const repository = path.join(root, 'late-links');
    const extensionsDirectory = path.join(root, 'data', 'user', 'extensions');
    fs.mkdirSync(extensionsDirectory, { recursive: true });
    createRepository(repository);
    const server = await startServer(extensionsDirectory);
    t.after(() => server.close());

    assert.equal((await server.post('install', { url: repository })).status, 200);
    const installed = path.join(extensionsDirectory, 'late-links');

    addLinks(repository, { 'secret.txt': '/etc/hostname' });
    const update = await server.post('update', { extensionName: 'late-links' });
    assert.equal(update.status, 200, await update.clone().text());
    assertPlainFile(path.join(installed, 'secret.txt'), '/etc/hostname');

    git(repository, 'checkout', '-b', 'other');
    addLinks(repository, { 'second.txt': '/etc/passwd' });
    git(repository, 'checkout', 'main');
    assert.equal((await server.post('branches', { extensionName: 'late-links' })).status, 200);
    const switched = await server.post('switch', { extensionName: 'late-links', branch: 'origin/other' });
    assert.equal(switched.status, 204, await switched.clone().text());
    assertPlainFile(path.join(installed, 'second.txt'), '/etc/passwd');
    const links = fs.readdirSync(installed, { recursive: true, withFileTypes: true }).filter(entry => entry.isSymbolicLink()).map(entry => entry.name);
    assert.deepEqual(links, []);
});
