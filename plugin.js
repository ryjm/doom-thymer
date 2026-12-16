class Plugin extends AppPlugin {
    onLoad() {
        if (!document.body.classList.contains('is-desktop-linux')) return;
        this.listeners = new AbortController();
        this.state = { mode: 'NORMAL' };
        this.keys = '';
        this.register = null;
        this.lastEdit = '';
        this.status = this.ui.addStatusBarItem({
            label: this.state.mode, tooltip: 'Toggle Evil editing (Ctrl+Alt+E)', onClick: () => this.toggle(),
        });
        this.ui.addCommandPaletteCommand({
            label: 'Toggle Evil editing', icon: 'ti-keyboard', onSelected: () => this.toggle(),
        });
        const listen = (type, fn) => window.addEventListener(type, fn, {
            capture: true, signal: this.listeners.signal,
        });
        listen('keydown', e => this.keydown(e));
        listen('beforeinput', e => {
            if (e.inputType === 'insertText' && !e.isComposing && this.commandMode &&
                NoteEditor.focusedView(this, e)) this.consume(e);
        });
        listen('pointerdown', () => this.cancelPending());
        listen('compositionstart', () => this.cancelPending());
        listen('blur', e => {
            if (e.target === window || e.target.id === 'virtualinput-wrapper') this.reset();
        });
    }

    onUnload() {
        this.listeners?.abort();
        this.register = null;
    }

    cancelPending() {
        // Clicking within a note or composing text must not turn typing into commands.
        if (this.state.mode === 'INSERT') this.setMode('INSERT');
        else this.reset();
    }

    reset() {
        const mode = this.state.mode === 'MARK' ? this.state.returnTo : this.state.mode;
        this.setMode(mode === 'EMACS' ? 'EMACS' : 'NORMAL');
        this.view = null;
    }

    toggle() {
        this.setMode(this.state.mode === 'EMACS' ? 'NORMAL' : 'EMACS');
    }

    setMode(mode, selection) {
        this.state = { mode, ...selection };
        this.j = null;
        this.pending('');
    }

    pending(keys) {
        this.keys = keys;
        const label = keys ? `${this.state.mode} ${keys.replace(/^ /, 'SPC ')}` : this.state.mode;
        if (this.label !== label) this.status.setLabel(this.label = label);
    }

    get commandMode() {
        const { mode } = this.state;
        return mode === 'NORMAL' || mode === 'VISUAL' || mode === 'LINE';
    }

    consume(event) {
        event.preventDefault();
        event.stopImmediatePropagation();
    }

    keydown(e) {
        if (this.dispatching || e.defaultPrevented || e.metaKey || e.isComposing || e.keyCode === 229 ||
            ['Alt', 'Shift', 'Control', 'Dead', 'Process', 'AltGraph'].includes(e.key) || e.getModifierState('AltGraph')) return;
        if (e.target.id !== 'virtualinput-wrapper') return;
        try {
            const view = NoteEditor.focusedView(this, e);
            if (!view) return this.cancelPending();
            if (this.view !== view) {
                this.reset();
                this.view = view;
            }
            this.dispatching = true;
            const key = (e.ctrlKey ? 'C-' : '') + (e.altKey ? 'M-' : '') +
                (e.shiftKey && (e.key.length > 1 || e.ctrlKey || e.altKey) ? 'S-' : '') +
                (e.ctrlKey || e.altKey ? e.key.toLowerCase() : e.key);
            if (this.handle(view, key, e)) this.consume(e);
        } catch (error) {
            // A changed host contract must not leave a partly working command mode active.
            this.listeners.abort();
            this.consume(e);
            this.status.setLabel('Editing disabled');
            console.error('Doom Editing:', error.message);
        } finally {
            this.dispatching = false;
        }
    }

    handle(view, key, e) {
        const { mode } = this.state;
        const insert = mode === 'INSERT' || mode === 'EMACS';
        const j = this.j;
        this.j = null;
        if (key === 'C-M-e') {
            if (!e.repeat) this.toggle();
            return true;
        }
        const ed = NoteEditor.atCaret(view, e);
        if (key === 'Escape' || key === 'C-[' || key === 'C-g') {
            if (mode === 'EMACS' && key === 'Escape' && !this.keys) return false;
            if (ed && !ed.collapsed) ed.collapse();
            else if (ed && mode === 'INSERT' && key !== 'C-g') ed.goto(ed.col - 1);
            const base = mode === 'MARK' ? this.state.returnTo : mode;
            this.setMode(base === 'EMACS' ? 'EMACS' : key === 'C-g' && base === 'INSERT' ? 'INSERT' : 'NORMAL');
            return true;
        }
        if (!ed) {
            // A divider or a caret between spans still belongs to the note. Let
            // Thymer navigate it, but never turn a motion into a new text item.
            if (!this.commandMode || e.ctrlKey || e.altKey || key.length !== 1) {
                this.cancelPending();
                return false;
            }
            this.setMode(key === 'i' ? 'INSERT' : 'NORMAL');
            if (key === 'j' || key === 'k') NoteEditor.vertical(view, e, key);
            return true;
        }
        if (this.keys === 'C-x' || this.keys === 'C-c') {
            const chord = this.keys + ' ' + key;
            this.pending('');
            switch (chord) {
                case 'C-x C-k': case 'C-c C-k':
                    this.edit(ed, 'd');
                    if (mode === 'MARK') this.setMode(this.state.returnTo);
                    break;
                case 'C-x h': ed.action('nav.selectAll'); break;
                case 'C-x u': ed.shortcut('z', { ctrlKey: true }); break;
                case 'C-x C-f': ed.shortcut('P', { ctrlKey: true, shiftKey: true }); break;
                case 'C-x C-s': ed.action('editor.save'); break;
                case 'C-x o': ed.shortcut('Tab', { ctrlKey: true }); break;
                case 'C-c d': ed.action('editor.duplicateLine'); break;
                case 'C-c t': ed.shortcut('I', { altKey: true, shiftKey: true }); break;
                default: return !insert;
            }
            return true;
        }
        if (key === 'C-x' || key === 'C-c') {
            this.pending(key);
            return key === 'C-x' || ed.collapsed;
        }
        if (key === 'C- ') {
            if (!ed.collapsed) ed.collapse();
            if (mode === 'MARK') this.setMode(this.state.returnTo);
            else this.setMode('MARK', { returnTo: insert ? mode : 'NORMAL' });
            return true;
        }
        if (key === 'M-S-<' || key === 'M-S->') {
            ed.buffer(key === 'M-S->', null, mode === 'MARK');
            return true;
        }
        if (key === 'M-S-o') {
            ed.shortcut('Tab', { ctrlKey: true });
            return true;
        }
        if (mode === 'MARK') {
            const move = markMotions[key];
            if (move) {
                ed.action('nav.select' + move);
                return true;
            }
        }
        if (key === 'M-w' || key === 'C-w' || key === 'M-d' || key === 'C-k' || key === 'C-S-k') {
            if (ed.collapsed) {
                if (key === 'C-w') ed.wordRange(-1);
                if (key === 'M-d') ed.wordRange(1);
                if (key === 'C-k') ed.toEnd();
                if (key === 'C-S-k') ed.lines(1);
            }
            this.edit(ed, key === 'M-w' ? 'y' : 'd');
            if (mode === 'MARK') this.setMode(this.state.returnTo);
            else if (!insert) this.setMode('NORMAL');
            return true;
        }
        if (key === 'C-y' && this.register) {
            ed.paste(this.register, 'caret');
            return true;
        }
        if (key === 'M-o' || key === 'S-Enter' || key === 'C-o') {
            ed.openBelow(key === 'C-o');
            return true;
        }
        if (insert || mode === 'MARK') {
            if (mode === 'MARK') this.setMode(this.state.returnTo);
            if (key === 'C-d') {
                if (ed.collapsed) ed.span(0, 1);
                ed.apply('d');
                return true;
            }
            if (mode === 'INSERT' && key === 'j' && !e.repeat && ed.collapsed) {
                // The first j is ordinary input, never buffered across focus changes.
                if (j && e.timeStamp - j.time <= 150 && j.item === ed.item && j.col + 1 === ed.col &&
                    ed.eraseEscapeKey(j.col)) {
                    this.setMode('NORMAL');
                    return true;
                }
                this.j = { item: ed.item, col: ed.col, time: e.timeStamp };
            }
            return false;
        }
        if (key === 'C-r') {
            ed.shortcut('Z', { ctrlKey: true, shiftKey: true });
            return true;
        }
        if (key === 'C-d' || key === 'C-u') {
            ed.action(key === 'C-d' ? 'nav.pageDown' : 'nav.pageUp');
            return true;
        }
        if (key === 'Enter' || key === 'Backspace' || key === 'Delete') {
            this.pending('');
            this.normal(ed, { Enter: 'j', Backspace: 'h', Delete: 'x' }[key]);
            return true;
        }
        if (e.ctrlKey || e.altKey || key.length !== 1) {
            this.pending('');
            return false;
        }
        // Never let an unrecognized normal-mode command become text.
        const keys = this.keys + key;
        this.pending('');
        if (!e.repeat || /^[hjklwbe]$/.test(keys)) this.normal(ed, keys);
        return true;
    }

    edit(ed, op) {
        const clip = ed.apply(op);
        if (clip) this.register = clip;
        return !!clip;
    }

    normal(ed, keys) {
        if (keys.startsWith(' ')) {
            if ([' ', ' j', ' jk', ' f', ' w'].includes(keys)) return this.pending(keys);
            switch (keys) {
                case '  ': case ' .': case ' ff': ed.shortcut('P', { ctrlKey: true, shiftKey: true }); break;
                case ' :': ed.shortcut('x', { altKey: true }); break;
                case ' jt': case ' jkt': ed.shortcut('j', { ctrlKey: true }); break;
                case ' jn': ed.shortcut('N', { ctrlKey: true, shiftKey: true }); break;
                case ' jkb': ed.journal('previous_day'); break;
                case ' jkf': ed.journal('next_day'); break;
                case ' jkd': ed.journal('open_calendar'); break;
                case ' ww': ed.shortcut('Tab', { ctrlKey: true }); break;
                case ' wv': ed.shortcut('\\', { ctrlKey: true }); break;
            }
            return;
        }
        const visual = this.state.mode === 'VISUAL' || this.state.mode === 'LINE';
        if (visual && ['d', 'x', 'c', 'y'].includes(keys)) {
            const ok = this.edit(ed, keys === 'x' ? 'd' : keys);
            this.setMode(ok && keys === 'c' ? 'INSERT' : 'NORMAL');
            return;
        }
        if (/^(?:[1-9]\d*)?(?:[dyc](?:[1-9]\d*)?[iafFtT]?|[gzfFtTr])?$/.test(keys)) {
            if (keys.length <= 6) this.pending(keys);
            return;
        }
        const [, times, op, inner, motion] = keys.match(/^([1-9]\d*)?([dyc])?([1-9]\d*)?(.+)$/);
        const count = Math.min(100, (Number(times) || 1) * (Number(inner) || 1));
        if (op) {
            if (visual || !ed.collapsed) return;
            if (motion === op) {
                if (op === 'c' && count === 1 && !ed.length) return this.setMode('INSERT');
                ed.lines(count, false, op === 'c');
            } else if (motion === 'iw' || motion === 'aw') ed.object(motion === 'aw');
            else if (motion === 'j' || motion === 'k') ed.lines(count + 1, motion === 'k');
            else ed.motion(motion, count, true, op === 'c');
            if (this.edit(ed, op) && op !== 'y') {
                if (op === 'c') this.setMode('INSERT');
                else this.lastEdit = keys;
            }
            return;
        }
        if (motion === 'v' || motion === 'V') {
            if (visual) {
                ed.collapse();
                this.setMode('NORMAL');
            } else {
                this.setMode(motion === 'V' ? 'LINE' : 'VISUAL', { anchor: ed.point(), head: ed.point() });
                ed.visual(this.state);
            }
            return;
        }
        if (visual) {
            const head = ed.target(motion, count, this.state.head);
            if (head) {
                this.state.head = head;
                ed.visual(this.state);
            }
            return;
        }
        switch (motion) {
            case 'i': case 'a': case 'I': case 'A': case 'o': case 'O':
                if (motion === 'a') ed.goto(ed.col + 1);
                if (motion === 'I') ed.goto(ed.indent());
                if (motion === 'A') ed.goto(ed.length);
                if (motion === 'o') ed.openBelow(false);
                if (motion === 'O') ed.action('editor.insertLineAbove');
                this.setMode('INSERT');
                break;
            case 'u': ed.shortcut('z', { ctrlKey: true }); break;
            case '/': ed.shortcut('s', { ctrlKey: true }); break;
            case 'p': case 'P': if (this.register) ed.paste(this.register, motion); break;
            case '.': if (this.lastEdit) this.normal(ed, this.lastEdit); break;
            case 'D': case 'C': case 'Y': this.normal(ed, ({ D: 'd$', C: 'c$', Y: 'y$' })[motion]); break;
            case 'x': case 'X': case 's':
                if (!ed.collapsed) return;
                if (motion === 'X') ed.span(-count, 0);
                else ed.span(0, count);
                if (this.edit(ed, 'd')) {
                    if (motion === 's') this.setMode('INSERT');
                    else this.lastEdit = keys;
                }
                break;
            case 'gg': case 'G': ed.buffer(motion === 'G', times && count); break;
            case 'za': ed.action('nav.toggleFold'); break;
            case 'zM': ed.action('nav.foldContainer'); break;
            case 'zR': ed.action('nav.unfoldContainer'); break;
            case 'j': case 'k':
                NoteEditor.vertical(ed.view, ed.event, motion, count);
                break;
            default:
                if (/^r.$/u.test(motion)) ed.replace(motion.slice(1));
                else ed.motion(motion, count, false);
        }
    }
}

