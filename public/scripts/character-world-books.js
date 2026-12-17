/**
 * Which World Info books a set of character cards link to, and whether anything that stays behind
 * still uses them. Used when cards are deleted and their books may go with them.
 *
 * No imports and no DOM: the callers pass in the data, so this can be tested on its own.
 */

/**
 * @typedef {object} LinkedWorldBook
 * @property {string} name Name of the book
 * @property {boolean} main It is the main book of at least one of the cards (otherwise an additional book)
 * @property {number} otherCards How many cards outside the set link to it as well
 * @property {boolean} persona It is bound to a persona
 * @property {boolean} global It is active for all chats
 * @property {boolean} locked Something that stays behind still uses it, so it must not be deleted with the cards
 */

/**
 * The name a card goes by in the list of additional books: its file name without the extension.
 * @param {string} avatar File name of the card
 * @returns {string}
 */
export function getCardKey(avatar) {
    return String(avatar ?? '').replace(/\.[^/.]+$/, '');
}

/**
 * Books one card links to.
 * @param {object} character Entry of the character list
 * @param {{name: string, extraBooks: string[]}[]} charLore Additional books by card
 * @returns {{main: string, all: Set<string>}}
 */
function getCardBooks(character, charLore) {
    const main = typeof character?.data?.extensions?.world === 'string' ? character.data.extensions.world : '';
    const key = getCardKey(character?.avatar);
    const entry = Array.isArray(charLore) ? charLore.find(item => item?.name === key) : null;
    const extra = Array.isArray(entry?.extraBooks) ? entry.extraBooks : [];
    const all = new Set([main, ...extra].filter(name => typeof name === 'string' && name));
    return { main, all };
}

/**
 * Counts the cards that link to a book, as main or additional book.
 * @param {string} name Name of the book
 * @param {object[]} characters The character list
 * @param {{name: string, extraBooks: string[]}[]} charLore Additional books by card
 * @param {Iterable<string>} [except] Cards (file names) that do not count
 * @returns {number}
 */
export function countCardsUsingWorldBook(name, characters, charLore, except = []) {
    const skipped = new Set(except);
    let count = 0;
    for (const character of characters ?? []) {
        if (!character?.avatar || skipped.has(character.avatar)) {
            continue;
        }
        if (getCardBooks(character, charLore).all.has(name)) {
            count++;
        }
    }
    return count;
}

/**
 * Lists the existing books the given cards link to: those that can be deleted first (main books ahead), kept ones last.
 * @param {object} params
 * @param {string[]} params.avatars Cards (file names) that are about to be deleted
 * @param {object[]} params.characters The character list
 * @param {string[]} params.worldNames Names of the books that exist
 * @param {{name: string, extraBooks: string[]}[]} [params.charLore] Additional books by card
 * @param {string[]} [params.globalBooks] Books active for all chats
 * @param {string[]} [params.personaBooks] Books bound to personas
 * @returns {LinkedWorldBook[]}
 */
export function findLinkedWorldBooks({ avatars, characters, worldNames, charLore = [], globalBooks = [], personaBooks = [] }) {
    const targets = new Set(avatars ?? []);
    const existing = new Set(worldNames ?? []);
    /** @type {Map<string, LinkedWorldBook>} */
    const books = new Map();

    for (const character of characters ?? []) {
        if (!character?.avatar || !targets.has(character.avatar)) {
            continue;
        }
        const { main, all } = getCardBooks(character, charLore);
        for (const name of all) {
            if (!existing.has(name)) {
                continue;
            }
            const book = books.get(name) ?? { name, main: false, otherCards: 0, persona: false, global: false, locked: false };
            book.main ||= name === main;
            books.set(name, book);
        }
    }

    for (const book of books.values()) {
        book.otherCards = countCardsUsingWorldBook(book.name, characters, charLore, targets);
        book.persona = (personaBooks ?? []).includes(book.name);
        book.global = (globalBooks ?? []).includes(book.name);
        book.locked = book.otherCards > 0 || book.persona;
    }

    return [...books.values()].sort((a, b) => Number(a.locked) - Number(b.locked) || Number(b.main) - Number(a.main) || a.name.localeCompare(b.name));
}
