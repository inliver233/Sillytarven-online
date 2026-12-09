/**
 * How much complete card data the character list may carry.
 *
 * A list entry holds the whole card twice (parsed, and as its raw text in `json_data`). Cards
 * with embedded script bundles, regex scripts and lorebooks run to several megabytes each, so a
 * large library made a list of 100-300 MB. Phones cannot hold that: the page was killed the
 * moment the list arrived and the next try downloaded it all again.
 *
 * Complete cards are therefore sent only up to a budget. In a library that is over it, the
 * largest cards are listed as summaries (the same "shallow" entries as
 * performance.lazyLoadCharacters) and the page fetches the complete card when it is opened
 * (unshallowCharacter). A library within the budget is sent exactly as before.
 */

/** Size of an entry in the list (set on complete entries; symbol keys are not serialized). */
export const CHARACTER_COST = Symbol('characterCost');

/**
 * Approximate size of a complete list entry: the parsed card plus its raw text.
 * @param {string} cardJson Raw card JSON
 * @returns {number} Characters of JSON, roughly
 */
export function estimateCharacterCost(cardJson) {
    return typeof cardJson === 'string' ? cardJson.length * 2 : 0;
}

/**
 * @param {any} value Configured size
 * @returns {number} A whole number of bytes, 0 when unset or invalid (no limit)
 */
function toLimit(value) {
    const number = Math.floor(Number(value));
    return Number.isFinite(number) && number > 0 ? number : 0;
}

/**
 * @param {object} [options] Budget
 * @param {number} [options.totalBytes] Complete cards in one list, in total; 0 for no limit
 * @param {number} [options.cardBytes] A card above this is always a summary; 0 for no limit
 * @returns {{totalBytes: number, cardBytes: number}} Normalized budget
 */
export function createCharacterListBudget({ totalBytes = 0, cardBytes = 0 } = {}) {
    return Object.freeze({ totalBytes: toLimit(totalBytes), cardBytes: toLimit(cardBytes) });
}

/**
 * Keeps the complete entries of a list within the budget: while they are over it, the largest
 * one becomes a summary. Order is kept, and so is every entry that is already a summary.
 * @template {object} T
 * @param {T[]} characters List entries
 * @param {{totalBytes: number, cardBytes: number}} budget Budget
 * @param {(character: T) => T} summarize Makes the summary entry of a complete one
 * @returns {{characters: T[], summarized: number, completeBytes: number}} The list to send, how
 *   many entries are summaries, and the size of the complete ones
 */
export function applyCharacterListBudget(characters, budget, summarize) {
    const costOf = character => Number(character?.[CHARACTER_COST]) || 0;
    const isComplete = character => Boolean(character) && character.shallow !== true;
    const result = characters.slice();
    let completeBytes = 0;
    const complete = [];
    for (let index = 0; index < result.length; index++) {
        if (!isComplete(result[index])) {
            continue;
        }
        const cost = costOf(result[index]);
        if (budget.cardBytes > 0 && cost > budget.cardBytes) {
            result[index] = summarize(result[index]);
            continue;
        }
        completeBytes += cost;
        complete.push({ index, cost });
    }

    if (budget.totalBytes > 0 && completeBytes > budget.totalBytes) {
        // Largest first: the fewest cards change, and the ones that do are the costly ones.
        complete.sort((left, right) => right.cost - left.cost || left.index - right.index);
        for (const { index, cost } of complete) {
            if (completeBytes <= budget.totalBytes) {
                break;
            }
            result[index] = summarize(result[index]);
            completeBytes -= cost;
        }
    }

    return {
        characters: result,
        summarized: result.reduce((count, character) => count + (isComplete(character) ? 0 : 1), 0),
        completeBytes,
    };
}