const markMotions = {
    'C-b': 'Left', 'C-f': 'Right', 'C-p': 'Up', 'C-n': 'Down', 'C-a': 'Home', 'C-e': 'End',
    'M-b': 'WordLeft', 'M-f': 'WordRight', 'C-arrowleft': 'WordLeft', 'C-arrowright': 'WordRight',
    'C-v': 'PageDown', 'M-v': 'PageUp',
    ArrowLeft: 'Left', ArrowRight: 'Right', ArrowUp: 'Up', ArrowDown: 'Down', Home: 'Home', End: 'End',
};

// Only this adapter accesses Thymer's private virtual editor. Text offsets are graphemes,
// not DOM or JS string offsets. Keep mutations in the editor's own undo history.
class NoteEditor {
    static focusedView(plugin, event) {
        const input = globalThis.g_virtual_input;
        const view = input?.view;
        if (!view || input.is_composing || input.edit_context || input.$textarea !== event.composedPath()[0] ||
            document.activeElement !== input.$wrapper || view.universe?.workspaceGuid !== plugin.getWorkspaceGuid() ||
            !view.co?.() || !view.container?.xt?.() || view.Ze?.()?.dropdown ||
            typeof view.action_handler?.Es !== 'function' || typeof view.lo !== 'function' ||
            plugin.ui.getActivePanel()?.getType() !== 'edit_panel' ||
            document.body.classList.contains('is-cmdpal-open') ||
            document.querySelector('.modal-dialog:not(.hidden), .cmdpal--inline.active:not(.hidden)')) return null;
        return view;
    }

