import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { setTimeout as delay } from 'node:timers/promises';

const [workspaceName, collectionName] = process.argv.slice(2);
if (!workspaceName || !collectionName || process.argv.length !== 4) {
    console.error('Usage: node smoke.mjs WORKSPACE COLLECTION');
    process.exit(2);
}

const code = readFileSync(new URL('plugin.js', import.meta.url), 'utf8');
const { name } = JSON.parse(readFileSync(new URL('plugin.json', import.meta.url), 'utf8'));

async function request(name, args = {}) {
    const response = await fetch('http://127.0.0.1:13100/mcp', {
        method: 'POST', redirect: 'error', signal: AbortSignal.timeout(10000),
        headers: { 'Content-Type': 'application/json', Accept: 'application/json, text/event-stream' },
        body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: args } }),
    });
    if (!response.ok) throw new Error(`${name}: HTTP ${response.status}`);
    const { result, error } = await response.json();
    if (error) throw new Error(error.message);
    const text = result.content[0].text;
    if (result.isError) throw new Error(`${name}: ${text}`);
    return JSON.parse(text);
}

// Runs inside Thymer's temporary preview. Send keys only to the scratch panel.
async function exercise(app, { record, destination, report, first, second, third, links, url, block, child, heading }) {
    const output = await app.data.getLineItem(report);
    const active = () => app.ui.getActivePanel();
    const frame = () => new Promise(requestAnimationFrame);
    const check = (ok, message) => { if (!ok) throw new Error(message); };
    try {
        check(!document.body.matches('.is-cmdpal-open, .is-modal-open'), 'Close the command palette or dialog first');
        const panel = app.ui.getPanels().find(p => p.getActiveRecord()?.guid === record);
        check(panel, 'Scratch panel not found');
        app.ui.setActivePanel(panel);
        await frame();
        // The split and plugin reload both animate. Neither caret coordinates
        // nor the active list view are stable until those transitions finish.
        await Promise.allSettled(document.body.getAnimations()
            .filter(a => Number.isFinite(a.effect?.getComputedTiming().endTime))
            .map(a => a.finished));
        await frame();
        const view = panel._getPanel().getBody().getPanelBodyComponent().listview;
        check(app.editing.prepareEditor(view), 'Thymer editor is incompatible');
        const item = view.getItems().find(i => i.state.guid === first);
        check(item && view.container[api.writable](), 'Scratch note is not writable');
        const position = item[api.position](0);
        view[api.focus]();
        view.setSelectionRange(position, position);
        await frame();
        const caret = () => view.selection[api.caret]();
        const column = () => caret()[api.column]();
        const on = id => caret().list_item.state.guid === id;
        const input = globalThis.g_virtual_input;
        const changelog = () => panel.getType() === 'static_text_panel' && panel.getNavigation().subId === 'changelog';
        function focusedPage(page) {
            const current = active();
            return current?.getId() === panel.getId() && (page === 'changelog' ? changelog() : current.getActiveRecord()?.guid === page) &&
                input.view?.hasFocus() && document.activeElement === input.$wrapper &&
                input.view === current._getPanel().getBody().getPanelBodyComponent().listview;
        }
        function press(key, options, page = record) {
            check(focusedPage(page), 'Lost scratch focus');
            const event = new KeyboardEvent('keydown', {
                key, bubbles: true, cancelable: true, composed: true, ...options,
            });
            input.$textarea.dispatchEvent(event);
            return event;
        }
        function pressPanelJ() {
            check(active()?.getId() === panel.getId() && active().getActiveRecord()?.guid === record &&
                document.activeElement === document.body, 'Lost scratch panel focus');
            document.body.dispatchEvent(new KeyboardEvent('keydown', {
                key: 'j', code: 'KeyJ', bubbles: true, cancelable: true,
            }));
        }
        const session = app.editing;
        check(session?.state.mode === 'NORMAL', 'Not in Normal mode');
        check(press('j').defaultPrevented, 'Normal mode let j through to the editor');
        check(on(second), 'j did not move down');
        press('Escape');
        check(press('k').defaultPrevented, 'Normal mode let k through to the editor');
        check(on(first), 'k did not move up');
        press('Escape');
        view[api.blur]();
        pressPanelJ();
        check(focusedPage(record) && on(second), 'First j after blur missed the next text line');
        press('k', { repeat: true });
        check(on(first), 'k did not return after the editor regained focus');
        press('Enter');
        check(on(second), 'Enter on plain text did not move down');
        press('k');
        check(on(first), 'k did not return after Enter');
        press('Escape');
        const props = view.editorPanel.propseditor;
        if (props?.node.offsetHeight) {
            // Holding k skips the chord delay and moves focus out of the textarea.
            press('k', { repeat: true });
            const title = panel._getPanel().getBars().getHeading().getTitle();
            const targets = props._isTableVisible() ? props.propRows.length : props._getPillNavigationTargets().length;
            check(targets ? props.hasFocus() : title.isFocusingTitle, 'k did not reach properties or title');
            // Allow for the title and the add-property row in addition to the visible fields.
            for (let n = 0; !view.hasFocus() && n < targets + 2; n++) {
                check(props.hasFocus() && !props.focusState.isEditing || title.isFocusingTitle && !title.isEditingTitle,
                    'Lost scratch header focus');
                pressPanelJ();
            }
            check(focusedPage(record) && on(first), 'j did not return from the page header to the first line');
        }
        press('i');
        check(session.state.mode === 'INSERT', 'i did not enter Insert mode');
        const symbol = press('∂', { altKey: true, code: 'KeyD', modifierAltGraph: true });
        check(symbol.getModifierState('AltGraph'), 'This client cannot simulate AltGraph');
        check(item[api.length]() === 11 && column() === 0, 'AltGraph+D edited the note');
        press('f', { ctrlKey: true, code: 'KeyF' });
        check(column() === 1, 'Ctrl+F did not move one character');
        press(session.mac ? 'ƒ' : 'f', { altKey: true, code: 'KeyF' });
        check(column() === 5, 'Alt+F did not reach the end of Alpha');
        press('Escape');
        check(session.state.mode === 'NORMAL', 'Escape did not return to Normal mode');
        press('0');
        press('v');
        press('e');
        await frame();
        await frame();
        const glyph = item[api.position](4).getBoundingClientRect();
        const cursor = view.selection._caret.$caret.getBoundingClientRect();
        check(!view.selection.isCollapsed() && glyph.width > 0 &&
            Math.abs(cursor.left - glyph.left) < 1 && Math.abs(cursor.width - glyph.width) < 1,
            'Visual cursor missed the last selected character');
        press('Escape');
        press('0');
        press('x');
        check(item[api.grapheme](0) === 'l', 'x did not delete the first character');
        press('u');
        check(item[api.grapheme](0) === 'A' && item[api.length]() === 11, 'Undo did not restore the first line');
        press('j');
        press('l');
        const deadline = performance.now() + 3000;
        while (session.jump && !session.jump.hints && performance.now() < deadline) await frame();
        const target = session.jump?.targets?.find(t => t.item.state.guid === third);
        check(target && session.jump.hints.root.isConnected, 'jl did not label the third line');
        for (const key of target.code) press(key);
        check(on(third) && !session.jump, 'Avy selected the wrong line');
        press('0');
        press('2');
        press('w');
        check(on(links) && column() === 0, '2w missed the page reference after plain text');
        press('w');
        check(on(links) && column() === 1, 'w skipped the adjacent named link');
        press('b');
        check(on(links) && column() === 0, 'b skipped the page reference');
        press('e');
        check(on(links) && column() === 1 && caret().linespan.type === 'ref', 'e missed the end of the reference');
        press('e');
        check(on(links) && column() === 2 && caret().linespan.type === 'linkobj', 'e missed the end of the named link');
        press('w');
        check(on(url) && column() === 0, 'w missed the URL');
        press('l');
        check(on(url) && column() === 1, 'l did not advance inside the URL');
        press('h');
        press('b');
        check(on(links) && column() === 1, 'b did not return to the last link');
        press('0');
        // Native vertical motions follow visual lines. A reference can wrap
        // even though its label occupies a single editor column.
        const linkTop = caret().getBoundingClientRect().top;
        press('j');
        if (on(links)) {
            check(column() === 1 && caret().getBoundingClientRect().top > linkTop, 'j stalled on the wrapped reference');
            press('j', { repeat: true });
        }
        check(on(url), 'j did not leave the reference');
        press('k', { repeat: true });
        check(on(links), 'k did not return from the URL');
        press('0');
        press('b');
        check(on(third) && column() === 6, 'b did not return to plain text');

        const note = view.getItems().find(i => i.state.guid === block);
        const start = note.firstChild()[api.position](0);
        view.setSelectionRange(start, start);
        press('z');
        press('c');
        check(on(block) && note.is_folded, 'zc did not close the enclosing note');
        press('0');
        press('l');
        check(on(block) && caret().lr === 'E', 'l missed the end of the folded preview');
        press('h');
        check(on(block) && caret().lr === 'B', 'h missed the start of the folded preview');
        press('w');
        check(on(heading) && note.is_folded, 'w did not skip the hidden text');
        press('b');
        check(on(block), 'b skipped the folded preview');
        press('z');
        press('o');
        check(on(child) && !note.is_folded, 'zo did not enter the first line of the note');
        press('Tab');
        check(on(block) && note.is_folded, 'Tab did not close the note');
        // With the editor still selected, detach the text input as Thymer does on blur.
        view[api.blur]();
        pressPanelJ();
        check(focusedPage(record) && on(heading) && note.is_folded, 'First j after blur did not move past the closed note');
        press('k', { repeat: true });
        check(on(block), 'k skipped the folded note');
        press('z');
        press('a');
        check(on(child) && !note.is_folded, 'za did not reopen the note');

        const line = view.getItems().find(i => i.state.guid === heading);
        view.setSelectionRange(line[api.position](0), line[api.position](0));
        press('e');
        check(on(heading) && column() === 1 && caret().linespan.type === 'ref', 'e skipped a leading reference before prose');
        press('e');
        check(on(heading) && column() === 3, 'second e missed the following word');
        press('0');
        press('2');
        press('e');
        check(on(heading) && column() === 3, '2e disagreed with two e motions');
        const open = line[api.position](10);
        view.setSelectionRange(open, open);
        press('e');
        check(on(heading) && column() === 12 && caret().linespan.type === 'ref', 'e missed the enclosed reference');
        press('e');
        check(on(heading) && column() === 12 && caret().linespan.type === 'text', 'e skipped the closing parenthesis');
        view.setSelectionRange(open, open);
        press('2');
        press('e');
        check(on(heading) && column() === 12 && caret().linespan.type === 'text', '2e missed the closing parenthesis');
        press('0');
        press('d');
        press('e');
        check(line[api.length]() === 12 && line[api.grapheme](0) === ' ' && line[api.grapheme](1) === 'i',
            'de deleted text after the reference');
        const ref = line[api.position](10);
        view.setSelectionRange(ref, ref);
        press('e');
        press('Enter');
        async function expectPage(page, message) {
            const until = performance.now() + 3000;
            while (!focusedPage(page) && performance.now() < until) await frame();
            check(focusedPage(page), message);
        }
        await expectPage(destination, 'Enter did not open the referenced page in the same panel');
        press('o', { code: 'KeyO', ctrlKey: true }, destination);
        await expectPage(record, 'Ctrl+O did not return from the blank page to the source note');

        const source = panel.getNavigation();
        const readKey = key => press(key, {}, 'changelog');
        try {
            panel.navigateTo({ type: 'static_text_panel', subId: 'changelog', rootId: null, workspaceGuid: app.getWorkspaceGuid() });
            await expectPage('changelog', 'Changelog did not open in the scratch panel');
            const reader = input.view;
            const row = reader.getItems().find(i => i[api.visible]() && i[api.length]() > 2 && i[api.grapheme](0));
            check(row && !reader.container[api.writable](), 'Expected read-only changelog text');
            const start = row[api.position](0);
            reader.setSelectionRange(start, start);
            const expected = row[api.grapheme](0) + row[api.grapheme](1);
            readKey('v');
            readKey('l');
            check(!reader.selection.isCollapsed(), 'Visual selection failed on the changelog');
            readKey('y');
            readKey('i');
            check(session.state.mode === 'NORMAL' && reader.selection.isCollapsed(), 'Read-only page entered Insert mode');
            press('o', { code: 'KeyO', ctrlKey: true }, 'changelog');
            await expectPage(record, 'Ctrl+O did not return from the changelog');
            const noteView = input.view;
            const firstLine = noteView.getItems().find(i => i.state.guid === first);
            const begin = firstLine[api.position](0);
            noteView.setSelectionRange(begin, begin);
            press('P');
            await frame();
            check(firstLine[api.grapheme](0) + firstLine[api.grapheme](1) === expected,
                'Paste missed the text yanked from the changelog');
        } finally {
            if (changelog()) panel.navigateTo(source);
        }
        await output.setSegments([{ type: 'text', text: session.mac ? 'pass macOS' : 'pass Linux' }]);
    } catch (error) {
        await output.setSegments([{ type: 'text', text: `fail: ${error.message}` }]);
    }
}

