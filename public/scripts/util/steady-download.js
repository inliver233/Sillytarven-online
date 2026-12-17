/**
 * Downloads that cannot hang. A request whose answer does not begin, or whose body stops
 * arriving, is given up and sent again, so that a read at start-up never waits forever on a
 * connection that went quiet without an error.
 *
 * No imports: usable from any module and testable on its own.
 */

/** The answer to a request did not begin in time, or its body stopped arriving. */
export class DownloadStalledError extends Error {
    /** @param {string} message */
    constructor(message) {
        super(message);
        this.name = 'DownloadStalledError';
    }
}

/**
 * Waits for a promise, but no longer than allowed.
 * @template T
 * @param {Promise<T>} promise What is waited for
 * @param {number} ms Allowance; zero or less waits without a limit
 * @param {string} message Message of the error when the time runs out
 * @returns {Promise<T>}
 */
function within(promise, ms, message) {
    if (!(ms > 0) || !Number.isFinite(ms)) {
        return promise;
    }
    let timer;
    const timeout = new Promise((_, reject) => {
        timer = setTimeout(() => reject(new DownloadStalledError(message)), ms);
    });
    return Promise.race([promise, timeout]).finally(() => clearTimeout(timer));
}

/**
 * Reads the body of a response to its end, giving up when nothing arrives for a while.
 * A body given up on is cancelled, which also ends its request.
 * @param {Response} response Response whose body was not read yet
 * @param {object} [options]
 * @param {number} [options.stallMs=20000] How long the body may stand still
 * @param {(received: number) => void} [options.onProgress] Called with the bytes received so far
 * @returns {Promise<Uint8Array>} The body
 * @throws {DownloadStalledError} When the body stood still for too long
 */
export async function readBytesSteadily(response, { stallMs = 20_000, onProgress } = {}) {
    const reader = response.body?.getReader?.();
    if (!reader) {
        // No streams here: the body as a whole gets a longer allowance.
        const buffer = await within(response.arrayBuffer(), stallMs * 6, 'The download did not finish in time');
        onProgress?.(buffer.byteLength);
        return new Uint8Array(buffer);
    }

    const chunks = [];
    let received = 0;
    try {
        for (;;) {
            const { done, value } = await within(reader.read(), stallMs, 'The download stopped arriving');
            if (done) {
                break;
            }
            chunks.push(value);
            received += value.byteLength;
            onProgress?.(received);
        }
    } catch (error) {
        Promise.resolve(reader.cancel()).catch(() => { });
        throw error;
    }

    if (chunks.length === 1) {
        return chunks[0];
    }
    const body = new Uint8Array(received);
    let offset = 0;
    for (const chunk of chunks) {
        body.set(chunk, offset);
        offset += chunk.byteLength;
    }
    return body;
}

/**
 * The same response with a body that cannot hang: reading it (json(), text(), ...) fails with a
 * DownloadStalledError when nothing arrives for a while, instead of waiting forever. The body
 * is passed on as it comes, so the browser reads and parses it the way it would the original.
 * @param {Response} response Response whose body was not read yet
 * @param {object} [options]
 * @param {number} [options.stallMs=20000] How long the body may stand still
 * @param {(received: number) => void} [options.onProgress] Called with the bytes received so far
 * @returns {Response}
 */
export function steadyResponse(response, { stallMs = 20_000, onProgress } = {}) {
    const reader = response.body?.getReader?.();
    if (!reader) {
        return response;
    }
    let received = 0;
    const body = new ReadableStream({
        async pull(controller) {
            try {
                const { done, value } = await within(reader.read(), stallMs, 'The download stopped arriving');
                if (done) {
                    controller.close();
                    return;
                }
                received += value.byteLength;
                onProgress?.(received);
                controller.enqueue(value);
            } catch (error) {
                Promise.resolve(reader.cancel()).catch(() => { });
                controller.error(error);
            }
        },
        cancel(reason) {
            return reader.cancel(reason);
        },
    });
    return new Response(body, { status: response.status, statusText: response.statusText, headers: response.headers });
}

