/**
 * Deleting a character card can take the World Info books linked to it along.
 * This is the part of the delete confirmation that offers them, and the deletion itself.
 */

import { characters, saveSettingsDebounced } from '../script.js';
import { countCardsUsingWorldBook, findLinkedWorldBooks } from './character-world-books.js';
import { t } from './i18n.js';
import { power_user } from './power-user.js';
import { deleteWorldInfo, selected_world_info, world_info, world_names } from './world-info.js';

const BOOK_CHECKBOX = 'delete_world_book_checkbox';

/**
 * Books bound to personas: the current one and every saved one.
 * @returns {string[]}
 */
function getPersonaBooks() {
    const saved = Object.values(power_user.persona_descriptions ?? {}).map(descriptor => descriptor?.lorebook);
    return [power_user.persona_description_lorebook, ...saved].filter(name => typeof name === 'string' && name);
}

/**
 * The existing books the given cards link to.
 * @param {string[]} avatars Cards (file names)
 * @returns {import('./character-world-books.js').LinkedWorldBook[]}
 */
export function getLinkedWorldBooks(avatars) {
    return findLinkedWorldBooks({
        avatars,
        characters,
        worldNames: world_names ?? [],
        charLore: world_info.charLore ?? [],
        globalBooks: selected_world_info ?? [],
        personaBooks: getPersonaBooks(),
    });
}

/**
 * What to say next to a book: what it is to the card, and why it is kept if it is.
 * @param {import('./character-world-books.js').LinkedWorldBook} book
 * @returns {string}
 */
function describeBook(book) {
    if (book.otherCards > 0) {
        return t`still used by ${book.otherCards} other character(s), will be kept`;
    }
    if (book.persona) {
        return t`bound to a persona, will be kept`;
    }
    const kind = book.main ? t`Primary Lorebook` : t`Additional Lorebook`;
    return book.global ? `${kind} · ${t`active for all chats`}` : kind;
}

/**
 * Builds the part of a delete confirmation that offers to delete the cards' books as well.
 * Nothing is ticked to begin with. Books that something else still uses are shown but cannot be ticked.
 * @param {string[]} avatars Cards (file names) that are about to be deleted
 * @returns {HTMLElement|null} null when the cards link to no existing book
 */
export function createWorldBookDeleteOptions(avatars) {
    const books = getLinkedWorldBooks(avatars);
    if (!books.length) {
        return null;
    }

    const root = document.createElement('div');
    root.className = 'delete_world_books';

    const title = document.createElement('div');
    title.className = 'delete_world_books_title';
    title.textContent = t`Also delete linked World Info books:`;
    root.append(title);

    const list = document.createElement('div');
    list.className = 'delete_world_books_list';

    /** @type {HTMLInputElement[]} */
    const boxes = [];
    for (const book of books) {
        const row = document.createElement('label');
        row.className = 'checkbox_label delete_world_books_item';

        const box = document.createElement('input');
        box.type = 'checkbox';
        box.value = book.name;
        if (book.locked) {
            box.disabled = true;
            row.classList.add('delete_world_books_locked');
        } else {
            box.className = BOOK_CHECKBOX;
            boxes.push(box);
        }

        const name = document.createElement('span');
        name.className = 'delete_world_books_name';
        name.textContent = book.name;

        const note = document.createElement('small');
        note.className = 'delete_world_books_note';
        note.textContent = describeBook(book);

        row.append(box, name, note);
        list.append(row);
    }

    if (boxes.length > 1) {
        const row = document.createElement('label');
        row.className = 'checkbox_label delete_world_books_item delete_world_books_all';

        const all = document.createElement('input');
        all.type = 'checkbox';

        const name = document.createElement('span');
        name.textContent = t`Select All`;

        const sync = () => {
            const ticked = boxes.filter(box => box.checked).length;
            all.checked = ticked === boxes.length;
            all.indeterminate = ticked > 0 && ticked < boxes.length;
        };
        all.addEventListener('change', () => {
            boxes.forEach(box => { box.checked = all.checked; });
            sync();
        });
        boxes.forEach(box => box.addEventListener('change', sync));

        row.append(all, name);
        list.prepend(row);
    }

    root.append(list);
    return root;
}

/**
 * The books ticked in a block made by createWorldBookDeleteOptions.
 * @param {ParentNode|null|undefined} root The block, or anything that contains it
 * @returns {string[]}
 */
export function getSelectedWorldBooks(root) {
    if (!root) {
        return [];
    }
    return Array.from(root.querySelectorAll(`input.${BOOK_CHECKBOX}:checked`), box => /** @type {HTMLInputElement} */ (box).value);
}

/**
 * Takes a book out of every card's list of additional books.
 * @param {string} name Name of the book
 */
function unlinkAdditionalBook(name) {
    if (!Array.isArray(world_info.charLore)) {
        return;
    }

    let changed = false;
    const kept = [];
    for (const entry of world_info.charLore) {
        if (Array.isArray(entry?.extraBooks) && entry.extraBooks.includes(name)) {
            changed = true;
            const rest = entry.extraBooks.filter(book => book !== name);
            if (!rest.length) {
                continue;
            }
            entry.extraBooks = rest;
        }
        kept.push(entry);
    }

    if (changed) {
        world_info.charLore = kept;
        saveSettingsDebounced();
    }
}

/**
 * Deletes the books chosen in the delete confirmation, once the cards are gone.
 * A book that a remaining card links to is kept: the list of cards is looked at again here,
 * so a card that could not be deleted keeps its books.
 * @param {string[]} names Names of the books
 * @returns {Promise<{deleted: string[], kept: string[], failed: string[]}>}
 */
export async function deleteWorldBooksOfDeletedCards(names) {
    const result = { deleted: [], kept: [], failed: [] };

    for (const name of new Set(names)) {
        if (!world_names?.includes(name)) {
            continue;
        }
        if (countCardsUsingWorldBook(name, characters, world_info.charLore ?? []) > 0) {
            result.kept.push(name);
            continue;
        }

        // The card editor may still hold the deleted card's book. Clear it, or deleting the book
        // would try to save a card that is no longer there.
        const field = /** @type {HTMLInputElement|null} */ (document.getElementById('character_world'));
        if (field && field.value === name) {
            field.value = '';
        }

        let deleted = false;
        try {
            deleted = await deleteWorldInfo(name);
        } catch (error) {
            console.error('Could not delete World Info book', name, error);
        }

        if (deleted) {
            unlinkAdditionalBook(name);
            result.deleted.push(name);
        } else {
            result.failed.push(name);
        }
    }

    if (result.deleted.length) {
        toastr.success(t`Deleted ${result.deleted.length} linked World Info book(s)`);
    }
    if (result.kept.length) {
        toastr.info(result.kept.join(', '), t`Kept: other characters still use it`);
    }
    if (result.failed.length) {
        toastr.error(result.failed.join(', '), t`Could not delete World Info book`);
    }

    return result;
}
