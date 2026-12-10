const assert = require('node:assert/strict');
const { readFileSync } = require('node:fs');
const path = require('node:path');
const test = require('node:test');
const vm = require('node:vm');

const script = readFileSync(path.join(__dirname, '../extension/newtab.js'), 'utf8');
const key = 'marklauncher_pinned_bookmarks';
const first = { id: '11', parentId: '1', title: 'One', url: 'https://one.example/' };
const second = { id: '12', parentId: '44', title: 'Two', url: 'https://two.example/' };
const third = { id: '13', parentId: '42', title: 'Three', url: 'https://three.example/' };
const roots = [
    { id: '1', children: [first] },
    { id: '41', folderType: 'bookmarks-bar', children: [
        { id: '43', title: 'Notes', children: [
            { id: '44', title: 'Guides', children: [second] }
        ] }
    ] },
    { id: '2', children: [] },
    { id: '42', folderType: 'other', children: [third] },
    { id: '3', folderType: 'mobile', children: [third] }
];

function browser(window = {}) {
    const state = { pins: [], local: null, writes: 0, error: null, readError: null };
    const listeners = [];
    const chrome = {
        bookmarks: { getTree: async () => [{ children: roots }] },
        i18n: { getMessage: id => id },
        storage: {
            onChanged: { addListener: listener => listeners.push(listener) },
            sync: {
                async get(name) {
                    assert.equal(name, key);
                    const snapshot = [...state.pins];
                    await new Promise(resolve => setImmediate(resolve));
                    if (state.readError) throw new Error(state.readError);
                    return { [key]: snapshot };
                },
                async set(values) {
                    await new Promise(resolve => setImmediate(resolve));
                    if (state.error) throw new Error(state.error);
                    state.pins = Array.from(values[key]);
                    state.writes++;
                    listeners.forEach(listener => listener({ [key]: { newValue: state.pins } }, 'sync'));
                }
            }
        }
    };
    const document = { addEventListener() {}, querySelectorAll: () => [] };
    const localStorage = {
        getItem: () => state.local,
        setItem: (_key, value) => { state.local = value; },
        removeItem: () => { state.local = null; }
    };
    const MarkLauncher = vm.runInNewContext(script + '\nMarkLauncher', {
        chrome, console: { log() {}, error() {} }, document, localStorage, navigator, window,
        Node: { DOCUMENT_POSITION_FOLLOWING: 4 }
    });
    class Tab extends MarkLauncher {
        init() {}
        renderPinnedSection() {}
        showNotification(message) { this.notice = message; }
    }
    async function openTab() {
        const tab = new Tab();
        await tab.loadBookmarks();
        await tab.loadPinnedBookmarks();
        return tab;
    }
    return { state, document, bookmarks: chrome.bookmarks, openTab };
}

test('local and account folders share a tab, with legacy IDs and scoped nested search', async () => {
    const tab = await browser().openTab();
    assert.equal(tab.calculateTotalBookmarks(tab.bookmarksBarData), 2);
    assert.equal(tab.calculateTotalBookmarks(tab.otherBookmarksData), 1);
    tab.currentFolderId = '43';
    tab.searchTerm = 'gUidEs';
    assert.deepEqual(Array.from(tab.filterBookmarks(tab.getCurrentData()), b => b.id), [second.id]);
    tab.searchTerm = 'one';
    assert.equal(tab.filterBookmarks(tab.getCurrentData()).length, 0);
    tab.parseChromeBookmarks([{ id: '1', folderType: 'managed', children: [third] }]);
    assert.equal(tab.calculateTotalBookmarks(tab.bookmarksBarData), 2);
});

test('migrate old IDs and local fallback once, preserving order and unresolved records', async () => {
    const { state, openTab } = browser();
    state.pins = [first.id, first.url, '999'];
    state.local = JSON.stringify([second.id, first.id, '888']);
    const tab = await openTab();
    assert.deepEqual(state.pins, [first.url, '999', second.url]);
    assert.deepEqual(Array.from(tab.getPinnedBookmarksData(), b => b.url), [first.url, second.url]);
    assert.equal(state.local, JSON.stringify(['888']));
    await openTab();
    assert.equal(state.writes, 1);
    await tab.unpinBookmark(second.url);
    await openTab();
    assert.deepEqual(state.pins, [first.url, '999']);
});

test('concurrent pins and unpins merge and both open tabs receive the result', async () => {
    const { state, openTab } = browser();
    const [a, b] = await Promise.all([openTab(), openTab()]);
    await Promise.all([a.pinBookmark(first.url), b.pinBookmark(second.url)]);
    assert.deepEqual(state.pins, [first.url, second.url]);
    await Promise.all([b.unpinBookmark(first.url), a.pinBookmark(third.url)]);
    assert.deepEqual(state.pins, [second.url, third.url]);
    for (const tab of [a, b]) assert.deepEqual(Array.from(tab.pinnedBookmarks), state.pins);
});