function resolve(items, value, kind) {
    const matches = items.filter(item => item.guid === value || item.name === value);
    assert(matches.length === 1, `Expected one ${kind} named "${value}", found ${matches.length}. Check the name or use its GUID.`);
    return matches[0];
}

async function testNote(call, installed, record, destination) {
    const readPlugin = () => call('get_plugin_code', { plugin: installed.guid });
    const add = async (content, after) => (await call('create_line_item', { record, type: 'text', content, after })).guid;
    const first = await add('Alpha bravo');
    const second = await add('Second line', first);
    const third = await add('Third line', second);
    const address = 'https://example.org/path';
    const links = (await call('create_line_item', { record, type: 'text', after: third, segments: [
        { type: 'ref', text: record },
        { type: 'linkobj', text: { link: address, title: 'Named link' } },
    ] })).guid;
    const url = (await call('create_line_item', { record, type: 'text', after: links,
        segments: [{ type: 'link', text: address }] })).guid;
    const block = (await call('create_line_item', { record, type: 'block', block_style: 'note', after: url })).guid;
    const child = (await call('create_line_item', { record, type: 'text', parent: block, content: 'Status: ready' })).guid;
    const heading = (await call('create_line_item', { record, type: 'heading', after: block, segments: [
        { type: 'ref', text: record }, { type: 'text', text: ' in text (' },
        { type: 'ref', text: destination }, { type: 'text', text: ')' },
    ] })).guid;
    const report = await add('Pending', heading);
    const fixture = { record, destination, report, first, second, third, links, url, block, child, heading };
    assert(Object.values(fixture).every(Boolean), 'Incomplete scratch note');
    await call('create_panel', { record });
    const preview = `${code}\nconst load = Plugin.prototype.onLoad;
Plugin.prototype.onLoad = function () {
    load.call(this);
    queueMicrotask(() => (${exercise})(this, ${JSON.stringify(fixture)}));
};`;
    const loadPreview = code => call('preview_plugin', { plugin: installed.guid, code });
    let status;
    try {
        await loadPreview(preview);
        const deadline = Date.now() + 10000;
        do {
            await delay(200);
            const { items } = await call('get_record', { record, format: 'structured' });
            status = items.find(item => item.guid === report)?.text;
        } while (status === 'Pending' && Date.now() < deadline);
    } finally {
        // Only replace our own in-memory preview. Never save over a concurrent edit.
        if ((await readPlugin()).code === preview) await loadPreview(code);
    }
    assert((await readPlugin()).code === code, 'Plugin changed during the test. Check the active preview.');
    assert(status !== 'Pending', 'Keep Thymer visible during the test');
    if (status?.startsWith('fail:')) throw new Error(status.slice(6));
    assert.equal(status, `pass ${process.platform === 'darwin' ? 'macOS' : 'Linux'}`);
    return status;
}

