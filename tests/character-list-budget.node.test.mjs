import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

import { CharacterListCache } from '../src/character-list-cache.js';
import { applyCharacterListBudget, CHARACTER_COST, createCharacterListBudget, estimateCharacterCost } from '../src/character-list-budget.js';
import { buildCharacterListDelta, getCharacterVersion, VOLATILE_CHARACTER } from '../src/character-list-delta.js';
import { rebuildCharacterList } from '../public/scripts/util/character-list-store.js';

const complete = (avatar, cost, extra = {}) => ({ name: avatar.replace('.png', ''), avatar, description: 'x'.repeat(8), json_data: '{}', chat_size: 1, date_last_chat: 1, [CHARACTER_COST]: cost, ...extra });
const summarize = character => {
    const summary = { shallow: true, name: character.name, avatar: character.avatar, chat_size: character.chat_size, date_last_chat: character.date_last_chat };
    if (character[VOLATILE_CHARACTER]) summary[VOLATILE_CHARACTER] = true;
    return summary;
};
const forms = characters => characters.map(character => `${character.avatar}:${character.shallow ? 'summary' : 'complete'}`);

test('budget sizes: unset, zero and invalid values mean no limit', () => {
    assert.deepEqual({ ...createCharacterListBudget() }, { totalBytes: 0, cardBytes: 0 });
    assert.deepEqual({ ...createCharacterListBudget({ totalBytes: '16777216', cardBytes: 2097152.9 }) }, { totalBytes: 16777216, cardBytes: 2097152 });
    assert.deepEqual({ ...createCharacterListBudget({ totalBytes: -5, cardBytes: 'abc' }) }, { totalBytes: 0, cardBytes: 0 });
    assert.equal(estimateCharacterCost('x'.repeat(1000)), 2000);
    assert.equal(estimateCharacterCost(undefined), 0);
});

test('a library within the budget is sent exactly as before', () => {
    const characters = [complete('a.png', 300), complete('b.png', 500), complete('c.png', 100)];
    const result = applyCharacterListBudget(characters, createCharacterListBudget({ totalBytes: 900, cardBytes: 500 }), summarize);
    assert.deepEqual(result.characters, characters);
    result.characters.forEach((character, index) => assert.equal(character, characters[index], 'the same objects, untouched'));
    assert.deepEqual([result.summarized, result.completeBytes], [0, 900]);

    const unlimited = applyCharacterListBudget([complete('a.png', 10 ** 9)], createCharacterListBudget(), summarize);
    assert.deepEqual(forms(unlimited.characters), ['a.png:complete']);
});

test('over the budget, the largest cards become summaries until the rest fits; order is kept', () => {
    const characters = [complete('small.png', 100), complete('huge.png', 5000), complete('mid.png', 800), complete('big.png', 2000), complete('tiny.png', 50)];
    const result = applyCharacterListBudget(characters, createCharacterListBudget({ totalBytes: 1000 }), summarize);
    assert.deepEqual(forms(result.characters), ['small.png:complete', 'huge.png:summary', 'mid.png:complete', 'big.png:summary', 'tiny.png:complete']);
    assert.deepEqual([result.summarized, result.completeBytes], [2, 950]);
    assert.equal(characters[1].shallow, undefined, 'the entries passed in are not changed');

    // Nothing fits: everything is a summary, the list is still complete in names
    const none = applyCharacterListBudget(characters, createCharacterListBudget({ totalBytes: 10 }), summarize);
    assert.deepEqual(none.characters.map(character => character.name), ['small', 'huge', 'mid', 'big', 'tiny']);
    assert.deepEqual([none.summarized, none.completeBytes], [5, 0]);
});

test('a card above the per-card limit is a summary even in a small library', () => {
    const characters = [complete('a.png', 100), complete('script-bundle.png', 3000)];
    const result = applyCharacterListBudget(characters, createCharacterListBudget({ totalBytes: 100000, cardBytes: 2000 }), summarize);
    assert.deepEqual(forms(result.characters), ['a.png:complete', 'script-bundle.png:summary']);
    assert.deepEqual([result.summarized, result.completeBytes], [1, 100]);
});

test('entries that are already summaries stay as they are and do not count', () => {
    const already = { shallow: true, name: 'old', avatar: 'old.png' };
    const characters = [already, complete('a.png', 600), complete('b.png', 600)];
    const result = applyCharacterListBudget(characters, createCharacterListBudget({ totalBytes: 700 }), summarize);
    assert.equal(result.characters[0], already);
    // Equal sizes: the earlier one goes first, so the outcome does not depend on anything else
    assert.deepEqual(forms(result.characters), ['old.png:summary', 'a.png:summary', 'b.png:complete']);
    assert.deepEqual([result.summarized, result.completeBytes], [2, 600]);
});