test('failed saves retain the migration source and do not show an unsaved new pin', async () => {
    const { state, openTab } = browser();
    state.local = JSON.stringify([first.id]);
    state.error = 'QUOTA_BYTES_PER_ITEM';
    const tab = await openTab();
    await tab.pinBookmark(second.url);
    assert.deepEqual(state.pins, []);
    assert.equal(state.local, JSON.stringify([first.id]));
    assert.equal(tab.isBookmarkedPinned(second.url), false);
    assert.equal(tab.notice, 'sync_quota_error');
    state.error = null;
    await tab.pinBookmark(second.url);
    assert.deepEqual(state.pins, [first.url, second.url]);
    assert.equal(state.local, null);
});

test('a failed sync read still displays local pins and leaves them available for migration', async () => {
    const { state, openTab } = browser();
    state.local = JSON.stringify([first.id]);
    state.readError = 'storage unavailable';
    const tab = await openTab();
    assert.equal(tab.isBookmarkedPinned(first.url), true);
    assert.equal(state.local, JSON.stringify([first.id]));
    assert.equal(state.writes, 0);
    state.readError = null;
    await tab.pinBookmark(second.url);
    assert.deepEqual(state.pins, [first.url, second.url]);
    assert.equal(state.local, null);
});

test('narrowing keeps matching links and widening restores them in order', async () => {
    const tab = await browser().openTab();
    const items = [first, second].map(() => ({
        remove() { items.splice(items.indexOf(this), 1); }
    }));
    const retained = items[1];
    const list = { bookmarks: [first, second], children: items, style: {
        setProperty(name, value) { assert.equal(name, '--card-count'); this.count = value; }
    } };
    tab.updateBookmarkList(list, [second]);
    assert.deepEqual(items, [retained]);
    assert.equal(list.style.count, 1);
    assert.equal(list.innerHTML, undefined);
    tab.updateBookmarkList(list, [first, second]);
    assert.equal(list.style.count, 2);
    assert.equal(list.innerHTML, tab.renderBookmarkItem(first) + tab.renderBookmarkItem(second));
});

test('refresh reuses unchanged grids but updates reordered, moved or edited bookmarks', async () => {
    const tab = await browser().openTab();
    const list = { bookmarks: [first, second], style: { setProperty() {} } };
    tab.updateBookmarkList(list, [{ ...first }, { ...second }]);
    assert.equal(list.innerHTML, undefined);
    tab.updateBookmarkList(list, [second, first]);
    assert.equal(list.innerHTML, tab.renderBookmarkItem(second) + tab.renderBookmarkItem(first));
    let edited = first;
    for (const change of [{ title: 'New title' }, { parentId: '90' }, { url: 'https://changed.example/' }]) {
        edited = { ...edited, ...change };
        tab.updateBookmarkList(list, [second, edited]);
        assert.ok(list.innerHTML.includes(tab.renderBookmarkItem(edited)));
    }
});

test('favicon sampling caches colors and clears the shared canvas between different icons', async () => {
    const { document, openTab } = browser();
    const tab = await openTab();
    let reads = 0;
    let contexts = 0;
    let clears = 0;
    document.createElement = () => ({ getContext() {
        contexts++;
        return {
            clearRect() { clears++; },
            drawImage() {},
            getImageData() { reads++; return { data: [16, 32, 48, 255] }; }
        };
    } });
    const colors = [];
    const card = { style: { setProperty: (name, value) => colors.push(value) } };
    tab.extractAndApplyColor({ src: first.url }, card);
    tab.extractAndApplyColor({ src: first.url }, card);
    assert.equal(reads, 1);
    assert.deepEqual(colors, ['rgba(16, 32, 48, 0.18)', 'rgba(16, 32, 48, 0.18)']);
    tab.extractAndApplyColor({ src: second.url }, card);
    assert.equal(reads, 2);
    assert.equal(clears, 2);
    assert.equal(contexts, 1);
});

test('card attributes preserve a quoted title and literal entities in a URL', async () => {
    const tab = await browser().openTab();
    const html = tab.renderBookmarkItem({
        ...first, title: 'Part "One"', url: first.url + '?text=a&amp;b'
    });
    assert.ok(html.includes('title="Part &quot;One&quot;"'));
    assert.ok(html.includes('href="https://one.example/?text=a&amp;amp;b"'));
    const favicon = new URL(html.match(/src="([^"]+)"/)[1].replaceAll('&amp;', '&'), 'chrome-extension://test/newtab.html');
    assert.equal(favicon.pathname, '/_favicon/');
    assert.equal(favicon.searchParams.get('pageUrl'), first.url + '?text=a&amp;b');
});

