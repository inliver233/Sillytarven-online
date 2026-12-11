/**
 * Runs chat saves one at a time.
 *
 * A save asked for while another one was running used to wait one second and then give up
 * silently: on a slow or unstable connection (a save retries for several seconds) the change
 * stayed unsaved until some later save happened to cover it. Now one more save follows the
 * running one and saves the chat as it is then, however many asked for it meanwhile.
 *
 * Each caller waits for the one save that covers its request, not for the saving to stop:
 * extensions can ask for saves for minutes on end, and sending or generating must not wait
 * that long.
 */
export class ChatSaveRunner {
    /** @type {Promise<void>|null} */
    #run = null;
    /** @type {SaveTurn|null} The save that is about to start or is running */
    #current = null;
    /** @type {SaveTurn|null} The save that follows it, once somebody asked during the running one */
    #next = null;
    /** Whether the first save of the run has started (before that, requests are part of it) */
    #started = false;
    #save;
    #onSavingChange;
    #onSlowChange;
    #startDelayMs;
    #waitMs;
    #slowAfterMs;
    #delay;

    /**
     * @param {object} options
     * @param {() => Promise<boolean>} options.save Saves the chat as it is now; resolves whether it was saved
     * @param {(saving: boolean) => void} [options.onSavingChange] Told when saving starts and when everything asked for is saved
     * @param {number} [options.startDelayMs] Pause before the first save of a run (saves asked for meanwhile are part of it)
     * @param {number} [options.waitMs] How long a caller waits for a run that is already going on
     * @param {(slow: boolean) => void} [options.onSlowChange] Told when one save has taken slowAfterMs, and when saving is over
     * @param {number} [options.slowAfterMs] One save taking this long counts as slow (the connection is bad)
     * @param {(ms: number) => Promise<void>} [options.delay] Timer (tests)
     */
    constructor({ save, onSavingChange = () => undefined, onSlowChange = () => undefined, startDelayMs = 100, waitMs = 60_000, slowAfterMs = 12_000, delay = ms => new Promise(resolve => setTimeout(resolve, ms)) }) {
        this.#save = save;
        this.#onSavingChange = onSavingChange;
        this.#onSlowChange = onSlowChange;
        this.#startDelayMs = startDelayMs;
        this.#waitMs = waitMs;
        this.#slowAfterMs = slowAfterMs;
        this.#delay = delay;
    }

    /** Whether a save is waiting to start or running */
    get pending() {
        return this.#run !== null;
    }

    /**
     * Asks for the chat to be saved.
     * @returns {Promise<boolean>} Whether a save that includes the chat as it was at this call went through
     */
    async request() {
        if (!this.#run) {
            const first = this.#current = createTurn();
            this.#started = false;
            this.#run = this.#runSaves();
            return await first.promise;
        }
        if (!this.#started) {
            // Still in the pause before the first save: that save covers this request too
            return await this.#current.promise;
        }
        // One is on its way: it is followed by another save, which this caller waits for
        const next = this.#next ??= createTurn();
        let timer;
        const timedOut = Symbol('timedOut');
        const result = await Promise.race([
            next.promise,
            new Promise(resolve => { timer = setTimeout(() => resolve(timedOut), this.#waitMs); }),
        ]);
        clearTimeout(timer);
        if (result === timedOut) {
            console.warn('Timeout waiting for chat to save');
            return false;
        }
        return result;
    }

    async #runSaves() {
        let saving = false;
        let slow = false;
        let slowTimer = null;
        try {
            await this.#delay(this.#startDelayMs);
            saving = true;
            this.#onSavingChange(true);
            while (this.#current) {
                const turn = this.#current;
                // Whatever was asked for up to here is in the save that starts now
                this.#started = true;
                // Slow means one save that takes long. Several ordinary saves in a row (extensions ask for
                // more while one runs) on a phone connection added up to it after nearly every reply.
                clearTimeout(slowTimer);
                if (!slow) {
                    slowTimer = setTimeout(() => { slow = true; this.#onSlowChange(true); }, this.#slowAfterMs);
                }
                let saved = false;
                try {
                    saved = Boolean(await this.#save());
                } catch (error) {
                    console.error('Error saving chat', error);
                }
                this.#current = this.#next;
                this.#next = null;
                turn.resolve(saved);
            }
        } finally {
            clearTimeout(slowTimer);
            // Nobody is left waiting if the loop ended in an unexpected way
            this.#current?.resolve(false);
            this.#next?.resolve(false);
            this.#current = null;
            this.#next = null;
            this.#started = false;
            this.#run = null;
            if (saving) {
                this.#onSavingChange(false);
            }
            if (slow) {
                this.#onSlowChange(false);
            }
        }
    }
}

/**
 * @typedef {{promise: Promise<boolean>, resolve: (saved: boolean) => void}} SaveTurn One save and those waiting for it
 */

/** @returns {SaveTurn} */
function createTurn() {
    let resolve;
    const promise = new Promise(done => { resolve = done; });
    return { promise, resolve };
}
