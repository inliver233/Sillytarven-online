import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test, { after, before } from 'node:test';
import { fileURLToPath } from 'node:url';

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'sillytavern-stcontrol-native-guards-'));
globalThis.DATA_ROOT = root;

let adapter;
let users;
let routers;
let systemMonitor;

before(async () => {
    const { setConfigFilePath } = await import('../src/util.js');
    setConfigFilePath(fileURLToPath(new URL('./fixtures/stcontrol-config.yaml', import.meta.url)));
    adapter = await import('../src/stcontrol.js');
    users = await import('../src/users.js');
    systemMonitor = (await import('../src/system-monitor.js')).default;
    const [publicUsers, privateUsers, adminUsers, oauth] = await Promise.all([
        import('../src/endpoints/users-public.js'),
        import('../src/endpoints/users-private.js'),
        import('../src/endpoints/users-admin.js'),
        import('../src/endpoints/oauth.js'),
    ]);
    routers = { publicUsers, privateUsers, adminUsers, oauth };
});

after(() => {
    adapter?.resetStcontrolStateForTests();
    systemMonitor?.destroy();
    process.once('exit', () => fs.rmSync(root, { recursive: true, force: true }));
});

async function invokeGuard(guard, routePath, method = 'POST') {
    let nextCalled = false;
    let statusCode = 200;
    let payload;
    const request = { path: routePath, method };
    const response = {
        status(value) {
            statusCode = value;
            return this;
        },
        json(value) {
            payload = value;
            return this;
        },
    };
    await guard(request, response, () => {
        nextCalled = true;
    });
    return { nextCalled, statusCode, payload, request };
}

function actualRoutes(router) {
    return router.stack
        .filter(layer => layer.route)
        .flatMap(layer => Object.keys(layer.route.methods).map(method => ({
            path: layer.route.path,
            method: method.toUpperCase(),
        })));
}

test('every native account router installs its stcontrol guard before actual routes', () => {
    const matrix = [
        [routers.publicUsers.router, adapter.stcontrolPublicAccountGuard],
        [routers.privateUsers.router, adapter.stcontrolPrivateAccountGuard],
        [routers.adminUsers.router, adapter.stcontrolAdminAccountGuard],
        [routers.oauth.router, adapter.stcontrolOAuthGuard],
    ];
    for (const [router, guard] of matrix) {
        assert.equal(router.stack[0].handle, guard);
        assert.ok(actualRoutes(router).length > 0);
    }
});

test('managed mode classifies every actual native account route without an identity bypass', async () => {
    const safePublicPaths = new Set(['/list', '/logout', '/heartbeat', '/registration-config', '/me']);
    for (const route of actualRoutes(routers.publicUsers.router)) {
        const result = await invokeGuard(adapter.stcontrolPublicAccountGuard, route.path, route.method);
        const shouldPass = safePublicPaths.has(route.path);
        assert.equal(result.nextCalled, shouldPass, `public ${route.method} ${route.path}`);
        if (!shouldPass) assert.equal(result.statusCode, 423, `public ${route.method} ${route.path}`);
    }

    for (const route of actualRoutes(routers.oauth.router)) {
        const result = await invokeGuard(adapter.stcontrolOAuthGuard, route.path, route.method);
        assert.equal(result.nextCalled, route.path === '/config', `oauth ${route.method} ${route.path}`);
        if (route.path !== '/config') {
            assert.equal(result.statusCode, 423, `oauth ${route.method} ${route.path}`);
            assert.equal(result.payload.code, 'managed_oauth_required');
        }
    }

    for (const route of actualRoutes(routers.privateUsers.router)) {
        const result = await invokeGuard(adapter.stcontrolPrivateAccountGuard, route.path, route.method);
        const isBackup = (route.method === 'POST' && ['/backup', '/backup/start'].includes(route.path))
            || (route.method === 'DELETE' && route.path === '/backup/:jobId');
        // Resetting settings or all data only rewrites the user's own files (still under the write lease)
        const isReset = route.method === 'POST' && ['/reset-settings', '/reset-step2'].includes(route.path);
        const shouldPass = route.path === '/logout' || isBackup || isReset || ['GET', 'HEAD', 'OPTIONS'].includes(route.method);
        assert.equal(result.nextCalled, shouldPass, `private ${route.method} ${route.path}`);
        if (!shouldPass) {
            assert.equal(result.statusCode, 423, `private ${route.method} ${route.path}`);
            assert.equal(result.payload.code, 'managed_account_mutation');
        }
    }

    const safeAdminPosts = new Set(['/get', '/storage-size', '/slugify']);
    for (const route of actualRoutes(routers.adminUsers.router)) {
        const result = await invokeGuard(adapter.stcontrolAdminAccountGuard, route.path, route.method);
        const shouldPass = ['GET', 'HEAD', 'OPTIONS'].includes(route.method) || safeAdminPosts.has(route.path);
        assert.equal(result.nextCalled, shouldPass, `admin ${route.method} ${route.path}`);
        if (!shouldPass) {
            assert.equal(result.statusCode, 423, `admin ${route.method} ${route.path}`);
            assert.equal(result.payload.code, 'managed_administrator_mutation');
        }
    }
});