test('regular and pinned cards are native links labelled only with the saved title', async () => {
    const tab = await browser().openTab();
    const bookmark = { ...first, title: 'Guide', url: 'https://www.one.example/guide?tab=read' };
    for (const pins of [[], [bookmark.url]]) {
        tab.pinnedBookmarks = pins;
        const html = tab.renderBookmarkItem(bookmark);
        assert.match(html.trim(), /^<a\b[^>]* href="https:\/\/www\.one\.example\/guide\?tab=read"/);
        assert.equal(html.replace(/<[^>]*>/g, '').trim(), 'Guide');
    }
});

test('untitled bookmarks get a label and remain searchable by URL at either level', async () => {
    const tab = await browser().openTab();
    tab.parsePrimaryNode({ children: [
        { id: '91', title: '', url: 'https://untitled.example/root' },
        { id: '92', title: 'Notes', children: [{ id: '93', title: ' ', url: 'https://untitled.example/nested' }] }
    ] }, 'bookmarks_bar');
    tab.searchTerm = 'untitled.example';
    const matches = tab.filterBookmarks(tab.getCurrentData());
    assert.deepEqual(Array.from(matches, item => [item.id, item.title]), [
        ['91', 'unnamed_bookmark'], ['93', 'unnamed_bookmark']
    ]);
});

test('top-level section names follow the selected bookmark source', async () => {
    const tab = await browser().openTab();
    assert.equal(tab.getVisibleSections(tab.getCurrentData())[0].title, 'bookmarks_bar');
    tab.currentPrimaryTab = 'other_bookmarks';
    assert.equal(tab.getVisibleSections(tab.getCurrentData())[0].title, 'other_bookmarks');
});

test('typing and erasing a web search hides and restores the selected folder', async t => {
    const { document, openTab } = browser();
    const tab = await openTab();
    const container = {
        classList: { toggle() {} }, firstElementChild: null,
        get childElementCount() { return Number(Boolean(this.firstElementChild)); },
        insertBefore(section) { this.firstElementChild = section; },
        replaceChildren() { this.firstElementChild = null; }
    };
    const emptyState = { classList: { add: t.mock.fn(), toggle() {} } };
    const clearSearch = { classList: { toggle() {} } };
    document.getElementById = id => ({ bookmarkSections: container, emptyState, clearSearch })[id];
    tab.currentFolderId = '43';
    tab.searchMode = 'web';
    tab.renderBookmarkSection = section => section;
    tab.renderBookmarkContent();
    const initial = container.firstElementChild;
    assert.equal(initial.bookmarks[0].url, second.url);
    tab.handleSearchInput('example');
    assert.equal(container.firstElementChild, null);
    assert.equal(emptyState.classList.add.mock.calls[0].arguments[0], 'hidden');
    tab.handleSearchInput('');
    assert.deepEqual(container.firstElementChild, initial);
});

test('a folder containing only nested bookmarks shows their actual drop destination', async () => {
    const tab = await browser().openTab();
    tab.currentFolderId = '43';
    const [folder] = tab.getVisibleSections(tab.getCurrentData());
    const [group] = tab.groupSiblingBookmarks(folder);
    assert.equal(group.title, 'Notes › Guides');
    const list = { style: { setProperty() {} } };
    const header = { firstElementChild: {}, lastElementChild: {}, nextElementSibling: list };
    const element = { dataset: {}, firstElementChild: header };
    tab.sectionElements.set('44', element);
    assert.equal(tab.renderBookmarkSection(group).dataset.dropFolder, '44');
    assert.equal(header.firstElementChild.textContent, 'Notes › Guides');
    assert.ok(list.innerHTML.includes(second.url));
});

test('pins keep their saved order and use the first copy of a duplicated URL', async () => {
    const tab = await browser().openTab();
    tab.otherBookmarksData.bookmarks.push({ ...first, id: 'copy' });
    tab.pinnedBookmarks = [second.url, 'https://missing.example/', first.url];
    assert.deepEqual(Array.from(tab.getPinnedBookmarksData(), bookmark => bookmark.id), [second.id, first.id]);
});

test('groups slide and fade without querying the system motion preference', async t => {
    const matchMedia = t.mock.fn(() => ({ matches: true }));
    const { document, openTab } = browser({ matchMedia });
    const tab = await openTab();
    const animate = t.mock.fn();
    document.querySelector = () => ({ animate });

    tab.animateGroupChange();
    assert.equal(animate.mock.callCount(), 1);
    const [frames, options] = animate.mock.calls[0].arguments;
    assert.ok(frames.opacity[0] < 1);
    assert.equal(frames.opacity.at(-1), 1);
    assert.deepEqual(Array.from(frames.transform), ['translateY(4px)', 'none']);
    assert.equal(options.duration, 200);
    assert.ok(matchMedia.mock.calls.every(call => !call.arguments[0].includes('prefers-reduced-motion')));
});

