import assert from 'node:assert/strict';
import test from 'node:test';

import { isOwnRevisionConflict, saveAttemptTimeoutMs, SAVE_ATTEMPT_BASE_TIMEOUT_MS, sendWithRetry } from '../public/scripts/util/save-retry.js';

const noWait = () => Promise.resolve();
const json = (status, body) => new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });

test('a dropped connection or a passing outage is retried, then the answer comes back', async () => {
    for (const failure of [
        () => { throw new TypeError('Failed to fetch'); },
        () => new Response('', { status: 503 }),
        () => new Response('', { status: 524 }),
        () => json(423, { code: 'user_quiescing' }),
    ]) {
        let calls = 0;
        const response = await sendWithRetry(async () => (++calls === 1 ? failure() : json(200, { result: 'ok' })), { wait: noWait });
        assert.equal(response.status, 200);
        assert.equal(calls, 2);
    }
});

test('real answers are not retried', async () => {
    for (const status of [400, 409, 413, 500]) {
        let calls = 0;
        const response = await sendWithRetry(async () => { calls++; return json(status, { error: 'x' }); }, { wait: noWait });
        assert.equal(response.status, status);
        assert.equal(calls, 1, String(status));
    }
    let calls = 0;
    const frozen = await sendWithRetry(async () => { calls++; return json(423, { code: 'user_data_frozen' }); }, { wait: noWait });
    assert.equal(frozen.status, 423);
    assert.equal(calls, 1);
});

test('it gives up after two retries: the last answer or error goes back', async () => {
    let calls = 0;
    const response = await sendWithRetry(async () => { calls++; return new Response('', { status: 502 }); }, { wait: noWait });
    assert.equal(response.status, 502);
    assert.equal(calls, 3);
    calls = 0;
    await assert.rejects(sendWithRetry(async () => { calls++; throw new TypeError('Failed to fetch'); }, { wait: noWait }), TypeError);
    assert.equal(calls, 3);
    // Aborted on purpose: no retry
    calls = 0;
    await assert.rejects(sendWithRetry(async () => { calls++; throw new DOMException('stop', 'AbortError'); }, { wait: noWait }));
    assert.equal(calls, 1);
});

test('a refusal whose stored revision is the one this save proposed is its own earlier try', () => {
    const conflict = new Response('', { status: 409 });
    assert.equal(isOwnRevisionConflict(conflict, { error: 'revision_conflict', currentRevision: 'abc' }, 'abc'), true);
    assert.equal(isOwnRevisionConflict(conflict, { error: 'revision_conflict', currentRevision: 'other' }, 'abc'), false);
    assert.equal(isOwnRevisionConflict(new Response('', { status: 400 }), { error: 'revision_conflict', currentRevision: 'abc' }, 'abc'), false);
});

/** A request that never answers; it fails only when its signal is aborted, like fetch */
const hangs = signal => new Promise((_, reject) => {
    signal.addEventListener('abort', () => reject(Object.assign(new Error('The operation was aborted.'), { name: 'AbortError' })));
});

test('a request that hangs is cut off at the time limit and tried again', async () => {
    let calls = 0;
    const started = Date.now();
    const response = await sendWithRetry(signal => (++calls === 1 ? hangs(signal) : Promise.resolve(json(200, { result: 'ok' }))), { wait: noWait, timeoutMs: 40 });
    assert.equal(response.status, 200);
    assert.equal(calls, 2);
    assert.ok(Date.now() - started < 1000);
});

test('a request that always hangs fails with a timeout error after the retries', async () => {
    let calls = 0;
    await assert.rejects(
        sendWithRetry(signal => { calls++; return hangs(signal); }, { wait: noWait, timeoutMs: 20 }),
        error => error.name === 'TimeoutError' && /no answer/.test(error.message),
    );
    assert.equal(calls, 3);
});

test('the time limit does not touch a request that answers in time, and an abort from elsewhere is not retried', async () => {
    let signalSeen = null;
    const response = await sendWithRetry(async signal => { signalSeen = signal; return json(200, {}); }, { wait: noWait, timeoutMs: 30 });
    assert.equal(response.status, 200);
    await new Promise(resolve => setTimeout(resolve, 60));
    assert.equal(signalSeen.aborted, false, 'the timer was left running after the answer');

    let calls = 0;
    await assert.rejects(
        sendWithRetry(async () => { calls++; throw Object.assign(new Error('aborted by the page'), { name: 'AbortError' }); }, { wait: noWait, timeoutMs: 5000 }),
        error => error.name === 'AbortError',
    );
    assert.equal(calls, 1);
    // Without a time limit no signal is made (callers that do not pass one on keep working)
    await sendWithRetry(async signal => { assert.equal(signal, undefined); return json(200, {}); }, { wait: noWait });
});

test('bigger request bodies get more time, within a ceiling', () => {
    assert.equal(saveAttemptTimeoutMs(undefined), SAVE_ATTEMPT_BASE_TIMEOUT_MS);
    assert.equal(saveAttemptTimeoutMs(''), SAVE_ATTEMPT_BASE_TIMEOUT_MS);
    // 1 MB of compressed bytes at 20 KB/s: about 52 s more
    assert.equal(saveAttemptTimeoutMs(new Uint8Array(1024 * 1024)), SAVE_ATTEMPT_BASE_TIMEOUT_MS + Math.ceil(1024 * 1024 / 20));
    assert.ok(saveAttemptTimeoutMs('x'.repeat(1000)) > SAVE_ATTEMPT_BASE_TIMEOUT_MS);
    assert.equal(saveAttemptTimeoutMs(new Uint8Array(200 * 1024 * 1024)), 10 * 60_000);
});