test('a signed-in user can reset settings or all data on a managed node; account changes stay closed', async () => {
    for (const routePath of ['/reset-settings', '/reset-step2']) {
        // The public guard runs first on /api/users, then the private one
        const viaPublic = await invokeGuard(adapter.stcontrolPublicAccountGuard, routePath, 'POST');
        assert.equal(viaPublic.nextCalled, true, `public POST ${routePath}`);
        const viaPrivate = await invokeGuard(adapter.stcontrolPrivateAccountGuard, routePath, 'POST');
        assert.equal(viaPrivate.nextCalled, true, `private POST ${routePath}`);
    }
    for (const routePath of ['/change-password', '/change-name', '/reset-step1', '/delete']) {
        const blocked = await invokeGuard(adapter.stcontrolPrivateAccountGuard, routePath, 'POST');
        assert.equal(blocked.nextCalled, false, `private POST ${routePath}`);
        assert.equal(blocked.statusCode, 423);
    }
    // A user router route the private guard lets through must exist: the guard is not a blanket bypass
    const privatePosts = actualRoutes(routers.privateUsers.router).filter(route => route.method === 'POST').map(route => route.path);
    assert.ok(privatePosts.includes('/reset-settings') && privatePosts.includes('/reset-step2'));
});

test('signed-in read routes are not shadowed by the public guard that runs first on /api/users', async () => {
    // users-public is mounted before users-private on the same path, so its guard sees private
    // requests first; a read the private guard allows must not be refused there.
    const reads = actualRoutes(routers.privateUsers.router).filter(route => route.method === 'GET');
    assert.ok(reads.some(route => route.path === '/feedback-link'));
    for (const route of reads) {
        const result = await invokeGuard(adapter.stcontrolPublicAccountGuard, route.path, route.method);
        assert.equal(result.nextCalled, true, `GET ${route.path} is refused by the public guard (${result.statusCode})`);
    }
});

