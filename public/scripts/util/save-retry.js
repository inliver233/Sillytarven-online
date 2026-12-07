/**
 * 保存遇到连接断开、服务器一时不可用时自动重试（等 1 秒、再等 3 秒），仍不行才交给调用方报错，
 * 免得网络抖一下就弹「无法保存」。只重试换个时候再来就可能成的：请求没发出去或半路断了、
 * 502/503/504、Cloudflare 的 52x/530、总控正在做快照（423 user_quiescing）。其余回应原样返回。
 *
 * 聊天保存每次带上自己定的新版本号（nextRevision）：第一次其实存上了、只是回应丢了时，重试会被
 * 当成版本冲突（409），而服务器上的当前版本正是这次带去的——调用方据此认出是自己存的。
 *
 * 每次尝试有时限（timeoutMs）：手机切换网络时，请求可能一直挂着既不成功也不报错，后面所有保存
 * 都排在它后面，聊了一个小时一条也没存上（2026-12-07 实际出现过）。到时限就放弃这次、换条连接重试。
 */
export const SAVE_RETRY_DELAYS_MS = Object.freeze([1000, 3000]);
/** 一次保存请求的基本时限；请求体大的再按很慢的上传速度（20 KB/s）加时间 */
export const SAVE_ATTEMPT_BASE_TIMEOUT_MS = 45_000;
const SAVE_ATTEMPT_MAX_TIMEOUT_MS = 10 * 60_000;
const SLOW_UPLOAD_BYTES_PER_MS = 20;

/**
 * How long one attempt to send a save request may take.
 * @param {unknown} body Request body (a string, or bytes when compressed)
 * @returns {number} Milliseconds
 */
export function saveAttemptTimeoutMs(body) {
    // A string is at most 3 bytes per UTF-16 unit once encoded
    const bytes = typeof body === 'string' ? body.length * 3 : Number(/** @type {any} */ (body)?.byteLength) || 0;
    return Math.min(SAVE_ATTEMPT_MAX_TIMEOUT_MS, SAVE_ATTEMPT_BASE_TIMEOUT_MS + Math.ceil(bytes / SLOW_UPLOAD_BYTES_PER_MS));
}
const TRANSIENT_STATUSES = new Set([502, 503, 504, 520, 521, 522, 523, 524, 525, 526, 527, 530]);

/**
 * @param {Response} response
 * @returns {Promise<boolean>}
 */
async function isTransient(response) {
    if (TRANSIENT_STATUSES.has(response.status)) {
        return true;
    }
    if (response.status === 423) {
        const data = await response.clone().json().catch(() => null);
        return data?.code === 'user_quiescing';
    }
    return false;
}

/**
 * @param {(signal?: AbortSignal) => Promise<Response>} send Sends the request once (called again for each retry);
 *   with timeoutMs it gets a signal to pass to fetch, aborted when the attempt takes too long
 * @param {{ delays?: readonly number[], wait?: (ms: number) => Promise<void>, timeoutMs?: number }} [options]
 * @returns {Promise<Response>} The last answer; throws the last error when it never got through
 */
export async function sendWithRetry(send, { delays = SAVE_RETRY_DELAYS_MS, wait = ms => new Promise(resolve => setTimeout(resolve, ms)), timeoutMs = 0 } = {}) {
    for (let attempt = 0; ; attempt++) {
        let response;
        const controller = timeoutMs > 0 && typeof AbortController === 'function' ? new AbortController() : null;
        let timedOut = false;
        const timer = controller ? setTimeout(() => { timedOut = true; controller.abort(); }, timeoutMs) : null;
        try {
            response = await send(controller?.signal);
        } catch (error) {
            // An attempt cut off by the time limit is tried again like a dropped connection
            const failure = timedOut ? Object.assign(new Error(`The request got no answer within ${Math.round(timeoutMs / 1000)} s`), { name: 'TimeoutError' }) : error;
            if (attempt >= delays.length || (error?.name === 'AbortError' && !timedOut)) {
                throw failure;
            }
            await wait(delays[attempt]);
            continue;
        } finally {
            if (timer) clearTimeout(timer);
        }
        if (attempt >= delays.length || !await isTransient(response)) {
            return response;
        }
        await wait(delays[attempt]);
    }
}

/**
 * A refused save whose stored revision is the one this save proposed: it went through (on an earlier try).
 * @param {Response} response
 * @param {any} errorData Parsed body of the refusal
 * @param {string} nextRevision Revision this save proposed
 */
export function isOwnRevisionConflict(response, errorData, nextRevision) {
    return response.status === 409 && errorData?.error === 'revision_conflict' && typeof nextRevision === 'string' && errorData.currentRevision === nextRevision;
}
