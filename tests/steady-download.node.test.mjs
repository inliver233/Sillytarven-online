import assert from 'node:assert/strict';
import test from 'node:test';

import { DownloadStalledError, fetchSteadily, readBytesSteadily, steadyResponse } from '../public/scripts/util/steady-download.js';

const readTextSteadily = async (response, options) => new TextDecoder().decode(await readBytesSteadily(response, options));

const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));
const encoder = new TextEncoder();

/**
 * A response whose body arrives as told: each step is a string (a chunk), a number (a pause in
 * ms) or 'hang' (nothing more ever arrives). Records whether the body was cancelled.
 */
function responseOf(steps, { status = 200, headers = {} } = {}) {
    const state = { cancelled: false };
    const body = new ReadableStream({
        async start(controller) {
            for (const step of steps) {
                if (step === 'hang') {
                    return;
                }
                if (typeof step === 'number') {
                    await sleep(step);
                } else if (!state.cancelled) {
                    controller.enqueue(encoder.encode(step));
                }
            }
            if (!state.cancelled) {
                controller.close();
            }
        },
        cancel() {
            state.cancelled = true;
        },
    });
    const response = new Response(body, { status, headers });
    return Object.assign(response, { state });
}

test('a body that arrives in pieces is read whole, with progress', async () => {
    const seen = [];
    const text = await readTextSteadily(responseOf(['{"a":', 10, '"你好', 10, '"}']), { stallMs: 200, onProgress: bytes => seen.push(bytes) });

    assert.equal(text, '{"a":"你好"}');
    assert.deepEqual(seen, [5, 12, 14]);
});

test('a character split across two chunks is decoded correctly', async () => {
    const bytes = encoder.encode('好');
    const body = new ReadableStream({
        start(controller) {
            controller.enqueue(bytes.slice(0, 1));
            controller.enqueue(bytes.slice(1));
            controller.close();
        },
    });

    assert.equal(await readTextSteadily(new Response(body), { stallMs: 200 }), '好');
});

test('a slow body is fine as long as it keeps arriving', async () => {
    const text = await readTextSteadily(responseOf(['a', 40, 'b', 40, 'c', 40, 'd']), { stallMs: 80 });

    assert.equal(text, 'abcd');
});

test('a body that stops arriving is given up and cancelled', async () => {
    const response = responseOf(['partial', 'hang']);
    const started = Date.now();

    await assert.rejects(readBytesSteadily(response, { stallMs: 60 }), DownloadStalledError);
    assert.ok(Date.now() - started < 400);
    await sleep(5);
    assert.equal(response.state.cancelled, true);
});

test('an empty body is an empty text', async () => {
    assert.equal(await readTextSteadily(new Response(null), { stallMs: 50 }), '');
    assert.equal(await readTextSteadily(new Response(''), { stallMs: 50 }), '');
});

test('a good answer is returned without another request', async () => {
    let sent = 0;
    const answers = [];
    const { response, data: text } = await fetchSteadily(async () => { sent++; return responseOf(['ok']); }, { onAnswer: r => answers.push(r.status) });

    assert.equal(text, 'ok');
    assert.equal(response.status, 200);
    assert.equal(sent, 1);
    assert.deepEqual(answers, [200]);
});

test('a body that stalls is requested again, and the caller is told', async () => {
    const responses = [];
    const retries = [];
    const { data: text } = await fetchSteadily(async () => {
        const response = responses.length === 0 ? responseOf(['half', 'hang']) : responseOf(['whole']);
        responses.push(response);
        return response;
    }, { stallMs: 50, delaysMs: [5], onRetry: info => retries.push(info) });

    assert.equal(text, 'whole');
    assert.equal(responses.length, 2);
    assert.equal(responses[0].state.cancelled, true);
    assert.deepEqual(retries, [{ attempt: 2, reason: 'network', waitMs: 5 }]);
});

test('a request that gets no answer is aborted and sent again', async () => {
    const signals = [];
    const { data: text } = await fetchSteadily(signal => {
        signals.push(signal);
        return signals.length === 1 ? new Promise(() => { }) : Promise.resolve(responseOf(['late']));
    }, { answerMs: 40, delaysMs: [1] });

    assert.equal(text, 'late');
    assert.equal(signals[0].aborted, true);
    assert.equal(signals[1].aborted, false);
});