test('only independent mode exposes the explicit native login and all other identity entry points stay closed', async () => {
    let result = await invokeGuard(adapter.stcontrolPublicAccountGuard, '/login');
    assert.equal(result.nextCalled, false);
    assert.equal(result.payload.code, 'managed_login_required');

    await adapter.applyStcontrolMode({
        mode: adapter.STCONTROL_MODES.UNREACHABLE,
        mode_generation: 2,
        controller_generation: 1,
        reason_code: 'heartbeat_lost',
    });
    result = await invokeGuard(adapter.stcontrolPublicAccountGuard, '/login');
    assert.equal(result.nextCalled, false);
    assert.equal(result.payload.code, 'controller_unavailable');

    await adapter.applyStcontrolMode({
        mode: adapter.STCONTROL_MODES.INDEPENDENT,
        mode_generation: 3,
        controller_generation: 1,
        reason_code: 'outage_confirmed',
    });
    result = await invokeGuard(adapter.stcontrolPublicAccountGuard, '/login');
    assert.equal(result.nextCalled, true);
    assert.equal(result.request.stcontrolIndependentLogin, true);

    for (const [guard, routePath, method] of [
        [adapter.stcontrolPublicAccountGuard, '/register', 'GET'],
        [adapter.stcontrolPublicAccountGuard, '/register', 'POST'],
        [adapter.stcontrolPublicAccountGuard, '/recover-step1', 'POST'],
        [adapter.stcontrolOAuthGuard, '/github', 'GET'],
        [adapter.stcontrolOAuthGuard, '/linuxdo/callback', 'GET'],
        [adapter.stcontrolPrivateAccountGuard, '/change-password', 'POST'],
        [adapter.stcontrolPrivateAccountGuard, '/reset-step2', 'POST'],
        [adapter.stcontrolAdminAccountGuard, '/create', 'POST'],
        [adapter.stcontrolAdminAccountGuard, '/delete', 'POST'],
    ]) {
        const blocked = await invokeGuard(guard, routePath, method);
        assert.equal(blocked.nextCalled, false, `${method} ${routePath}`);
        assert.equal(blocked.statusCode, 423, `${method} ${routePath}`);
    }

    await adapter.applyStcontrolMode({
        mode: adapter.STCONTROL_MODES.DRAINING,
        mode_generation: 4,
        controller_generation: 2,
        reason_code: 'controller_recovered',
    });
    result = await invokeGuard(adapter.stcontrolPublicAccountGuard, '/login');
    assert.equal(result.nextCalled, false);
    assert.equal(result.payload.code, 'controller_unavailable');
});

test('stcontrol disables every implicit auto-login path even during an independently confirmed outage', async () => {
    const requests = [
        { session: {}, query: {}, headers: {}, get: () => undefined },
        {
            session: {},
            query: {},
            headers: { authorization: `Basic ${Buffer.from('alice:password').toString('base64')}` },
            get(name) { return this.headers[String(name).toLowerCase()]; },
        },
        {
            session: {},
            query: {},
            headers: { 'remote-user': 'alice', 'x-authentik-username': 'alice' },
            get(name) { return this.headers[String(name).toLowerCase()]; },
        },
    ];
    for (const request of requests) {
        assert.equal(await users.tryAutoLogin(request, true), false);
        assert.deepEqual(request.session, {});
    }
});

