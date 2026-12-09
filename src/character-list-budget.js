/**
 * How much complete card data the character list may carry.
 *
 * A list entry holds the whole card twice (parsed, and as its raw text in `json_data`). Cards
 * with embedded script bundles, regex scripts and lorebooks run to several megabytes each, so a
 * large library made a list of 100-300 MB. Phones cannot hold that: the page was killed the
 * moment the list arrived and the next try downloaded it all again.
 *
 * Complete cards are therefore sent only up to a budget. In a library that is over it, the
 * largest cards are listed as summaries: "shallow" entries like those of
 * performance.lazyLoadCharacters, which the page completes when the character is opened
 * (unshallowCharacter). A summary keeps everything light about the card (its texts, greetings,
 * small extension data) and lacks only what is heavy, so search and extensions that look at
 * other characters keep working. Only if the summaries themselves do not fit are the largest
 * reduced to the minimal shallow entry. A library within the budget is sent exactly as before.
 */

/**
 * Size of an entry in the list, on complete entries and on summaries that carry light fields
 * (symbol keys are not serialized). A minimal summary has none.
 */
export const CHARACTER_COST = Symbol('characterCost');

/**
 * Which form a list entry has. The browser keeps entries by card version, and the form is part
 * of the version: it must not keep one form when the server lists the card in another.
 * @param {object} character List entry
 * @returns {'complete'|'summary'|'minimal'} Form
 */
export function getCharacterForm(character) {
    if (character?.shallow !== true) {
        return 'complete';
    }
    return character[CHARACTER_COST] ? 'summary' : 'minimal';
}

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
 * Keeps a list within the budget. Cards above the per-card limit become summaries. Then, while
 * the list is over the total, the largest complete card becomes a summary; if summaries alone
 * are still over it, the largest are reduced to minimal ones. Order is kept.
 * @template {object} T
 * @param {T[]} characters List entries
 * @param {{totalBytes: number, cardBytes: number}} budget Budget
 * @param {object} forms How to make the other forms of an entry
 * @param {(character: T) => T} forms.summarize Summary of a complete entry (sets CHARACTER_COST to its size)
 * @param {(character: T) => T} forms.minimize Minimal entry of a complete entry or a summary
 * @returns {{characters: T[], summarized: number, minimal: number, totalBytes: number}} The list
 *   to send, how many entries are not complete (and how many of those are minimal), and its size
 */
export function applyCharacterListBudget(characters, budget, { summarize, minimize }) {
    const costOf = character => Number(character?.[CHARACTER_COST]) || 0;
    const result = characters.slice();
    let totalBytes = 0;
    for (let index = 0; index < result.length; index++) {
        if (getCharacterForm(result[index]) === 'complete' && budget.cardBytes > 0 && costOf(result[index]) > budget.cardBytes) {
            result[index] = summarize(result[index]);
        }
        totalBytes += costOf(result[index]);
    }

    if (budget.totalBytes > 0 && totalBytes > budget.totalBytes) {
        // Largest first: the fewest cards change, and the ones that do are the costly ones.
        const largestFirst = form => result
            .map((character, index) => ({ index, cost: costOf(character), form: getCharacterForm(character) }))
            .filter(entry => entry.form === form)
            .sort((left, right) => right.cost - left.cost || left.index - right.index);
        for (const { index, cost } of largestFirst('complete')) {
            if (totalBytes <= budget.totalBytes) {
                break;
            }
            result[index] = summarize(result[index]);
            totalBytes += costOf(result[index]) - cost;
        }
        for (const { index, cost } of largestFirst('summary')) {
            if (totalBytes <= budget.totalBytes) {
                break;
            }
            result[index] = minimize(result[index]);
            totalBytes -= cost;
        }
    }

    let summarized = 0;
    let minimal = 0;
    for (const character of result) {
        const form = getCharacterForm(character);
        summarized += form === 'complete' ? 0 : 1;
        minimal += form === 'minimal' ? 1 : 0;
    }
    return { characters: result, summarized, minimal, totalBytes };
}