    static atCaret(view, event) {
        const caret = view.selection.Y?.();
        if (!caret?.linespan || !this.writable(caret.list_item) || !view.selection.nr()) return null;
        return new NoteEditor(view, caret, event);
    }

    static vertical(view, event, motion, count = 1) {
        const action = motion === 'j' ? 'nav.down' : 'nav.up';
        for (let i = 0; i < count && globalThis.g_virtual_input?.view === view && view.co(); i++) {
            view.action_handler.Es('', action, event);
        }
    }

    static writable(item) {
        return item?.O?.() && item.he?.() && !item.ft() && !item.isRef() && !item.table_helper;
    }

    constructor(view, caret, event) {
        this.view = view;
        this.event = event;
        this.item = caret.list_item;
        this.col = caret.W();
        this.length = this.item.ki();
    }

    focused() { return globalThis.g_virtual_input?.view === this.view && this.view.co(); }
    get collapsed() { return this.view.selection.isCollapsed(); }
    point(col = this.col) { return { item: this.item, col }; }
    action(name) { this.view.action_handler.Es('', name, this.event); }
    shortcut(key, options) {
        this.event.composedPath()[0].dispatchEvent(new KeyboardEvent('keydown', {
            key, ...options, bubbles: true, composed: true, cancelable: true,
        }));
    }
    journal(action) {
        this.view.editorPanel.node.querySelector(`[data-action="plugin.journal_${action}"]`)?.click();
    }
    select(a, b = a) { this.view.setSelectionRange(a, b); }
    goto(col) { this.select(this.item.P(Math.min(this.length, Math.max(0, col)))); }
    collapse() { this.goto(this.col); }
    span(start, end) {
        const left = Math.max(0, this.col + start), right = Math.min(this.length, this.col + end);
        if (left < right) this.select(this.item.P(left), this.item.P(right, 'R'));
    }
    buffer(bottom, number, extend = false) {
        // Native docStart/docEnd stop at the current line or section on the first press.
        const items = this.item.parent_container.getItems();
        const visible = item => NoteEditor.writable(item) && item.Se();
        let target;
        if (number) {
            for (const item of items) {
                if (!visible(item)) continue;
                target = item;
                if (--number === 0) break;
            }
            bottom = false;
        } else target = bottom ? items.findLast(visible) : items.find(visible);
        if (!target) return;
        const end = target.P(bottom ? -1 : 0);
        if (extend) {
            const range = this.view.selection.we();
            this.select(range.inverted ? range.last_pos : range.first_pos, end);
        } else this.select(end);
    }