test('a card changing between complete and summary is sent again, never mixed up with the other form', () => {
    const stats = { size: 100, mtimeMs: 1, ctimeMs: 1, ino: 7 };
    assert.notEqual(getCharacterVersion('alice', 'a.png', stats, true), getCharacterVersion('alice', 'a.png', stats, false));
    assert.equal(getCharacterVersion('alice', 'a.png', stats), getCharacterVersion('alice', 'a.png', stats, false));

    const fileStats = new Map([['a.png', stats], ['b.png', { ...stats, ino: 8 }]]);
    const budget = createCharacterListBudget({ totalBytes: 1000 });
    const known = stored => new Map([...stored].map(([avatar, entry]) => [avatar, entry.version]));
    const keep = (stored, result) => {
        const next = new Map(stored);
        for (const { avatar, version, json } of result.fresh) next.set(avatar, { version, json });
        return next;
    };

    // The library fits: both cards complete, and the browser stores them
    let library = [complete('a.png', 600), complete('b.png', 300)];
    let list = applyCharacterListBudget(library, budget, summarize).characters;
    let delta = buildCharacterListDelta(list, fileStats, 'alice', new Map());
    let result = rebuildCharacterList(delta.body, new Map());
    let stored = keep(new Map(), result);
    assert.deepEqual(forms(result.characters), ['a.png:complete', 'b.png:complete']);

    // A big card is added: a.png (unchanged on disk) now has to be a summary and is sent as one
    fileStats.set('c.png', { ...stats, ino: 9 });
    library = [complete('a.png', 600), complete('b.png', 300), complete('c.png', 500)];
    list = applyCharacterListBudget(library, budget, summarize).characters;
    delta = buildCharacterListDelta(list, fileStats, 'alice', known(stored));
    assert.deepEqual([delta.sent, delta.reused], [2, 1], 'a.png again (as a summary) and the new card');
    result = rebuildCharacterList(delta.body, stored);
    stored = keep(stored, result);
    assert.deepEqual(forms(result.characters), ['a.png:summary', 'b.png:complete', 'c.png:complete']);
    assert.equal(result.characters[0].description, undefined, 'the complete copy the browser held is not used');

    // Nothing changes: nothing is sent, summaries included
    delta = buildCharacterListDelta(list, fileStats, 'alice', known(stored));
    assert.deepEqual([delta.sent, delta.reused], [0, 3]);
    assert.deepEqual(forms(rebuildCharacterList(delta.body, stored).characters), ['a.png:summary', 'b.png:complete', 'c.png:complete']);

    // The big card is deleted: a.png is complete again and is sent whole
    fileStats.delete('c.png');
    library = [complete('a.png', 600), complete('b.png', 300)];
    list = applyCharacterListBudget(library, budget, summarize).characters;
    delta = buildCharacterListDelta(list, fileStats, 'alice', known(stored));
    assert.deepEqual([delta.sent, delta.reused], [1, 1]);
    result = rebuildCharacterList(delta.body, stored);
    assert.deepEqual(forms(result.characters), ['a.png:complete', 'b.png:complete']);
    assert.equal(result.characters[0].description, 'x'.repeat(8));
});

test('a summary of a card that reads differently every time is still always sent', () => {
    const fileStats = new Map([['a.png', { size: 1, mtimeMs: 1, ctimeMs: 1, ino: 1 }]]);
    const list = applyCharacterListBudget([complete('a.png', 5000, { [VOLATILE_CHARACTER]: true })], createCharacterListBudget({ totalBytes: 100 }), summarize).characters;
    assert.equal(list[0].shallow, true);
    const first = buildCharacterListDelta(list, fileStats, 'alice', new Map());
    const version = JSON.parse(first.body.split('\n')[0]).list[0][1];
    assert.equal(version, '');
    assert.equal(buildCharacterListDelta(list, fileStats, 'alice', new Map([['a.png', 'anything']])).sent, 1);
});

test('the list cache keeps the list as it is sent: the budget is applied once per build', async t => {
    const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'st-character-budget-'));
    t.after(() => fs.rmSync(directory, { recursive: true, force: true }));
    const costs = { 'a.png': 400, 'b.png': 9000, 'c.png': 300 };
    for (const name of Object.keys(costs)) fs.writeFileSync(path.join(directory, name), 'png');
    const cache = new CharacterListCache({ signatureTtlMs: 60_000 });
    let builds = 0;
    const get = () => cache.get({
        userKey: 'alice',
        directory,
        shallow: false,
        loadCharacter: async file => complete(file, costs[file]),
        finalize: characters => {
            builds++;
            return applyCharacterListBudget(characters, createCharacterListBudget({ totalBytes: 1000 }), summarize).characters;
        },
    });
    const first = await get();
    assert.equal(first.state, 'miss');
    assert.deepEqual(forms(first.characters), ['a.png:complete', 'b.png:summary', 'c.png:complete']);
    const second = await get();
    assert.equal(second.state, 'hit');
    assert.deepEqual(forms(second.characters), ['a.png:complete', 'b.png:summary', 'c.png:complete']);
    assert.equal(builds, 1);
    assert.ok(cache.getStatus().totalBytes < 2000, 'the retained list does not hold the large card');
});
