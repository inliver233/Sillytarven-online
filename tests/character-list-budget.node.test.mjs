import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

import { CharacterListCache } from '../src/character-list-cache.js';
import { applyCharacterListBudget, CHARACTER_COST, createCharacterListBudget, estimateCharacterCost, getCharacterForm } from '../src/character-list-budget.js';
import { buildCharacterListDelta, getCharacterVersion, VOLATILE_CHARACTER } from '../src/character-list-delta.js';
import { rebuildCharacterList } from '../public/scripts/util/character-list-store.js';

const complete = (avatar, cost, extra = {}) => ({ name: avatar.replace('.png', ''), avatar, description: 'x'.repeat(8), json_data: '{}', chat_size: 1, date_last_chat: 1, [CHARACTER_COST]: cost, ...extra });
/** A summary costs a tenth of the complete entry here (at least 10). */
const minimize = character => {
    const minimal = { shallow: true, name: character.name, avatar: character.avatar, chat_size: character.chat_size, date_last_chat: character.date_last_chat };
    if (character[VOLATILE_CHARACTER]) minimal[VOLATILE_CHARACTER] = true;
    return minimal;
};
const summarize = character => ({ ...minimize(character), first_mes: 'hello', [CHARACTER_COST]: Math.max(10, Math.round(character[CHARACTER_COST] / 10)), ...(character[VOLATILE_CHARACTER] ? { [VOLATILE_CHARACTER]: true } : {}) });
const forms = characters => characters.map(character => `${character.avatar}:${getCharacterForm(character)}`);
const apply = (characters, budget) => applyCharacterListBudget(characters, createCharacterListBudget(budget), { summarize, minimize });

test('budget sizes: unset, zero and invalid values mean no limit', () => {
    assert.deepEqual({ ...createCharacterListBudget() }, { totalBytes: 0, cardBytes: 0 });
    assert.deepEqual({ ...createCharacterListBudget({ totalBytes: '16777216', cardBytes: 2097152.9 }) }, { totalBytes: 16777216, cardBytes: 2097152 });
    assert.deepEqual({ ...createCharacterListBudget({ totalBytes: -5, cardBytes: 'abc' }) }, { totalBytes: 0, cardBytes: 0 });
    assert.equal(estimateCharacterCost('x'.repeat(1000)), 2000);
    assert.equal(estimateCharacterCost(undefined), 0);
});

test('a library within the budget is sent exactly as before', () => {
    const characters = [complete('a.png', 300), complete('b.png', 500), complete('c.png', 100)];
    const result = apply(characters, { totalBytes: 900, cardBytes: 500 });
    assert.deepEqual(result.characters, characters);
    result.characters.forEach((character, index) => assert.equal(character, characters[index], 'the same objects, untouched'));
    assert.deepEqual([result.summarized, result.minimal, result.totalBytes], [0, 0, 900]);

    assert.deepEqual(forms(apply([complete('a.png', 10 ** 9)], {}).characters), ['a.png:complete']);
});

test('over the budget, the largest cards become summaries until the list fits; order is kept', () => {
    const characters = [complete('small.png', 100), complete('huge.png', 5000), complete('mid.png', 800), complete('big.png', 2000), complete('tiny.png', 50)];
    // 7950 in all. Without huge: 2950 + its summary 500 = 3450. Without big as well: 950 + 500 + 200 = 1650.
    const result = apply(characters, { totalBytes: 2000 });
    assert.deepEqual(forms(result.characters), ['small.png:complete', 'huge.png:summary', 'mid.png:complete', 'big.png:summary', 'tiny.png:complete']);
    assert.deepEqual([result.summarized, result.minimal, result.totalBytes], [2, 0, 1650]);
    assert.equal(result.characters[1].first_mes, 'hello', 'a summary keeps the light fields');
    assert.equal(characters[1].shallow, undefined, 'the entries passed in are not changed');
});

test('when even the summaries do not fit, the largest become minimal entries; every card stays listed', () => {
    const characters = [complete('small.png', 100), complete('huge.png', 5000), complete('mid.png', 800), complete('big.png', 2000), complete('tiny.png', 50)];
    // All summarized: 10 + 500 + 80 + 200 + 10 = 800. The budget of 350 takes huge (500) down to minimal: 300.
    const result = apply(characters, { totalBytes: 350 });
    assert.deepEqual(forms(result.characters), ['small.png:summary', 'huge.png:minimal', 'mid.png:summary', 'big.png:summary', 'tiny.png:summary']);
    assert.deepEqual([result.summarized, result.minimal, result.totalBytes], [5, 1, 300]);
    assert.deepEqual(result.characters.map(character => character.name), ['small', 'huge', 'mid', 'big', 'tiny']);
    assert.equal(result.characters[1].first_mes, undefined);

    const none = apply(characters, { totalBytes: 1 });
    assert.deepEqual([none.summarized, none.minimal, none.totalBytes], [5, 5, 0]);
    assert.deepEqual(none.characters.map(character => character.name), ['small', 'huge', 'mid', 'big', 'tiny']);
});