    eraseEscapeKey(col) {
        if (this.item.In(col) !== 'j') return false;
        // Selecting first would start a new undo group: u would bring the j back.
        const Range = this.view.selection.we().constructor;
        const range = new Range(this.item.P(col), this.item.P(col + 1, 'R'));
        if (range.Rm() || range.first_pos.W() !== col || range.last_pos.W() !== col + 1) return false;
        range.At();
        this.goto(col - 1);
        this.view.undoHandler.newUndoChunk();
        return true;
    }

    toEnd() { this.span(0, this.length - this.col); }
    indent() {
        let i = 0;
        while (i < this.length && /\s/u.test(this.item.In(i))) i++;
        return i;
    }

    static adjacent(item, backward) {
        const next = backward ? item.ae : item.Ie;
        return this.writable(next) && next.parent_block === item.parent_block && next.re() === item.re() ? next : null;
    }

    lines(count, backward = false, keepLine = false) {
        let end = this.item;
        for (let i = 1; i < count; i++) {
            const next = NoteEditor.adjacent(end, backward);
            if (!next) break;
            end = next;
        }
        const a = backward ? end : this.item, b = backward ? this.item : end;
        if (keepLine) this.select(a.P(0), b.P(-1));
        else this.select(a.st().first_pos, b.st().last_pos);
    }