async function smoke() {
    const { workspaces } = await request('list_workspaces');
    const workspace = resolve(workspaces, workspaceName, 'workspace');
    assert(workspace.mcp_access === 'readwrite', 'Enable Read & Write for this workspace in MCP settings.');
    const call = (name, args) => request(name, { workspace: workspace.guid, ...args });
    const installed = await call('get_plugin_code', { plugin: name });
    assert(!installed.config.off, `${name} is disabled`);
    assert(installed.code === code, 'The installed plugin differs from this checkout. Sync or update it first.');
    const { collections } = await call('list_collections');
    const collection = resolve(collections, collectionName, 'collection').guid;
    const run = randomUUID().slice(0, 8);
    const { guid: record } = await call('create_record', { collection, title: `${name} test ${run}` });
    assert(record, 'Could not create the scratch note');
    let destination;
    try {
        destination = (await call('create_record', { collection, title: `${name} target ${run}` })).guid;
        assert(destination, 'Could not create the link destination');
        return await testNote(call, installed, record, destination);
    } finally {
        const { panels } = await call('get_open_panels');
        const scratch = panels.find(p => p.record_guid === record || (destination && p.record_guid === destination));
        if (scratch) await call('close_panel', { panel: scratch.index });
        await call('trash_record', { record });
        if (destination) await call('trash_record', { record: destination });
    }
}

try {
    const status = await smoke();
    console.log(`${status}: j/k, page header, Insert, AltGraph, Ctrl+F, Alt+F, Escape, Visual, delete, undo, Avy, folded notes, links, changelog`);
    console.log(`SHA-256 ${createHash('sha256').update(code).digest('hex')}`);
} catch (error) {
    console.error(error.cause?.code === 'ECONNREFUSED'
        ? 'No Thymer desktop server on port 13100. Open Settings → MCP (AI Agents) and connect in Tool Mode.'
        : error.message);
    process.exitCode = 1;
}