/**
 * @typedef {object} RetryInfo
 * @property {number} attempt Number of the attempt that follows (2 for the first new attempt)
 * @property {'network'|'status'} reason `network`: no answer, a failed request or a body that stopped; `status`: an error status
 * @property {number} [status] The error status
 * @property {number} waitMs Pause before the attempt
 */

/**
 * Sends a request and reads its answer, starting over when the request fails, when its answer
 * does not begin in time, or when its body stops arriving. Network trouble is retried for as
 * long as it takes: giving up would leave the caller with nothing to show. An answer with an
 * error status is returned as it is, unless `retryStatus` is set: then it is retried a limited
 * number of times, and after that the error is thrown.
 * @template [T=string]
 * @param {(signal: AbortSignal) => Promise<Response>} send Sends the request; called for every attempt
 * @param {object} [options]
 * @param {(response: Response) => Promise<T>} [options.read] Reads the body of a good answer; text by default
 * @param {number} [options.answerMs=30000] How long the answer may take to begin; zero waits without a limit
 * @param {number} [options.stallMs=20000] How long the body may stand still
 * @param {number[]} [options.delaysMs] Pause before each new attempt; the last one repeats
 * @param {boolean} [options.retryStatus=false] Retry an answer with an error status
 * @param {number} [options.statusAttempts=5] With retryStatus: how many answers with an error status before giving up
 * @param {(response: Response) => void} [options.onAnswer] Called when a good answer begins (headers received)
 * @param {(received: number, response: Response) => void} [options.onProgress] Called while a body arrives
 * @param {(info: RetryInfo) => void} [options.onRetry] Called before the pause that precedes a new attempt
 * @param {AbortSignal} [options.signal] Ends the whole thing
 * @returns {Promise<{response: Response, data: T|null}>} data is null for an answer with an error status (its body is left unread)
 */
export async function fetchSteadily(send, {
    read = response => /** @type {Promise<any>} */ (response.text()),
    answerMs = 30_000,
    stallMs = 20_000,
    delaysMs = [1000, 2000, 4000, 8000],
    retryStatus = false,
    statusAttempts = 5,
    onAnswer,
    onProgress,
    onRetry,
    signal,
} = {}) {
    let failedStatuses = 0;

    for (let attempt = 1; ; attempt++) {
        /** @type {RetryInfo} */
        let retry;
        const controller = new AbortController();
        const stop = () => controller.abort(signal?.reason);
        signal?.addEventListener('abort', stop, { once: true });
        try {
            if (signal?.aborted) {
                throw signal.reason ?? new DOMException('The operation was aborted.', 'AbortError');
            }
            const response = await within(send(controller.signal), answerMs, 'No answer to the request');
            if (!response.ok) {
                if (!retryStatus) {
                    return { response, data: null };
                }
                failedStatuses++;
                if (failedStatuses >= statusAttempts) {
                    throw new Error(`HTTP ${response.status}`);
                }
                Promise.resolve(response.body?.cancel()).catch(() => { });
                retry = { attempt: attempt + 1, reason: 'status', status: response.status, waitMs: 0 };
            } else {
                onAnswer?.(response);
                const data = await read(steadyResponse(response, { stallMs, onProgress: received => onProgress?.(received, response) }));
                return { response, data };
            }
        } catch (error) {
            // An answer that arrived whole but cannot be parsed is not network trouble: asking again would not help.
            if (signal?.aborted || error instanceof SyntaxError || (retryStatus && failedStatuses >= statusAttempts)) {
                throw error;
            }
            // The request may still be waiting for its answer: end it before sending another.
            controller.abort();
            console.warn('A download failed or stopped arriving; starting over.', error);
            retry = { attempt: attempt + 1, reason: 'network', waitMs: 0 };
        } finally {
            signal?.removeEventListener('abort', stop);
        }

        retry.waitMs = delaysMs[Math.min(attempt - 1, delaysMs.length - 1)] ?? 0;
        onRetry?.(retry);
        if (retry.waitMs > 0) {
            await new Promise(resolve => setTimeout(resolve, retry.waitMs));
        }
    }
}