    static kind(item, col) {
        const ch = item.In(col);
        return ch == null ? 'object' : /\s/u.test(ch) ? 'space' : /[\p{L}\p{N}_]/u.test(ch) ? 'word' : 'punct';
    }

    wordRange(direction) {
        const step = direction === 1 ? 0 : -1;
        let i = this.col;
        const kind = () => i + step < 0 || i + step >= this.length ? 'end' : NoteEditor.kind(this.item, i + step);
        while (kind() === 'space' || kind() === 'punct') i += direction;
        const group = kind();
        if (group !== 'end') while (kind() === group) i += direction;
        this.span(Math.min(0, i - this.col), Math.max(0, i - this.col));
    }

    object(around) {
        if (this.col >= this.length) return;
        let left = this.col, right = this.col + 1;
        const kind = i => NoteEditor.kind(this.item, i);
        const group = kind(left);
        while (left && kind(left - 1) === group) left--;
        while (right < this.length && kind(right) === group) right++;
        if (around) while (right < this.length && kind(right) === 'space') right++;
        this.span(left - this.col, right - this.col);
    }

    target(motion, count, point = this.point(), change = false) {
        let { item, col, row = 0 } = point;
        const length = item.ki();
        const kind = i => NoteEditor.kind(item, i);
        if (motion === '0') col = 0;
        else if (motion === '$') col = length;
        else if (motion === '^') {
            col = 0;
            while (col < length && kind(col) === 'space') col++;
        } else if (motion === 'h') col = Math.max(0, col - count);
        else if (motion === 'l') col = Math.min(length, col + count);
        else for (let i = 0; i < count; i++) {
            if (motion === 'j' || motion === 'k') {
                const next = NoteEditor.adjacent(item, motion === 'k');
                if (!next) break;
                item = next;
                row += motion === 'k' ? -1 : 1;
                col = Math.min(item.ki(), col);
            } else if (motion === 'b') {
                while (col && kind(col - 1) === 'space') col--;
                const group = col && kind(col - 1);
                while (col && kind(col - 1) === group) col--;
            } else if (motion === 'w' || motion === 'e') {
                if (motion === 'e' && col < length && !(change && i === 0)) col++;
                if (motion === 'e') while (col < length && kind(col) === 'space') col++;
                const group = col < length && kind(col);
                while (col < length && kind(col) === group) col++;
                if (motion === 'w') while (col < length && kind(col) === 'space') col++;
                if (motion === 'e' && col) col--;
            } else if (/^[fFtT].$/u.test(motion)) {
                const step = /[FT]/.test(motion[0]) ? -1 : 1;
                do { col += step; } while (col >= 0 && col < length && item.In(col) !== motion.slice(1));
                if (col < 0 || col >= length) return null;
                if (i === count - 1 && /[tT]/.test(motion[0])) col -= step;
            } else return null;
        }
        return { item, col, row };
    }

