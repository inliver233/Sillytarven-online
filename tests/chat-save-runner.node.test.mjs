import assert from 'node:assert/strict';
import test from 'node:test';

import { ChatSaveRunner } from '../public/scripts/util/chat-save-runner.js';

const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));

/** A save that finishes when told to; records how the chat looked when each save started */
function manualSaves(chat) {
    const started = [];
    const pending = [];
    return {
        started,
        save: () => {
            started.push(chat.length);
            return new Promise(resolve => pending.push(resolve));
        },
        finish: (saved = true) => pending.shift()(saved),
    };
}

test('a single request saves once, after the start pause', async () => {
    const states = [];
    let saves = 0;
    const runner = new ChatSaveRunner({ save: async () => { saves++; return true; }, onSavingChange: saving => states.push(saving), startDelayMs: 20 });
    const request = runner.request();
    assert.equal(runner.pending, true);
    assert.equal(saves, 0);
    assert.deepEqual(states, [], 'not saving during the start pause');
    assert.equal(await request, true);
    assert.equal(saves, 1);
    assert.deepEqual(states, [true, false]);
    assert.equal(runner.pending, false);
});

test('requests during the start pause are part of the save that follows it', async () => {
    let saves = 0;
    const runner = new ChatSaveRunner({ save: async () => { saves++; return true; }, startDelayMs: 30 });
    const results = await Promise.all([runner.request(), runner.request(), runner.request()]);
    assert.deepEqual(results, [true, true, true]);
    assert.equal(saves, 1);
});

test('changes made while a slow save runs are saved by one more save right after it', async () => {
    const chat = ['a', 'b', 'c'];
    const states = [];
    const saves = manualSaves(chat);
    const runner = new ChatSaveRunner({ save: saves.save, onSavingChange: saving => states.push(saving), startDelayMs: 0 });

    const first = runner.request();
    await sleep(10);
    assert.deepEqual(saves.started, [3]);

    // Two changes while the first save is still on its way (it took over a second before: both were dropped)
    chat.pop();
    const second = runner.request();
    chat.pop();
    const third = runner.request();
    await sleep(10);
    assert.deepEqual(saves.started, [3], 'saves do not overlap');

    saves.finish(true);
    await sleep(10);
    assert.deepEqual(saves.started, [3, 1], 'one follow-up save, with the chat as it is then');
    assert.deepEqual(states, [true], 'still saving between the two');
    saves.finish(true);
    assert.deepEqual(await Promise.all([first, second, third]), [true, true, true]);
    assert.deepEqual(states, [true, false]);
    assert.equal(runner.pending, false);
});

test('callers get the result of the save that covers them', async () => {
    const saves = manualSaves([]);
    const runner = new ChatSaveRunner({ save: saves.save, startDelayMs: 0 });
    const first = runner.request();
    await sleep(5);
    const second = runner.request();
    saves.finish(true);
    await sleep(5);
    saves.finish(false);
    assert.equal(await first, true, 'its own save went through, whatever happened to the one after it');
    assert.equal(await second, false, 'the save that covered the second request failed');
});

test('a caller is released by the save that covers it, while others keep asking for more saves', async () => {
    const saves = manualSaves([]);
    const states = [];
    const runner = new ChatSaveRunner({ save: saves.save, onSavingChange: saving => states.push(saving), startDelayMs: 0 });
    const done = [];
    const track = (name, request) => request.then(saved => done.push(`${name}:${saved}`));

    track('send', runner.request());
    await sleep(5);
    // An extension asks again during every save, for as long as the test goes on
    track('extension-1', runner.request());
    saves.finish(true);
    await sleep(5);
    assert.deepEqual(done, ['send:true'], 'sending the message does not wait for the saves that follow');
    assert.equal(runner.pending, true);

    track('generate', runner.request());
    track('extension-2', runner.request());
    saves.finish(true);
    await sleep(5);
    assert.deepEqual(done, ['send:true', 'extension-1:true'], 'asked during save 2, so covered by save 3');
    saves.finish(true);
    await sleep(5);
    assert.deepEqual(done, ['send:true', 'extension-1:true', 'generate:true', 'extension-2:true']);
    assert.equal(saves.started.length, 3, 'two requests during one save share the save after it');
    assert.equal(runner.pending, false);
    assert.deepEqual(states, [true, false], 'saving is reported once for the whole row of saves');
});

test('a save that throws counts as not saved, and the next request starts a new save', async () => {
    let calls = 0;
    const runner = new ChatSaveRunner({ save: async () => { if (++calls === 1) throw new Error('offline'); return true; }, startDelayMs: 0 });
    assert.equal(await runner.request(), false);
    assert.equal(runner.pending, false);
    assert.equal(await runner.request(), true);
    assert.equal(calls, 2);
});

test('a caller stops waiting for a stuck save, which still gets its follow-up', async () => {
    const saves = manualSaves([]);
    const runner = new ChatSaveRunner({ save: saves.save, startDelayMs: 0, waitMs: 40 });
    const first = runner.request();
    await sleep(5);
    assert.equal(await runner.request(), false, 'gave up waiting');
    assert.equal(runner.pending, true);
    saves.finish(true);
    await sleep(5);
    assert.equal(saves.started.length, 2, 'the follow-up save still runs');
    saves.finish(true);
    assert.equal(await first, true);
});

test('a save that takes long is announced as slow, and the notice is withdrawn when it ends', async () => {
    const saves = manualSaves([]);
    const slow = [];
    const runner = new ChatSaveRunner({ save: saves.save, onSlowChange: value => slow.push(value), startDelayMs: 0, slowAfterMs: 30 });
    const request = runner.request();
    await sleep(10);
    assert.deepEqual(slow, []);
    await sleep(40);
    assert.deepEqual(slow, [true]);
    saves.finish(true);
    assert.equal(await request, true);
    assert.deepEqual(slow, [true, false]);

    // A quick save says nothing
    const quick = new ChatSaveRunner({ save: async () => true, onSlowChange: value => slow.push(value), startDelayMs: 0, slowAfterMs: 30 });
    await quick.request();
    await sleep(50);
    assert.deepEqual(slow, [true, false]);
});

test('several ordinary saves in a row are not announced as slow, however long they take together', async () => {
    const saves = manualSaves([]);
    const slow = [];
    const runner = new ChatSaveRunner({ save: saves.save, onSlowChange: value => slow.push(value), startDelayMs: 0, slowAfterMs: 40 });
    const requests = [runner.request()];
    // Each save takes 25 ms and another one is asked for while it runs: 100 ms of saving in all
    for (let round = 0; round < 4; round++) {
        await sleep(15);
        if (round < 3) requests.push(runner.request());
        await sleep(10);
        saves.finish(true);
        await sleep(1);
    }
    assert.deepEqual(await Promise.all(requests), [true, true, true, true]);
    assert.equal(saves.started.length, 4);
    assert.deepEqual(slow, []);

    // A slow save among them is still announced, and the notice stays until saving is over
    const second = [runner.request()];
    await sleep(10);
    second.push(runner.request());
    saves.finish(true);
    await sleep(60);
    assert.deepEqual(slow, [true], 'the second save alone took longer than the limit');
    saves.finish(true);
    assert.deepEqual(await Promise.all(second), [true, true]);
    assert.deepEqual(slow, [true, false]);
});