test('refresh replaces the previous tree and nested siblings get their own sorting group', async () => {
    const tab = await browser().openTab();
    await tab.loadBookmarks();
    assert.equal(tab.calculateTotalBookmarks(tab.bookmarksBarData), 2);
    const section = { id: '43', title: 'Notes', bookmarks: [] };
    tab.collectFolderBookmarks([
        { id: '44', title: 'Guides', children: [{ ...second, parentId: '44' }] },
        { ...first, parentId: '43' }, { ...third, parentId: '43' }
    ], section.bookmarks, ['Notes']);
    const groups = tab.groupSiblingBookmarks(section);
    assert.deepEqual(Array.from(groups, g => [g.id, g.title, Array.from(g.bookmarks, b => b.id)]), [
        ['43', 'Notes', [first.id, third.id]], ['44', 'Notes › Guides', [second.id]]
    ]);
});

test('card drops use native folder indexes for reordering and cross-folder insertion', async () => {
    const { bookmarks, openTab } = browser();
    const tab = await openTab();
    const source = { dataset: { id: 'a', parentId: '4' }, compareDocumentPosition: () => 4 };
    const target = { dataset: { id: 'b', parentId: '4' }, parentElement: {} };
    const nodes = [{ id: 'a', index: 0, parentId: '4' }, { id: 'b', index: 3, parentId: '4' }];
    bookmarks.get = async ids => { assert.deepEqual(Array.from(ids), ['a', 'b']); return nodes; };
    const moves = [];
    bookmarks.move = async (id, destination) => moves.push([id, { ...destination }]);
    await tab.moveToDropTarget(source, target);
    source.compareDocumentPosition = () => 2;
    await tab.moveToDropTarget(source, target);
    nodes[1].parentId = '6';
    await tab.moveToDropTarget(source, target, 'left');
    target.dataset.parentId = '6';
    await tab.moveToDropTarget(source, target, 'left');
    await tab.moveToDropTarget(source, target, 'right');
    nodes[0].parentId = '7';
    await tab.moveToDropTarget(source, target, 'bottom');
    assert.deepEqual(moves, [
        ['a', { parentId: '4', index: 4 }], ['a', { parentId: '4', index: 3 }],
        ['a', { parentId: '6', index: 3 }], ['a', { parentId: '6', index: 4 }]
    ]);
});

test('dropping onto a folder appends unless the source has moved since the drag began', async () => {
    const { bookmarks, openTab } = browser();
    const tab = await openTab();
    const source = { dataset: { id: 'a', parentId: '4' }, compareDocumentPosition: () => 2 };
    const folder = { dataset: { dropFolder: '5' }, parentElement: {} };
    const bookmark = { id: 'a', parentId: '4' };
    bookmarks.get = async id => { assert.equal(id, 'a'); return [bookmark]; };
    const moves = [];
    bookmarks.move = async (id, destination) => moves.push([id, { ...destination }]);
    await tab.moveToDropTarget(source, folder);
    bookmark.parentId = '6';
    await tab.moveToDropTarget(source, folder);
    assert.deepEqual(moves, [['a', { parentId: '5' }]]);
});

test('deletion keeps the pin on failure or a duplicate URL and clears it after removing the last copy', async () => {
    const { state, bookmarks, openTab } = browser();
    state.pins = [first.url, third.url];
    const tab = await openTab();
    bookmarks.remove = async () => { throw new Error('read only'); };
    await assert.rejects(tab.deleteBookmark(first.id, first.url), /read only/);
    assert.deepEqual(state.pins, [first.url, third.url]);

    const copies = new Set([first.id, 'another-copy']);
    bookmarks.remove = async id => assert.ok(copies.delete(id));
    bookmarks.search = async ({ url }) => { assert.equal(url, first.url); return [...copies]; };
    await tab.deleteBookmark(first.id, first.url);
    assert.deepEqual(state.pins, [first.url, third.url]);
    await tab.deleteBookmark('another-copy', first.url);
    assert.deepEqual(state.pins, [third.url]);
});

test('a drop on a pin removed in another tab preserves the remaining pins', async () => {
    const { state, openTab } = browser();
    state.pins = [first.url, second.url, third.url];
    const [a, b] = await Promise.all([openTab(), openTab()]);
    const source = { parentElement: { id: 'pinnedList' }, getAttribute: () => first.url, compareDocumentPosition: () => 4 };
    const target = { dataset: {}, parentElement: source.parentElement, getAttribute: () => second.url };
    await b.unpinBookmark(second.url);
    await a.moveToDropTarget(source, target);
    assert.deepEqual(state.pins, [first.url, third.url]);
});