    motion(motion, count, select, change = false) {
        if (change && motion === 'w' && this.col < this.length && NoteEditor.kind(this.item, this.col) !== 'space') motion = 'e';
        const end = this.target(motion, count, this.point(), change);
        if (!end) return;
        if (!select) return this.goto(Math.min(end.col, Math.max(0, this.length - 1)));
        const inclusive = motion === 'e' || /^[fFtT]/.test(motion);
        this.span(Math.min(0, end.col - this.col), Math.max(0, end.col - this.col) + Number(inclusive));
    }

    visual({ mode, anchor, head }) {
        const a = anchor.item, b = head.item;
        const reverse = a === b ? head.col < anchor.col : head.row < 0;
        if (mode === 'LINE') {
            this.select(reverse ? a.st().last_pos : a.st().first_pos, reverse ? b.st().first_pos : b.st().last_pos);
        } else {
            this.select(a.P(Math.min(a.ki(), anchor.col + Number(reverse))), b.P(Math.min(b.ki(), head.col + Number(!reverse))));
        }
    }

    apply(op) {
        // Thymer treats a collapsed cut as an entire item, including folded children.
        const selection = this.view.selection;
        if (this.collapsed || !this.focused() || !selection.nr()) return null;
        const range = selection.we();
        if (!range || range.Rm()) return null;
        const a = range.first_pos, b = range.last_pos;
        const line = a.lr === 'B' && b.lr === 'E';
        const structural = line || a.list_item !== b.list_item;
        if (!line && (!a.linespan || !b.linespan)) return this.collapse();
        for (const item of range.ct()) {
            if (!NoteEditor.writable(item) || item.parent_block !== a.list_item.parent_block ||
                (structural && (item.is_folded || item.firstChild() || item.re() !== a.list_item.re()))) {
                // Do not leave a rejected selection for the next typed character to replace.
                this.collapse();
                return null;
            }
        }
        const clip = { line, thymerJson: JSON.stringify(range.Bd()) };
        if (op === 'y') this.select(a.list_item.P(a.W()));
        else {
            const next = line && NoteEditor.adjacent(b.list_item, false);
            this.action('editor.deleteLine');
            if (next && this.focused() && NoteEditor.writable(next)) this.select(next.P(0));
        }
        return clip;
    }

    paste(clip, position) {
        if (!this.collapsed || !this.focused()) return;
        if (position !== 'caret') {
            if (clip.line) this.goto(position === 'p' ? this.length : 0);
            else if (position === 'p') this.goto(this.col + 1);
        }
        this.view.lo(this.event, clip);
    }

    replace(char) {
        if (!this.collapsed || this.col === this.length) return;
        this.span(0, 1);
        if (!this.collapsed && this.view.selection.nr()) this.view.lo(this.event, { text: char });
    }

    openBelow(stay) {
        if (!this.collapsed) return;
        if (!stay) this.goto(this.length);
        const input = globalThis.g_virtual_input.$textarea;
        input.dispatchEvent(new InputEvent('beforeinput', { inputType: 'insertLineBreak', cancelable: true, bubbles: true }));
        if (stay && this.focused()) this.action('nav.left');
    }
}