test('a failed request is sent again for as long as it takes, the pause growing to its last value', async () => {
    let sent = 0;
    const waits = [];
    const { data: text } = await fetchSteadily(async () => {
        sent++;
        if (sent <= 6) {
            throw new TypeError('Load failed');
        }
        return responseOf(['finally']);
    }, { delaysMs: [1, 2, 3], onRetry: info => waits.push([info.attempt, info.reason, info.waitMs]) });

    assert.equal(text, 'finally');
    assert.deepEqual(waits, [[2, 'network', 1], [3, 'network', 2], [4, 'network', 3], [5, 'network', 3], [6, 'network', 3], [7, 'network', 3]]);
});

test('an error status is handed back as it is by default', async () => {
    let sent = 0;
    const { response, data: text } = await fetchSteadily(async () => { sent++; return responseOf(['{"overflow":true}'], { status: 500 }); });

    assert.equal(text, null);
    assert.equal(response.status, 500);
    assert.deepEqual(await response.json(), { overflow: true });
    assert.equal(sent, 1);
});

test('with retryStatus an error status is retried a limited number of times, then thrown', async () => {
    let sent = 0;
    const retries = [];
    await assert.rejects(fetchSteadily(async () => { sent++; return responseOf(['no'], { status: 503 }); }, {
        retryStatus: true, statusAttempts: 3, delaysMs: [1], onRetry: info => retries.push([info.attempt, info.reason, info.status]),
    }), /HTTP 503/);

    assert.equal(sent, 3);
    assert.deepEqual(retries, [[2, 'status', 503], [3, 'status', 503]]);
});

test('with retryStatus a later good answer is returned', async () => {
    let sent = 0;
    const { data: text } = await fetchSteadily(async () => (++sent < 3 ? responseOf(['no'], { status: 502 }) : responseOf(['yes'])), { retryStatus: true, delaysMs: [1] });

    assert.equal(text, 'yes');
    assert.equal(sent, 3);
});

test('progress is reported with the response it belongs to', async () => {
    const seen = [];
    await fetchSteadily(async () => responseOf(['abc', 5, 'de'], { headers: { 'X-Uncompressed-Length': '5' } }), {
        onProgress: (received, response) => seen.push([received, response.headers.get('X-Uncompressed-Length')]),
    });

    assert.deepEqual(seen, [[3, '5'], [5, '5']]);
});

test('the caller can end it: no further attempts are made', async () => {
    const controller = new AbortController();
    let sent = 0;
    const pending = fetchSteadily(async () => { sent++; throw new TypeError('Load failed'); }, { delaysMs: [20], signal: controller.signal });
    await sleep(30);
    controller.abort(new Error('leaving'));

    await assert.rejects(pending, /leaving|Load failed/);
    const sentThen = sent;
    await sleep(60);
    assert.equal(sent, sentThen);
});

test('a guarded response is read by the usual methods, with its status and headers', async () => {
    const seen = [];
    const guarded = steadyResponse(responseOf(['{"list":[1,', 10, '2,3]}'], { status: 200, headers: { 'Content-Type': 'application/json', 'X-Uncompressed-Length': '16' } }), { stallMs: 200, onProgress: bytes => seen.push(bytes) });

    assert.equal(guarded.status, 200);
    assert.equal(guarded.headers.get('X-Uncompressed-Length'), '16');
    assert.deepEqual(await guarded.json(), { list: [1, 2, 3] });
    assert.deepEqual(seen, [11, 16]);
});

test('reading a guarded response whose body stops arriving fails instead of waiting', async () => {
    const original = responseOf(['{"list":[1,', 'hang']);
    const started = Date.now();

    await assert.rejects(steadyResponse(original, { stallMs: 60 }).json());
    assert.ok(Date.now() - started < 400);
    await sleep(5);
    assert.equal(original.state.cancelled, true);
});

test('the answer can be read as JSON; one that stalls half-way is requested again', async () => {
    let sent = 0;
    const { data } = await fetchSteadily(async () => (++sent === 1 ? responseOf(['{"a":', 'hang']) : responseOf(['{"a":', 5, '1}'])), {
        read: response => response.json(), stallMs: 50, delaysMs: [1],
    });

    assert.deepEqual(data, { a: 1 });
    assert.equal(sent, 2);
});

test('an answer that arrived whole but is not valid JSON is an error, not a reason to ask again', async () => {
    let sent = 0;
    await assert.rejects(fetchSteadily(async () => { sent++; return responseOf(['<html>oops</html>']); }, { read: response => response.json(), delaysMs: [1] }), SyntaxError);

    assert.equal(sent, 1);
});
