/* eslint-disable playwright/expect-expect -- Node test runner uses assert instead of Playwright expect. */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

import express from 'express';

import { write } from '../src/character-card-parser.js';

// Small limits so that small fixture cards behave like megabyte-sized ones
process.env.SILLYTAVERN_PERFORMANCE_CHARACTERLISTBUDGET_TOTALBYTES = '24000';
process.env.SILLYTAVERN_PERFORMANCE_CHARACTERLISTBUDGET_CARDBYTES = '40000';

const basePng = fs.readFileSync(new URL('../default/content/user-default.png', import.meta.url));

function makeCard(name, scriptChars) {
    return {
        spec: 'chara_card_v2',
        spec_version: '2.0',
        name,
        description: `description of ${name}`,
        first_mes: `hello from ${name}`,
        chat: `${name} - chat`,
        create_date: '2026-12-01T00:00:00.000Z',
        data: {
            name,
            description: `description of ${name}`,
            first_mes: `hello from ${name}`,
            creator_notes: `notes of ${name}`,
            character_version: '1.0',
            tags: ['tag'],
            extensions: {
                fav: false,
                world: `${name}-world`,
                tavern_helper: { scripts: [{ id: 'script', content: 's'.repeat(scriptChars) }], variables: {} },
                regex_scripts: [{ scriptName: 'r', replaceString: 'r'.repeat(10) }],
            },
            character_book: { entries: [{ content: 'lore' }] },
        },
    };
}

test('a library over the budget lists its largest cards as summaries and still serves them whole', async t => {
    const root = await fs.promises.mkdtemp(path.join(os.tmpdir(), 'sillytavern-character-budget-'));
    const directories = {
        root,
        characters: path.join(root, 'characters'),
        chats: path.join(root, 'chats'),
        worlds: path.join(root, 'worlds'),
        userImages: path.join(root, 'user', 'images'),
        backgrounds: path.join(root, 'backgrounds'),
    };
    await Promise.all(Object.values(directories).slice(1).map(directory => fs.promises.mkdir(directory, { recursive: true })));
    // Entry size is about twice the card text: small 2x~1.2K, medium 2x~4.2K, large 2x~9.2K, bundle 2x~30K (over the per-card limit)
    const sizes = { small: 500, medium: 3500, large: 8500, bundle: 29500 };
    for (const [name, scriptChars] of Object.entries(sizes)) {
        fs.writeFileSync(path.join(directories.characters, `${name}.png`), write(basePng, JSON.stringify(makeCard(name, scriptChars))));
    }

    global.DATA_ROOT = root;
    const { setConfigFilePath } = await import('../src/util.js');
    setConfigFilePath(fileURLToPath(new URL('../default/config.yaml', import.meta.url)));
    const { router, diskCache } = await import('../src/endpoints/characters.js');
    const app = express();
    app.use(express.json());
    app.use((request, _response, next) => {
        request.user = { profile: { handle: 'budget-test-user' }, directories };
        next();
    });
    app.use('/api/characters', router);
    const server = await new Promise((resolve, reject) => {
        const listener = app.listen(0, '127.0.0.1', () => resolve(listener));
        listener.once('error', reject);
    });
    t.after(async () => {
        diskCache.dispose();
        (await import('../src/system-monitor.js')).default.destroy();
        server.closeAllConnections();
        await new Promise(resolve => server.close(resolve));
        // system-monitor persists once more on exit: remove the test root only then
        process.once('exit', () => fs.rmSync(root, { recursive: true, force: true }));
    });
    const post = (route, body) => fetch(`http://127.0.0.1:${server.address().port}/api/characters/${route}`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(body),
    });
    const byName = list => Object.fromEntries(list.map(character => [character.name, character]));

    // Plain list (a browser without stored copies)
    const plain = await post('all', {});
    assert.equal(plain.status, 200);
    const list = await plain.json();
    assert.deepEqual(list.map(character => character.name).sort(), ['bundle', 'large', 'medium', 'small']);
    const entries = byName(list);
    // bundle: over the per-card limit. large + medium + small is over the total: large goes, the other two fit.
    assert.deepEqual(Object.fromEntries(Object.entries(entries).map(([name, entry]) => [name, entry.shallow === true])), { small: false, medium: false, large: true, bundle: true });

    // Complete entries are exactly what they were: whole card and its raw text
    assert.equal(entries.small.data.extensions.tavern_helper.scripts[0].content.length, sizes.small);
    assert.equal(JSON.parse(entries.small.json_data).data.extensions.tavern_helper.scripts[0].content.length, sizes.small);
    assert.equal(entries.medium.description, 'description of medium');

    // Summaries: what the list shows and the card's own texts, nothing heavy and no extension data in part
    for (const name of ['bundle', 'large']) {
        const summary = entries[name];
        assert.equal(summary.avatar, `${name}.png`);
        assert.equal(summary.chat, `${name} - chat`);
        assert.equal(summary.data.creator_notes, `notes of ${name}`);
        assert.equal(summary.data.character_version, '1.0');
        assert.deepEqual(summary.data.tags, ['tag']);
        assert.equal(summary.description, `description of ${name}`);
        assert.equal(summary.first_mes, `hello from ${name}`);
        assert.equal(summary.data.description, `description of ${name}`);
        assert.deepEqual(Object.keys(summary.data.extensions).sort(), ['fav', 'world']);
        assert.equal(summary.data.extensions.world, `${name}-world`);
        assert.equal(summary.json_data, undefined);
        assert.equal(summary.data.character_book, undefined);
        assert.ok(JSON.stringify(summary).length < 1500, `${JSON.stringify(summary).length} characters`);
    }
    assert.ok(JSON.stringify(list).length < 24000 + 4000, `list is ${JSON.stringify(list).length} characters`);

    // Opening a summarized character gets the whole card
    const whole = await (await post('get', { avatar_url: 'bundle.png' })).json();
    assert.equal(whole.shallow, undefined);
    assert.equal(whole.data.extensions.tavern_helper.scripts[0].content.length, sizes.bundle);
    assert.equal(JSON.parse(whole.json_data).data.character_book.entries[0].content, 'lore');

    // Browsers with stored copies: first everything, then nothing, summaries included
    const first = await post('all', { cached: {} });
    assert.ok(String(first.headers.get('content-type')).startsWith('text/plain'));
    const firstLines = (await first.text()).split('\n');
    const header = JSON.parse(firstLines[0]);
    assert.equal(firstLines.length, 5);
    const versions = Object.fromEntries(header.list.map(([avatar, version]) => [avatar, version]));
    assert.ok(Object.values(versions).every(version => version.length > 0));
    const again = await post('all', { cached: versions });
    const againLines = (await again.text()).split('\n');
    assert.equal(againLines.length, 1, 'nothing is sent again');
    assert.ok(JSON.parse(againLines[0]).list.every(entry => entry[4] === 0));

    // The large card is removed: what is left fits, so nothing changes for the remaining complete cards,
    // while the bundle stays a summary on its own size
    fs.rmSync(path.join(directories.characters, 'large.png'));
    const { invalidateCharacterListCache } = await import('../src/character-list-cache.js');
    invalidateCharacterListCache('budget-test-user');
    const after = byName(await (await post('all', {})).json());
    assert.deepEqual(Object.fromEntries(Object.entries(after).map(([name, entry]) => [name, entry.shallow === true])), { small: false, medium: false, bundle: true });
});