test('a card above the per-card limit is a summary even in a small library', () => {
    const characters = [complete('a.png', 100), complete('script-bundle.png', 3000)];
    const result = apply(characters, { totalBytes: 100000, cardBytes: 2000 });
    assert.deepEqual(forms(result.characters), ['a.png:complete', 'script-bundle.png:summary']);
    assert.deepEqual([result.summarized, result.minimal, result.totalBytes], [1, 0, 400]);
});

test('entries that are already summaries are counted and kept unless the list is over', () => {
    const minimalAlready = { shallow: true, name: 'old', avatar: 'old.png' };
    const summaryAlready = { shallow: true, name: 'sum', avatar: 'sum.png', [CHARACTER_COST]: 300 };
    const characters = [minimalAlready, summaryAlready, complete('a.png', 600), complete('b.png', 600)];
    const result = apply(characters, { totalBytes: 1000 });
    assert.equal(result.characters[0], minimalAlready);
    assert.equal(result.characters[1], summaryAlready);
    // 1500 in all: a.png (the earlier of two equal ones) becomes a summary of 60 -> 960
    assert.deepEqual(forms(result.characters), ['old.png:minimal', 'sum.png:summary', 'a.png:summary', 'b.png:complete']);
    assert.deepEqual([result.summarized, result.minimal, result.totalBytes], [3, 1, 960]);
});

test('a card changing between complete and summary is sent again, never mixed up with the other form', () => {
    const stats = { size: 100, mtimeMs: 1, ctimeMs: 1, ino: 7 };
    const versions = ['complete', 'summary', 'minimal'].map(form => getCharacterVersion('alice', 'a.png', stats, form));
    assert.equal(new Set(versions).size, 3);
    assert.equal(getCharacterVersion('alice', 'a.png', stats), versions[0]);

    const fileStats = new Map([['a.png', stats], ['b.png', { ...stats, ino: 8 }]]);
    // What the browser holds: plain objects, so a summary is told from a minimal entry by its light fields
    const received = characters => characters.map(character => `${character.avatar}:${character.shallow ? (character.first_mes ? 'summary' : 'minimal') : 'complete'}`);
    const budget = { totalBytes: 1000 };
    const known = stored => new Map([...stored].map(([avatar, entry]) => [avatar, entry.version]));
    const keep = (stored, result) => {
        const next = new Map(stored);
        for (const { avatar, version, json } of result.fresh) next.set(avatar, { version, json });
        return next;
    };

    // The library fits: both cards complete, and the browser stores them
    let library = [complete('a.png', 600), complete('b.png', 300)];
    let list = apply(library, budget).characters;
    let delta = buildCharacterListDelta(list, fileStats, 'alice', new Map());
    let result = rebuildCharacterList(delta.body, new Map());
    let stored = keep(new Map(), result);
    assert.deepEqual(received(result.characters), ['a.png:complete', 'b.png:complete']);

    // A big card is added: a.png (unchanged on disk) now has to be a summary and is sent as one
    fileStats.set('c.png', { ...stats, ino: 9 });
    library = [complete('a.png', 600), complete('b.png', 300), complete('c.png', 500)];
    list = apply(library, budget).characters;
    delta = buildCharacterListDelta(list, fileStats, 'alice', known(stored));
    assert.deepEqual([delta.sent, delta.reused], [2, 1], 'a.png again (as a summary) and the new card');
    result = rebuildCharacterList(delta.body, stored);
    stored = keep(stored, result);
    assert.deepEqual(received(result.characters), ['a.png:summary', 'b.png:complete', 'c.png:complete']);
    assert.equal(result.characters[0].description, undefined, 'the complete copy the browser held is not used');

    // Nothing changes: nothing is sent, summaries included
    delta = buildCharacterListDelta(list, fileStats, 'alice', known(stored));
    assert.deepEqual([delta.sent, delta.reused], [0, 3]);
    assert.deepEqual(received(rebuildCharacterList(delta.body, stored).characters), ['a.png:summary', 'b.png:complete', 'c.png:complete']);

    // The big card is deleted: a.png is complete again and is sent whole
    fileStats.delete('c.png');
    library = [complete('a.png', 600), complete('b.png', 300)];
    list = apply(library, budget).characters;
    delta = buildCharacterListDelta(list, fileStats, 'alice', known(stored));
    assert.deepEqual([delta.sent, delta.reused], [1, 1]);
    result = rebuildCharacterList(delta.body, stored);
    assert.deepEqual(received(result.characters), ['a.png:complete', 'b.png:complete']);
    assert.equal(result.characters[0].description, 'x'.repeat(8));
});

test('a summary of a card that reads differently every time is still always sent', () => {
    const fileStats = new Map([['a.png', { size: 1, mtimeMs: 1, ctimeMs: 1, ino: 1 }]]);
    const list = apply([complete('a.png', 5000, { [VOLATILE_CHARACTER]: true })], { totalBytes: 600 }).characters;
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
            return apply(characters, { totalBytes: 2000 }).characters;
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
