import assert from 'node:assert/strict';
import test from 'node:test';

import { countCardsUsingWorldBook, findLinkedWorldBooks, getCardKey } from '../public/scripts/character-world-books.js';

const card = (avatar, world) => ({ avatar, name: avatar, data: { extensions: world === undefined ? {} : { world } } });

test('a card key is the file name without its extension', () => {
    assert.equal(getCardKey('Alice.png'), 'Alice');
    assert.equal(getCardKey('a.b.png'), 'a.b');
    assert.equal(getCardKey(undefined), '');
});

test('lists the main book and the additional books of a card, main book first', () => {
    const books = findLinkedWorldBooks({
        avatars: ['Alice.png'],
        characters: [card('Alice.png', 'Zeta lore'), card('Bob.png', 'Bob lore')],
        worldNames: ['Zeta lore', 'Bob lore', 'Atlas', 'Unrelated'],
        charLore: [{ name: 'Alice', extraBooks: ['Atlas'] }],
    });

    assert.deepEqual(books.map(book => [book.name, book.main, book.locked]), [
        ['Zeta lore', true, false],
        ['Atlas', false, false],
    ]);
});

test('a link to a book that does not exist is left out', () => {
    const books = findLinkedWorldBooks({
        avatars: ['Alice.png'],
        characters: [card('Alice.png', 'Never imported')],
        worldNames: ['Something else'],
        charLore: [{ name: 'Alice', extraBooks: ['Gone', ''] }],
    });

    assert.deepEqual(books, []);
});

test('a book another card links to is locked, whether as its main or as an additional book', () => {
    const characters = [card('Alice.png', 'Shared'), card('Bob.png', 'Shared'), card('Carol.png'), card('Dave.png', 'Also shared')];
    const books = findLinkedWorldBooks({
        avatars: ['Alice.png', 'Dave.png'],
        characters,
        worldNames: ['Shared', 'Also shared'],
        charLore: [{ name: 'Carol', extraBooks: ['Also shared'] }],
    });

    const byName = Object.fromEntries(books.map(book => [book.name, book]));
    assert.equal(byName['Shared'].otherCards, 1);
    assert.equal(byName['Shared'].locked, true);
    assert.equal(byName['Also shared'].otherCards, 1);
    assert.equal(byName['Also shared'].locked, true);
});

test('books that are kept come after the ones that can be deleted', () => {
    const books = findLinkedWorldBooks({
        avatars: ['Alice.png'],
        characters: [card('Alice.png', 'A shared main'), card('Bob.png', 'A shared main')],
        worldNames: ['A shared main', 'Z own extra', 'B own extra'],
        charLore: [{ name: 'Alice', extraBooks: ['Z own extra', 'B own extra'] }],
    });

    assert.deepEqual(books.map(book => book.name), ['B own extra', 'Z own extra', 'A shared main']);
});

test('a book shared only by cards that are deleted together can go with them', () => {
    const books = findLinkedWorldBooks({
        avatars: ['Alice.png', 'Alice v2.png'],
        characters: [card('Alice.png', 'Shared'), card('Alice v2.png', 'Shared'), card('Bob.png', 'Bob lore')],
        worldNames: ['Shared', 'Bob lore'],
    });

    assert.deepEqual(books.map(book => [book.name, book.otherCards, book.locked]), [['Shared', 0, false]]);
});

test('a book bound to a persona is locked; one active for all chats is only marked', () => {
    const books = findLinkedWorldBooks({
        avatars: ['Alice.png'],
        characters: [card('Alice.png', 'Main')],
        worldNames: ['Main', 'Extra'],
        charLore: [{ name: 'Alice', extraBooks: ['Extra'] }],
        globalBooks: ['Main'],
        personaBooks: ['Extra'],
    });

    const byName = Object.fromEntries(books.map(book => [book.name, book]));
    assert.deepEqual([byName['Main'].global, byName['Main'].locked], [true, false]);
    assert.deepEqual([byName['Extra'].persona, byName['Extra'].locked], [true, true]);
});

test('additional books left behind by a card that no longer exists do not count as a use', () => {
    const characters = [card('Alice.png', 'Lore')];
    const charLore = [{ name: 'Deleted long ago', extraBooks: ['Lore'] }];

    assert.equal(countCardsUsingWorldBook('Lore', characters, charLore, ['Alice.png']), 0);
    assert.equal(countCardsUsingWorldBook('Lore', characters, charLore), 1);
});

test('short list entries (no card text, only the link) are counted like complete cards', () => {
    const shallow = { shallow: true, avatar: 'Big.png', data: { extensions: { fav: false, world: 'Lore' } } };
    const books = findLinkedWorldBooks({
        avatars: ['Alice.png'],
        characters: [card('Alice.png', 'Lore'), shallow],
        worldNames: ['Lore'],
    });

    assert.deepEqual(books.map(book => [book.otherCards, book.locked]), [[1, true]]);
});

test('malformed data does not throw', () => {
    const books = findLinkedWorldBooks({
        avatars: ['Alice.png'],
        characters: [null, {}, { avatar: 'Alice.png' }, { avatar: 'Bob.png', data: { extensions: { world: 42 } } }],
        worldNames: ['Lore'],
        charLore: [null, { name: 'Alice' }, { name: 'Alice', extraBooks: 'Lore' }],
    });

    assert.deepEqual(books, []);
});