test('browser-facing login, register and LinuxDo compatibility callback use the same guards', () => {
    const source = fs.readFileSync(new URL('../src/server-main.js', import.meta.url), 'utf8');
    assert.match(source, /app\.get\('\/login', sendToControllerAccountPage\('login'\), stcontrolPublicAccountGuard,/);
    assert.match(source, /app\.get\('\/register', sendToControllerAccountPage\('register'\), stcontrolPublicAccountGuard,/);
    assert.match(source, /app\.get\('\/oauth', stcontrolOAuthGuard,/);
});

test('a managed node still lets users download their own full backup end to end', async () => {
    const { default: express } = await import('express');
    const { default: storage } = await import('node-persist');
    const { default: yauzl } = await import('yauzl');
    await users.initUserStorage(root);
    const handle = 'backup-managed-user';
    await storage.setItem(users.toKey(handle), { handle, name: handle, admin: false, enabled: true, created: 1 });
    const directories = await users.ensureUserDirectoriesExist(handle);
    fs.writeFileSync(path.join(directories.root, 'settings.json'), '{}');
    fs.mkdirSync(path.join(directories.chats, 'Bot'), { recursive: true });
    fs.writeFileSync(path.join(directories.chats, 'Bot', 'a.jsonl'), '{"user_name":"U","character_name":"Bot"}\n{"name":"U","is_user":true,"mes":"hi"}');

    const app = express();
    app.use(express.json());
    // Same order as the server: public account routes come before login.
    app.use('/api/users', routers.publicUsers.router);
    app.use((request, _response, next) => {
        request.user = { profile: { handle, name: handle, admin: false }, directories };
        next();
    });
    app.use('/api/users', routers.privateUsers.router);
    const server = await new Promise(resolve => { const listener = app.listen(0, '127.0.0.1', () => resolve(listener)); });
    const base = `http://127.0.0.1:${server.address().port}/api/users`;
    const post = (route, body) => fetch(`${base}${route}`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });
    try {
        const started = await post('/backup/start', { handle });
        assert.ok([200, 202].includes(started.status), `start returned ${started.status}`);
        let job = await started.json();
        for (let i = 0; i < 200 && ['queued', 'running'].includes(job.status); i++) {
            await new Promise(resolve => setTimeout(resolve, 25));
            job = await (await fetch(`${base}/backup/status/${job.id}`)).json();
        }
        assert.equal(job.status, 'ready');
        const zip = Buffer.from(await (await fetch(`${base}/backup/download/${job.id}`)).arrayBuffer());
        const names = await new Promise((resolve, reject) => yauzl.fromBuffer(zip, { lazyEntries: true }, (error, archive) => {
            if (error) return reject(error);
            const entries = [];
            archive.on('entry', entry => { entries.push(entry.fileName); archive.readEntry(); });
            archive.on('end', () => resolve(entries));
            archive.readEntry();
        }));
        assert.ok(names.includes('chats/Bot/a.jsonl'), names.join(','));

        const estimate = await fetch(`${base}/backup/estimate`);
        assert.equal(estimate.status, 200);
        assert.ok((await estimate.json()).estimatedBytes > 0);

        // Account changes stay with the controller.
        const changePassword = await post('/change-password', { handle, newPassword: 'x' });
        assert.equal(changePassword.status, 423);
    } finally {
        await new Promise(resolve => server.close(resolve));
    }
});

test('a controller administrator page heartbeat is accepted instead of being answered as a stale user page', async () => {
    const { default: express } = await import('express');
    const { default: storage } = await import('node-persist');
    await users.initUserStorage(root);
    const handle = 'heartbeat-admin';
    await storage.setItem(users.toKey(handle), { handle, name: handle, admin: true, enabled: true, created: 1 });

    let session = {};
    const app = express();
    app.use(express.json());
    app.use((request, _response, next) => {
        request.session = session;
        next();
    });
    app.use('/api/users', routers.publicUsers.router);
    const server = await new Promise(resolve => { const listener = app.listen(0, '127.0.0.1', () => resolve(listener)); });
    const heartbeat = () => fetch(`http://127.0.0.1:${server.address().port}/api/users/heartbeat`, {
        method: 'POST', headers: { 'content-type': 'application/json' }, body: '{}',
    });
    try {
        session = { handle, stcontrolAdmin: { adminId: 1, permissionVersion: 1, controllerGeneration: 1 } };
        assert.equal((await heartbeat()).status, 200);

        // An ordinary page without a managed lease is still told it is stale.
        session = { handle };
        const stale = await heartbeat();
        assert.equal(stale.status, 409);
        assert.equal((await stale.json()).code, 'stale_writer_session');
    } finally {
        await new Promise(resolve => server.close(resolve));
    }
});

// Last: it changes the control mode.
test('the sign-in and sign-up pages send the browser to the Controller instead of a 423 dead end', async () => {
    const controller = 'https://controller.example/';
    assert.equal(adapter.getControllerAccountPage('register', controller), 'https://controller.example/register');
    // No usable Controller address: answer as before
    assert.equal(adapter.getControllerAccountPage('login', ''), '');
    assert.equal(adapter.getControllerAccountPage('login', 'javascript:alert(1)'), '');

    await adapter.applyStcontrolMode({
        mode: adapter.STCONTROL_MODES.MANAGED,
        mode_generation: 5,
        controller_generation: 3,
        reason_code: 'controller_recovered',
    });
    assert.equal(adapter.getControllerAccountPage('login', controller), 'https://controller.example/login');
    assert.equal(adapter.getControllerAccountPage('register', controller), 'https://controller.example/register');

    await adapter.applyStcontrolMode({
        mode: adapter.STCONTROL_MODES.INDEPENDENT,
        mode_generation: 6,
        controller_generation: 3,
        reason_code: 'outage_confirmed',
    });
    // Independent (outage): native sign-in works on the node, sign-up still belongs to the Controller
    assert.equal(adapter.getControllerAccountPage('login', controller), '');
    assert.equal(adapter.getControllerAccountPage('register', controller), 'https://controller.example/register');
});
