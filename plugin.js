class Plugin extends AppPlugin {
    onLoad() {
        const classes = document.body.classList;
        const web = !classes.contains('is-desktop-app');
        const mac = web ? navigator.platform.startsWith('Mac') : classes.contains('is-desktop-mac');
        if (!web && !mac && !classes.contains('is-desktop-linux')) return;

        // Thymer rewrites the caret's inline geometry on every paint.
        // Paint over the glyph, not against the panel's compositing layer.
        // With difference blending a black caret leaves every pixel unchanged.
        this.ui.injectCSS(`
            :where(html[data-device="desktop"]) .editor-panel.focused-component .listview-focus .listview-caret-self:not(.caret-inactive) {
                border: none;
                border-radius: 0;
                box-shadow: inset 0 0 0 1px currentColor;
                background: color-mix(in srgb, currentColor 50%, transparent);
                mix-blend-mode: normal;
                animation: none;
                &[data-doom-cursor="bar"] {
                    width: 2px !important;
                    background: currentColor;
                    box-shadow: none;
                }
                &[data-doom-cursor^="hollow"] {
                    background: transparent;
                    box-shadow: inset 0 0 0 2px currentColor;
                }
                &[data-doom-cursor="hollow-end"] {
                    width: var(--doom-glyph-width) !important;
                    translate: var(--doom-glyph-offset);
                }
            }

            :where(html[data-device="desktop"]) .overview-panel .collection-list-group-toggle:focus-visible,
            :where(html[data-device="desktop"]) .panel.focused-component .calendar-day-cell.is-selected-day {
                outline: 2px solid var(--color-primary-500);
                outline-offset: -2px;
            }

            [data-plugin="doom-thymer"][data-doom-avy] {
                --avy-paper: var(--panel-bg-color, var(--color-bg-900));
                --avy-accent: var(--color-primary-500, var(--link-color));
                --avy-ink: light-dark(
                    oklch(from var(--avy-accent) min(l, .36) min(c, .1) h),
                    oklch(from var(--avy-accent) max(l, .86) min(c, .11) h)
                );
                position: fixed;
                inset: 0;
                z-index: 10001;
                pointer-events: none;
                overflow: hidden;
                font: 400 13px/18px var(--font-mono);
                font-variant-ligatures: none;
                text-align: center;

                & > span {
                    position: absolute;
                    color: color-mix(in srgb, var(--avy-ink) 90%, var(--avy-paper));
                    background-color: color-mix(in srgb, var(--avy-accent) 18%, var(--avy-paper));
                    outline: 1px solid color-mix(in srgb, var(--avy-accent) 52%, var(--avy-paper));
                    outline-offset: -1px;
                    border-radius: min(3px, var(--radius-normal));
                    &::first-letter { color: var(--avy-ink); font-weight: 700; }
                    &[data-compact] { border-radius: 1px; outline: none; }
                }
                &[data-narrowed] > span {
                    background-color: var(--avy-ink);
                    color: var(--avy-paper);
                    outline: none;
                    &::first-letter { color: inherit; }
                }
                @media (prefers-reduced-motion: no-preference) {
                    &:not([data-narrowed]) > span {
                        transition: background-color 110ms ease-out, outline-color 110ms ease-out;
                        @starting-style {
                            background-color: color-mix(in srgb, var(--avy-accent) 28%, var(--avy-paper));
                            outline-color: var(--avy-ink);
                        }
                    }
                }
            }
        `);

        // A convertible can change input devices without reloading the plugin.
        // Viewport changes alone must not reset an active editing session.
        this.syncDevice = () => {
            if (web && document.documentElement.dataset.device !== 'desktop') {
                this.stopEditing();
            } else if (!this.editing) {
                this.editing = new EditingSession(this, { web, mac });
            }
        };
        if (web) document.addEventListener('devicedetailschange', this.syncDevice);
        this.syncDevice();
    }

    stopEditing() {
        this.editing?.dispose();
        this.editing = null;
    }

    onUnload() {
        if (this.syncDevice) document.removeEventListener('devicedetailschange', this.syncDevice);
        this.stopEditing();
    }
}

class EditingSession {
    constructor(app, { web, mac }) {
        this.ui = app.ui;
        this.data = app.data;
        this.events = app.events;
        this.workspaceGuid = app.getWorkspaceGuid();
        this.userGuid = app.user.guid;
        this.web = web;
        this.mac = mac;
        this.listeners = new AbortController();
        this.state = { mode: 'NORMAL' };
        this.keys = '';
        this.register = null;
        this.lastEdit = '';
        this.status = this.ui.addStatusBarItem({
            label: this.state.mode, tooltip: 'Toggle Evil editing (Ctrl+Z)', onClick: () => this.toggle(),
        });
        this.toggleCommand = this.ui.addCommandPaletteCommand({
            label: 'Toggle Evil editing', icon: 'ti-keyboard', onSelected: () => this.toggle(),
        });
        this.guide = new PrefixDisplay(this.status);
        this.layoutHistory = { undo: [], redo: [] };
        this.activePanel = this.ui.getActivePanel()?.getId();
        this.focusHandler = this.events.on('panel.focused', ({ panel }) => {
            const next = panel.getId();
            if (next !== this.activePanel) {
                this.reset();
                this.previousPanel = this.activePanel;
                this.activePanel = next;
            }
        });
        this.searchObservers = new Map();
        this.closeHandler = this.events.on('panel.closed', ({ panel }) => this.stopWatchingSearch(panel.getId()));
        this.navigationHandler = this.events.on('panel.navigated', ({ panel }) => {
            if (panel.getId() === this.activePanel) this.reset();
            this.watchPanel(panel);
        });
        const listen = (type, fn) => window.addEventListener(type, fn, {
            capture: true, signal: this.listeners.signal,
        });
        listen('keydown', e => this.keydown(e));
        listen('beforeinput', e => {
            if (e.inputType === 'insertText' && !e.isComposing && (this.commandMode || this.jump) &&
                NoteEditor.focusedView(this, e)) this.consume(e);
        });
        listen('pointerdown', event => {
            if (!this.guide.root?.contains(event.target)) this.cancelPending();
        });
        listen('scroll', event => {
            if (event.target === this.jump?.scroll) this.jump.close();
        });
        listen('resize', () => {
            this.jump?.close();
            this.guide.hide();
        });
        listen('compositionstart', () => this.cancelPending());
        listen('blur', e => {
            if (e.target === window || e.target.id === 'virtualinput-wrapper' ||
                (this.keys && e.target.matches?.(backlinkControls))) this.reset();
        });
        for (const panel of this.ui.getPanels()) this.watchPanel(panel);
    }

    disconnect() {
        if (this.listeners.signal.aborted) return;
        this.listeners.abort();
        this.cancelInput();
        this.events.off(this.focusHandler);
        this.events.off(this.navigationHandler);
        this.events.off(this.closeHandler);
        this.searchObservers.forEach(({ observer }) => observer.disconnect());
        this.searchObservers.clear();
        this.toggleCommand.remove();
    }

    dispose() {
        this.disconnect();
        this.status.remove();
    }

    disable(error) {
        this.disconnect();
        this.status.setLabel('Doom off: incompatible editor');
        this.status.setTooltip(`Update doom-thymer. ${error.message}`);
        console.error('doom-thymer:', error.message);
    }

    prepareEditor(view) {
        if (this.listeners.signal.aborted) return false;
        if (api) return true;
        try {
            api = detectEditor(view);
            return true;
        } catch (error) {
            this.disable(error);
            return false;
        }
    }

    stopWatchingSearch(id) {
        this.searchObservers.get(id)?.observer.disconnect();
        this.searchObservers.delete(id);
    }

    watchPanel(panel) {
        if (this.listeners.signal.aborted) return;
        const body = panel._getPanel()?.getBody()?.getPanelBodyComponent();
        // A newly opened panel may not have a selection until its first paint.
        if (body?.listview?.selection?._range?.first_pos && !this.prepareEditor(body.listview)) return;
        const id = panel.getId();
        const counter = panel.getType() === 'search_panel' && panel.getElement()?.querySelector('.search-panel-results-count');
        if (counter && this.searchObservers.get(id)?.counter === counter) return;
        this.stopWatchingSearch(id);
        if (!counter) return;

        // Results arrive while the query input still owns focus. Thymer reuses
        // the list view, but replaces its virtual document for each result set.
        let previous;
        const foldResults = () => {
            const view = body?.listview;
            const results = view?.container?.container_state;
            if (!results || results === previous || view.universe.workspaceGuid !== this.workspaceGuid) return;
            previous = results;
            if (view.getItems().some(NoteEditor.isResultGroup) && this.prepareEditor(view)) {
                view.action_handler[api.run]('', 'nav.foldContainer', new Event('search-results'));
            }
        };
        const observer = new MutationObserver(foldResults);
        observer.observe(counter, { attributes: true, attributeFilter: ['class'] });
        this.searchObservers.set(id, { counter, observer });
        foldResults();
    }

    cancelPending() {
        // Clicking within a note or composing text must not turn typing into commands.
        if (this.state.mode === 'INSERT') this.setMode('INSERT');
        else this.reset();
    }

    reset() {
        const mode = this.state.mode === 'MARK' ? this.state.returnTo : this.state.mode;
        this.view = null;
        this.setMode(mode === 'EMACS' ? 'EMACS' : 'NORMAL');
    }

    toggle() {
        if (this.listeners.signal.aborted) return;
        const mode = this.state.mode === 'MARK' ? this.state.returnTo : this.state.mode;
        this.setMode(mode === 'EMACS' ? 'NORMAL' : 'EMACS');
    }

    setMode(mode, selection) {
        this.state = { mode, ...selection };
        this.clearCursor();
        if (mode === 'INSERT' || mode === 'VISUAL' || mode === 'LINE' || mode === 'MARK') {
            this.cursor = this.view?.selection?._caret?.$caret;
            if (this.cursor) this.cursor.dataset.doomCursor = mode === 'INSERT' ? 'bar' : 'hollow';
        }
        this.takeLead();
        this.peekSource = null;
        this.jump?.close();
        this.pending('');
    }

    clearCursor() {
        if (!this.cursor) return;
        delete this.cursor.dataset.doomCursor;
        const style = this.cursor.parentElement?.style;
        style?.removeProperty('--doom-glyph-width');
        style?.removeProperty('--doom-glyph-offset');
        this.cursor = null;
    }

    pending(keys, map) {
        this.keys = keys;
        const mode = this.state.mode === 'MARK' ? this.state.returnTo : this.state.mode;
        if (!keys) this.guide.hide();
        else if (!this.jump) {
            map ??= (this.readOnly ? readMaps : orgMaps)[mode === 'LINE' ? 'VISUAL' : mode];
            this.guide.update(keys, map, this.view);
        }
        const label = keys ? `${this.state.mode} ${keys}` : this.state.mode;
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
            ['Alt', 'Shift', 'Control', 'Dead', 'Process', 'AltGraph'].includes(e.key) ||
            e.getModifierState('AltGraph')) return;
        if (this.web && !this.mac) {
            // WebKit can report AltGr symbols as Ctrl+Alt without AltGraph.
            if (e.ctrlKey && e.altKey && e.key.length === 1 && !/^[a-z]$/i.test(e.key)) return;
            // Leave tabs, windows, the address bar and history to the browser.
            if (e.ctrlKey && !e.altKey && /^(?:[lntw1-9]|Tab|PageUp|PageDown)$/i.test(e.key)) return;
            if (e.altKey && !e.ctrlKey && (e.key === 'ArrowLeft' || e.key === 'ArrowRight')) return;
        }
        const inEditor = e.target.id === 'virtualinput-wrapper';
        const component = !inEditor && globalThis.g_focusedComponent;
        const canNavigate = component && e.target === document.activeElement &&
            !document.body.matches('.is-cmdpal-open, .is-modal-open, .is-ac-menu-open');
        const navigation = canNavigate && (e.target === document.body || e.target === component.node ||
            e.target.matches('.id--collection-list-group-toggle'));
        const sidebar = navigation && this.commandMode && component.node?.matches('.sidebar.focused-component') &&
            component.getActiveWorkspaceGuid() === this.workspaceGuid && !component.isCollapsed();
        if (this.jump?.side && (!sidebar || this.jump.side !== component)) this.jump.close();
        const collection = navigation && !sidebar && collectionView(component, this.workspaceGuid);
        if (this.jump?.collection && this.jump.collection !== collection) this.jump.close();
        if (!inEditor && !sidebar && !collection) {
            if (!canNavigate) return;
            if ((e.key === 'Escape' || (e.ctrlKey && (e.key === '[' || e.key === 'g'))) &&
                this.enterResults(component, e.target)) {
                this.consume(e);
                return;
            }
            if (e.target.isContentEditable || e.target.matches('input, textarea, select')) return;
        }
        try {
            const key = editorKey(e, this.mac);
            if (collection) {
                if (this.collectionKey(collection, key, e)) this.consume(e);
                return;
            }
            if (!inEditor) {
                this.dispatching = true;
                if (sidebar ? this.sidebarKey(component, key, e) : this.panelControlKey(component, key, e)) this.consume(e);
                return;
            }
            const focus = NoteEditor.focusedView(this, e);
            if (!focus) return this.cancelPending();
            this.dispatching = true;
            if (this.dispatch(focus, key, e)) this.consume(e);
        } catch (error) {
            // A command may already have edited the note. Do not replay it.
            this.disable(error);
            this.consume(e);
        } finally {
            this.dispatching = false;
        }
    }

    windowKey(key, component) {
        // Let Thymer handle Peek immediately. A following w starts a window command.
        if (component && !this.keys) {
            const previous = this.peekSource;
            this.peekSource = key === ' ' ? component : null;
            if (key === ' ') return false;
            if (previous === component && key === 'w') {
                if (component.dismissRecordPreview) component.dismissRecordPreview();
                else component._()?.dismissNavigationPreview();
                this.pending('SPC w', windowMoves);
                return true;
            }
        }
        const token = emacsKey(key);
        const sequence = this.keys ? `${this.keys} ${token}` : token;
        const command = windowMoves.get(sequence);
        if (command === undefined) {
            if (!windowMoves.has(this.keys)) return false;
            this.pending('');
        } else {
            this.pending(command ? '' : sequence, windowMoves);
            if (command) this.windowCommand(null, command.slice(12));
        }
        return true;
    }

    collectionKey(view, key, event) {
        if (key === 'C-z') {
            if (!event.repeat) this.toggle();
            return true;
        }
        if (!this.commandMode) return false;
        if (this.view) this.reset();
        if (this.jump) {
            this.jump.input(key, event.repeat);
            return true;
        }
        const type = view.options.viewConfig.type;
        const lead = this.takeLead();
        if (lead?.collection === view) {
            const jump = jumps[chordKeys.get(lead.key + key)];
            if (jump && !event.repeat && event.timeStamp - lead.time <= chordDelay) {
                new CollectionJump(this, view, jump).start();
                return true;
            }
            moveCollection(view, lead.key, 1);
        }
        if (!collectionTypes.has(type)) return this.windowKey(key, view);
        const token = emacsKey(key);
        let prefix = this.keys;
        // Preserve native Peek unless the next key completes a leader binding.
        if (this.peekSource === view && collectionMap.has(`SPC ${token}`)) {
            // A fast second key can arrive while Thymer is still resolving
            // the preview URL. Cancel that request even if no panel exists yet.
            if (!view.dismissRecordPreview()) view._()?.dismissNavigationPreview();
            prefix = 'SPC';
        }
        this.peekSource = null;
        if (!prefix && key === ' ') {
            this.peekSource = view;
            return !!event.target.dataset.groupKey;
        }
        if (!prefix && !event.repeat && avyStarts.has(key) && !lead && type !== 'calendar') {
            // Moving even one cell can change the visible page or the Peek
            // target. Resolve the chord before asking Thymer to move.
            const first = this.lead = { collection: view, key, time: event.timeStamp };
            first.timer = setTimeout(() => {
                if (this.lead !== first) return;
                this.takeLead();
                if (view.node.isConnected && document.activeElement === event.target &&
                    !document.body.matches('.is-cmdpal-open, .is-modal-open, .is-ac-menu-open') &&
                    collectionView(globalThis.g_focusedComponent, this.workspaceGuid) === view) {
                    moveCollection(view, key, 1);
                }
            }, chordDelay);
            return true;
        }
        if (/^[1-9]\d*$/.test(prefix + key)) {
            this.pending(String(Math.min(1000, Number(prefix + key))), collectionMap);
            return true;
        }
        const count = Number(prefix);
        const sequence = prefix && !count ? `${prefix} ${token}` : token;
        const command = collectionMap.get(sequence);
        if (command === null) {
            if (!event.repeat) this.pending(sequence, collectionMap);
            return true;
        }
        if (prefix) this.pending('');
        if (sequence === 'g t' || sequence === 'g T') {
            const bar = view.toolbar;
            const views = bar._getSwitcherViews();
            const index = views.findIndex(v => v.id === bar.getViewId());
            if (index >= 0 && views.length > 1) {
                const step = sequence === 'g t' ? 1 : -1;
                bar._navigateToView(views.at((index + step) % views.length).id);
            }
            return true;
        }
        if (jumps[command]) {
            if (type !== 'calendar') new CollectionJump(this, view, jumps[command]).start();
            return true;
        }
        if (groupFolds.has(sequence)) {
            if (view.listGroupField && !event.repeat) foldCollection(view, command);
            return !!view.listGroupField || !!prefix;
        }
        if (command && sequence !== 'g g') {
            if (!event.repeat) this.command({ event }, command);
            return true;
        }
        if (prefix && !count && !command) return true;
        if (key === '/') {
            view.focusCollectionSearch();
            return true;
        }
        if (key === 'o' || (type === 'calendar' && key === 'Enter')) {
            const record = type === 'calendar'
                ? view.getEventsForDay(view.cachedEventsInView ?? [], view.selectedDateStr)[0]?.item
                : view.getSelectedRecord();
            if (record && !event.repeat && !view.commitRecordPreview()) view.openThisPanel(record.guid);
            return true;
        }
        if (key === 'i' && type !== 'calendar') {
            if (!event.repeat && view.getSelectedRecord()) {
                if (type === 'table' && view.focusState.fieldId === view.getOptionsColumnField().id) {
                    const title = view.columnFields.get('title');
                    if (title) view.startFocus(view.focusState.row, title);
                    else return true;
                }
                collectionKeypress(view, type === 'table' ? 'Enter' : 'F2');
            }
            return true;
        }
        return moveCollection(view, sequence, count || 1);
    }

    sidebarKey(side, key, event) {
        if (this.view) this.reset();
        if (this.jump) {
            this.jump.input(key, event.repeat);
            return true;
        }
        if (!this.keys && this.sidebarChord(side, key, event)) return true;
        if (/^[1-9]\d*$/.test(this.keys + key)) {
            this.pending(String(Math.min(1000, Number(this.keys + key))), sidebarMap);
            return true;
        }
        const count = Number(this.keys);
        const token = emacsKey(key);
        const sequence = this.keys && !count ? `${this.keys} ${token}` : token;
        const command = sidebarMap.get(sequence);
        if (command === null) {
            if (!event.repeat) this.pending(sequence, sidebarMap);
            return true;
        }
        const prefix = this.keys;
        if (prefix) this.pending('');
        if (prefix && !count && !command) return true;
        if (jumps[command]) {
            new SidebarJump(this, side, jumps[command]).start();
            return true;
        }
        if (command === 'return to panel') {
            side.focusTargetPanel();
            return true;
        }
        if (groupFolds.has(sequence) || key === 'h' || key === 'l') {
            if (!event.repeat) foldSidebar(side, command ?? key);
            return true;
        }
        if (key === 'Enter') {
            const item = side.focusedItem;
            if (item?.type === 'search') {
                side.cachedMenuItemNodes.get(item.guid)?.click();
                return true;
            }
            if (!item || item.needsConfirm) return false;
            side.focusItem(item, true);
            side.focusTargetPanel();
            return true;
        }
        if (key === 'C-g' || key === 'C-[') {
            side.focusTargetPanel();
            return true;
        }
        return moveSidebar(side, sequence, count || 1);
    }

    sidebarChord(side, key, event) {
        const lead = this.takeLead();
        if (lead?.side === side) {
            const elapsed = event.timeStamp - lead.time;
            const jump = jumps[chordKeys.get(lead.key + key)];
            if (jump && !event.repeat && elapsed >= 0 && elapsed <= chordDelay) {
                const origin = side.cachedItemsInView[lead.guid];
                if (origin && origin !== side.focusedItem) selectSidebarRow(side, origin);
                new SidebarJump(this, side, jump).start();
                return true;
            }
            if (lead.timer && key !== 'Escape' && key !== 'C-g') foldSidebar(side, 'l');
            if (lead.key === key && elapsed <= 200) return false;
        }
        if (event.repeat || !avyStarts.has(key)) return false;
        const first = this.lead = { side, key, time: event.timeStamp, guid: side.focusedItem?.guid };
        // j/k can move immediately and be reversed. Expanding a folder on
        // the first key of lj would change the set of visible destinations.
        if (key === 'l') {
            first.timer = setTimeout(() => {
                if (this.lead !== first) return;
                this.takeLead();
                if (globalThis.g_focusedComponent === side && side.focusedItem?.guid === first.guid) {
                    foldSidebar(side, 'l');
                }
            }, chordDelay);
        }
        return key === 'l' || key === 'w';
    }

    enterResults(component, field) {
        if (!field.matches('.query-input--field') || component.autocomplete) return false;
        const panel = this.ui.getActivePanel();
        if (!panel?.getElement()?.contains(field)) return false;
        const owner = component.parent;
        if (owner?.recordsView?.options?.plugin?.workspaceGuid === this.workspaceGuid) {
            owner.focusResults();
            return true;
        }
        const tasks = owner?.queryInput === component && owner.node.matches('.tasks-view');
        if (!tasks && panel.getType() !== 'search_panel') return false;
        sendNavigationKey(field, 'ArrowDown');
        return document.activeElement !== field;
    }

    panelControlKey(component, key, event) {
        const target = event.target;
        const panel = component._?.();
        if (!panel || panel !== this.ui.getActivePanel()?._getPanel() ||
            panel.getNavigation().workspaceGuid !== this.workspaceGuid) return false;
        const body = panel.getBody().getPanelBodyComponent();
        if (!body) return false;
        // Closing a split can leave the editor selected but its textarea detached.
        if (component === body && body.listview && target === document.body &&
            this.commandMode && !globalThis.g_virtual_input?.view) {
            const view = body.getLastActiveListView?.() ?? body.listview;
            const focus = NoteEditor.focusedView(this, event, view);
            return focus && this.dispatch(focus, key, event);
        }
        const title = component === panel.getBars()?.getHeading()?.getTitle() &&
            component.isFocusingTitle && !component.isEditingTitle;
        const props = component === body.propseditor && !component.focusState.isEditing;
        const toolbar = body.view?.viewClass?.toolbar;
        const tasks = body === component && body.node.matches('.tasks-view');
        const taskRow = tasks && target.closest('.tasks-view-row, .id--toggle-group');
        const buttons = (component === toolbar || tasks) && target.matches('.records-view-toolbar-row button');
        const backlinks = component === body.backrefsFooter && target.matches(backlinkControls) &&
            component.hasFocus() && (!component.referencesCardMenuDropdown || component.referencesCardMenuDropdown.isDestroyed());
        if (!title && !props && !taskRow && !buttons && !backlinks) return false;
        if (body.listview && !this.prepareEditor(body.listview)) return false;
        if (key === 'C-z') {
            if (!event.repeat) this.toggle();
            return true;
        }
        if (!this.commandMode) return false;
        if (this.view) this.reset();
        const cancel = key === 'Escape' || key === 'C-[' || key === 'C-g';
        if (backlinks && this.keys !== 'g' && panelMap.get(key) !== 'better-jumper-jump-backward') {
            const exit = cancel && target.matches('.id--references-toggle');
            if (this.keys || (!exit && key !== 'g' && key !== 'G')) return this.backlinkKey(component, key, event);
        }

        if (taskRow && this.windowKey(key, body)) return true;
        if (taskRow && key === ' ') return false;
        if (props && /^[1-9]\d*$/.test(this.keys + key)) {
            this.pending(String(Math.min(100, Number(this.keys + key))), panelMap);
            return true;
        }
        const prefix = this.keys;
        const token = emacsKey(key);
        const count = Number(prefix);
        const sequence = prefix && !count ? `${prefix} ${token}` : token;
        const command = panelMap.get(sequence);
        if (command === null) {
            if (!event.repeat) this.pending(sequence, panelMap);
            return true;
        }
        if (prefix) this.pending('');
        if (command && sequence !== 'g g') {
            if (!event.repeat) this.command({ event }, command);
            return true;
        }
        if (prefix && !count && !command) return true;

        if (props && component.tableExpanded && key === 'Escape') return false;
        const enterRows = buttons && controlMotions[key] === 'ArrowDown';
        if (cancel || sequence === 'g g' || key === 'G' || enterRows) {
            const end = key === 'G';
            if (taskRow) {
                if (cancel) return false;
                sendNavigationKey(target, end ? 'End' : 'Home');
            } else if (body.listview) {
                if (end || (cancel && backlinks)) body.listview[api.focusLast]();
                else body.listview[api.focusFirst]();
            } else if (toolbar) {
                // focusResults blurs the filter but leaves a toolbar button active.
                if (buttons) target.blur();
                toolbar.focusResults();
                if (!cancel && !enterRows && collectionTypes.has(toolbar.recordsView.options.viewConfig.type)) {
                    moveCollection(toolbar.recordsView, sequence, 1);
                }
            } else if (tasks) body._focusDefaultTarget();
            else return false;
            return true;
        }
        if (key === 'i' && (title || (props && component.hasPropertyRow(component.focusState.fieldId)))) {
            if (!event.repeat) sendNavigationKey(target, 'Enter');
            return true;
        }
        let arrow = controlMotions[key];
        if (!arrow) return false;
        // Skip the query input, or a held k starts typing into the filter.
        if (taskRow && arrow === 'ArrowUp' && taskRow === body.navigationTargets[0] &&
            !body.pagination.currentPageNr) {
            body.node.querySelector('.records-view-switcher-button.is-active')?.focus();
        } else if (props && (arrow === 'Home' || arrow === 'End')) {
            if (arrow === 'Home') component.focusFirstRow();
            else component.focusLastRow();
        } else {
            if (props && component._isTableVisible()) {
                if (arrow === 'ArrowLeft') arrow = 'ArrowUp';
                if (arrow === 'ArrowRight') arrow = 'ArrowDown';
            }
            for (let i = 0; i < (count || 1) && globalThis.g_focusedComponent === component; i++) {
                sendNavigationKey(document.activeElement, arrow, event.repeat);
            }
        }
        return true;
    }

    backlinkKey(footer, key, event) {
        const target = event.target;
        const token = emacsKey(key);
        const sequence = this.keys ? `${this.keys} ${token}` : token;
        if (groupFolds.has(sequence)) {
            if (!event.repeat) {
                const command = groupFolds.get(sequence);
                this.pending(command ? '' : sequence, groupFolds);
                if (command) foldBacklinks(footer, target, command);
            }
            return true;
        }
        if (this.keys) {
            this.pending('');
            return true;
        }
        // Cards handle j/k natively. Only the header needs arrow keys.
        if (target.matches('.id--references-toggle') && (key === 'j' || key === 'k')) {
            sendNavigationKey(target, controlMotions[key], event.repeat);
            return true;
        }
        return false;
    }

    cancelInput() {
        this.clearCursor();
        this.takeLead();
        this.jump?.close();
        this.guide?.hide();
    }

    takeLead() {
        const lead = this.lead;
        if (lead?.timer) clearTimeout(lead.timer);
        this.lead = null;
        return lead;
    }

    releaseLead(lead) {
        const { ed, key } = lead;
        if (!ed.focused() || this.state.mode !== lead.mode || this.keys || ed.view[api.menu]()?.dropdown) return;
        const caret = ed.view.selection[api.caret]();
        if (caret?.list_item !== ed.item || caret[api.column]() !== ed.col) return;
        if (key === 'j' || key === 'k') return NoteEditor.navigate(ed.view, ed.event, key);
        if (NoteEditor.editable(ed.view) && ed.view.selection[api.canEdit]() && ed.item[api.length]() === ed.length) {
            this.normal(ed, key);
        }
    }

    dispatch({ view, readOnly }, key, event) {
        if (this.view !== view || this.readOnly !== readOnly) {
            this.reset();
            this.view = view;
            this.readOnly = readOnly;
        }
        if (this.jump) {
            this.jump.input(key, event.repeat);
            return true;
        }
        if (this.guide.root && (key === 'PageDown' || key === 'PageUp')) {
            this.guide.root.scrollTop += this.guide.root.clientHeight * (key === 'PageUp' ? -1 : 1);
            return true;
        }
        const lead = this.takeLead();
        if (lead) {
            const elapsed = event.timeStamp - lead.time;
            const escape = lead.mode === 'INSERT' && lead.key === 'j' && key === 'j';
            const command = escape ? 'evil-escape' : chordKeys.get(lead.key + key);
            const delay = escape ? 150 : lead.key === key ? 200 : chordDelay;
            if (command && !event.repeat && elapsed >= 0 && elapsed <= delay && lead.ed.view === view &&
                this.completeChord(lead, event, command)) return true;
            if (lead.timer && key !== 'Escape' && key !== 'C-g') {
                this.releaseLead(lead);
                if (!lead.ed.focused()) return true;
            }
            // Two fast identical motions form a pair of their own. Don't reuse
            // the second j of jj as the start of jk when reversing direction.
            if (this.commandMode && !command && lead.key === key && elapsed <= delay) {
                return this.handle(view, key, event);
            }
        }
        const motion = this.commandMode && avyStarts.has(key);
        if (event.repeat || this.keys || this.state.mode === 'MARK' || !chordStarts.has(key)) {
            return this.handle(view, key, event);
        }
        const caret = (motion || this.readOnly) && view.selection[api.caret]();
        const ed = caret && (this.readOnly || NoteEditor.navigable(caret.list_item))
            ? new NoteEditor(view, caret, event, this.readOnly)
            : NoteEditor.atCaret(view, event);
        const mode = this.state.mode;
        if (!ed || (!this.commandMode && !ed.collapsed)) return this.handle(view, key, event);
        const first = { key, time: event.timeStamp, ed, mode, head: this.state.head };
        // A first motion normally runs immediately. At a section boundary it
        // can hand focus to the title or backlinks before the chord completes.
        const leavesEditor = mode === 'NORMAL' && !view.editorPanel.focusSearchResult &&
            ((key === 'k' && view.editorPanel.propseditor && ed.item === view[api.first]()) ||
             (key === 'j' && view.editorPanel.backrefsFooter && ed.item === view[api.last]()));
        if (leavesEditor || (mode === 'NORMAL' && key === 'D') || (first.head && key === 'd')) {
            this.lead = first;
            first.timer = setTimeout(() => {
                if (this.lead === first) this.releaseLead(this.takeLead());
            }, key === 'D' ? 200 : chordDelay);
            return true;
        }
        const handled = this.handle(view, key, event);
        if (this.state.mode === mode && this.view === view && !this.jump && (!motion || !this.keys) &&
            (this.commandMode || !handled)) this.lead = first;
        return handled;
    }

    completeChord(lead, event, command) {
        const { view, item, col } = lead.ed;
        const jump = this.commandMode && jumps[command];
        if (jump ? !NoteEditor.navigable(item) : !this.readOnly && !NoteEditor.writable(item)) return false;
        // A read-only page never inserted the first letter of a chord.
        if (!this.readOnly && (lead.mode === 'INSERT' || lead.mode === 'EMACS')) {
            const ed = NoteEditor.atCaret(view, event);
            if (!ed?.collapsed || item !== ed.item || ed.col !== col + 1 ||
                !ed.eraseChordKey(col, lead.key, command === 'evil-escape')) return false;
        } else if (lead.head) {
            this.state.head = lead.head;
            lead.ed.visual(this.state);
        } else if (!lead.timer) {
            lead.ed.goto(col);
        }
        this.pending('');
        if (command === 'evil-escape') this.setMode('NORMAL');
        else if (command === 'prefix') this.pending(',,');
        else {
            const ed = jump || this.readOnly ? lead.ed : NoteEditor.atCaret(view, event);
            if (ed) this.command(ed, command);
        }
        return true;
    }

    async otherBuffer() {
        const current = this.ui.getActivePanel();
        const panels = this.ui.getPanels().filter(p => !p.isSidebar());
        const index = panels.findIndex(p => p.getId() === current?.getId());
        if (index < 0) return;
        let target = panels[(index + 1) % panels.length];
        if (panels.length === 1) {
            target = await this.ui.createPanel({ afterPanel: current });
            if (!target || this.listeners.signal.aborted) return;
            target.navigateTo(current.getNavigation());
        }
        this.ui.setActivePanel(target);
        desktopAction('launch_cmdpal_jump');
    }

    swap(ed, target) {
        const active = this.ui.getActivePanel();
        if (!active || active.getId() === target.getId()) return;
        this.layout(ed, { type: 'swap', left: active.getId(), right: target.getId() });
    }

    // Reapply reversible layout operations, not old document snapshots. A
    // panel created or closed since the action invalidates its history.
    layout(ed, operation) {
        const panels = this.ui.getPanels().filter(p => !p.isSidebar());
        const ids = panels.map(p => p.getId()).join(':');
        const history = this.layoutHistory;
        if (ids !== history.ids) {
            history.ids = ids;
            history.undo.length = history.redo.length = 0;
        }
        const undo = operation === 'undo', redo = operation === 'redo';
        const action = undo ? history.undo.pop() : redo ? history.redo.pop() : operation;
        if (!action) return;
        let inverse = action;
        if (action.type === 'swap') {
            const left = panels.find(p => p.getId() === action.left);
            const right = panels.find(p => p.getId() === action.right);
            const a = left.getNavigation(), b = right.getNavigation();
            left.navigateTo(b);
            right.navigateTo(a);
        } else if (action.type === 'balance') {
            const grid = ed.panelGrid();
            if (!grid || panels.length < 2) return;
            inverse = { type: 'balance', widths: grid.getPanelGridWidths() };
            if (action.widths) grid.setGridTemplateColumnsWidths(action.widths);
            else grid.resetWidths();
            grid.autoSaveLayoutSession();
        } else if (action.type === 'focus') {
            ed.view.editorPanel._().toggleFocusMode();
        }
        if (!undo && !redo) history.redo.length = 0;
        const stack = undo ? history.redo : history.undo;
        stack.push(inverse);
        if (stack.length > 32) stack.shift();
    }

    // Only intercept keys with a different meaning in a reader. Everything
    // else, including incomplete prefixes, belongs to the regular keymap.
    readerKey(ed, key, event) {
        const search = ed.view.editorPanel.focusSearchResult && ed.view.editorPanel;
        const token = emacsKey(key);
        if (search && !this.keys) {
            const peek = this.peekSource === search;
            this.peekSource = null;
            if (peek && orgMaps.NORMAL.has(`SPC ${token}`)) {
                search._()?.dismissNavigationPreview();
                this.pending('SPC');
                return;
            }
            if (key === ' ') {
                this.peekSource = search;
                return false;
            }
            if (key === 'Enter') return false;
        }
        const sequence = this.keys ? `${this.keys} ${token}` : token;
        if (groupFolds.has(sequence)) {
            const group = search && NoteEditor.resultGroup(ed.item);
            if (group || NoteEditor.foldedBlock(ed.item)) {
                if (event.repeat) return true;
                const command = groupFolds.get(sequence);
                this.pending(command ? '' : sequence, groupFolds);
                if (command) ed.foldGroup(group, command);
                return true;
            }
        }
        if (this.keys && !/^\d+$/.test(this.keys)) return;
        const count = Number(this.keys) || 1;
        switch (key) {
            case 'n': case 'C-n': ed.browseRows(count); break;
            case 'N': case 'C-p': ed.browseRows(-count); break;
            case 'C-d': case 'C-u':
                ed.browseRows(ed.pageLines(0.5) * (key === 'C-d' ? 1 : -1)); break;
            case 'C-f': case 'C-v': case 'C-b': case 'M-v':
                ed.browseRows(ed.pageLines(1) * (key === 'C-b' || key === 'M-v' ? -1 : 1)); break;
            case 'Enter':
                if (!NoteEditor.foldedBlock(ed.item)) return;
                if (!event.repeat) ed.fold('unfold');
                break;
            case '/': case 'i':
                if (search) search.focusQueryInput();
                else if (key === '/') desktopAction('search_panel', event);
                break;
            default: return;
        }
        if (this.keys) this.pending('');
        return true;
    }

    handle(view, key, e) {
        const { mode } = this.state;
        if (mode === 'NORMAL' && !this.keys) {
            // Panel history works even when the destination has no editable line.
            const command = orgMaps.NORMAL.get(key);
            if (command === 'better-jumper-jump-backward') {
                if (!e.repeat) this.command({ event: e }, command);
                return true;
            }
            if (key === 'Enter' && !e.shiftKey && !view.editorPanel.focusSearchResult &&
                view.selection.isCollapsed() && NoteEditor.followLink(view, e.repeat)) return true;
        }
        const insert = mode === 'INSERT' || mode === 'EMACS';
        if (key === 'C-z') {
            if (!e.repeat) this.toggle();
            return true;
        }
        // A reference owns its row, not the text displayed from its source.
        // Keep line operators and undo/redo usable when deletion lands on one.
        const sequence = !this.keys && key === '.' ? this.lastEdit : this.keys + key;
        const allowReference = mode === 'NORMAL' && (sequence === 'u' || sequence === 'C-r' ||
            /^(?:[1-9]\d*)?(?:([dy])(?:[1-9]\d*)?\1?)?$/.test(sequence));
        let ed = this.readOnly ? null : NoteEditor.atCaret(view, e, allowReference);
        if (!ed) {
            const caret = view.selection[api.caret]();
            if (this.readOnly && !caret) return false;
            // A reference or divider in a writable note has no editable text either.
            if (this.readOnly || (mode === 'NORMAL' && (NoteEditor.onLink(caret) ||
                (caret && !caret.list_item[api.hasText]() && key !== 'i')))) {
                ed = new NoteEditor(view, caret, e, true);
            }
        }
        if (this.keys && (key === 'C-g' || key === 'Escape' || key === 'C-[')) {
            this.pending('');
            return true;
        }
        if (key === 'Escape' || key === 'C-[' || key === 'C-g') {
            if (key === 'Escape' && mode === 'EMACS') return false;
            if (key === 'Escape' && mode === 'NORMAL' && view.editorPanel.focusSearchResult && ed?.collapsed) {
                this.peekSource = null;
                return false;
            }
            if (ed && !ed.collapsed) ed.collapse();
            else if (ed && mode === 'INSERT' && key !== 'C-g') ed.goto(ed.col - 1);
            const base = mode === 'MARK' ? this.state.returnTo : mode;
            this.setMode(base === 'EMACS' ? 'EMACS' : mode === 'MARK' ? base : 'NORMAL');
            return true;
        }
        if (!ed) {
            if (this.commandMode && this.windowKey(key)) return true;
            // A caret between spans still belongs to the note.
            if (!this.commandMode || e.ctrlKey || e.altKey || key.length !== 1) {
                this.cancelPending();
                return false;
            }
            this.setMode(key === 'i' ? 'INSERT' : 'NORMAL');
            if (key === 'j' || key === 'k') NoteEditor.navigate(view, e, key);
            return true;
        }
        if (ed.readOnly && mode === 'NORMAL') {
            const handled = this.readerKey(ed, key, e);
            if (handled !== undefined) return handled;
        }
        const base = mode === 'MARK' ? this.state.returnTo : mode;
        const map = orgMaps[base === 'LINE' ? 'VISUAL' : base];
        const token = emacsKey(key);
        const seq = this.keys ? `${this.keys} ${token}` : token;
        if (this.keys === 'M-o') {
            if ((ed.readOnly && key === ';') || !ed.outline(key)) this.pending('');
            return true;
        }
        if (this.keys.startsWith('Embrace')) return this.embrace(ed, key);
        if (/^[sS].?$/.test(this.keys) && key.length === 1) {
            if (this.keys.length === 1) this.pending(this.keys + key);
            else {
                this.snipe = { text: this.keys.slice(1) + key, reverse: this.keys[0] === 'S' };
                this.pending('');
                ed.find(this.snipe.text, this.snipe.reverse);
            }
            return true;
        }
        // Org shifts and multiedit have no safe single-caret equivalent. In
        // particular, do not fall through to kill-line, kill-word or scheduling.
        if (!this.keys && ((mode !== 'EMACS' && /^C-S-[hjkl]$/.test(key)) ||
            (this.commandMode && key === 'M-d'))) return true;
        if (map.has(seq)) {
            const command = map.get(seq);
            if (!command) {
                this.pending(seq);
                return seq !== 'C-c' || ed.collapsed;
            }
            this.pending('');
            if (!e.repeat || !once.has(command)) this.command(ed, command);
            return true;
        }
        if (this.keys && map.has(this.keys) && !['g', 'z'].includes(this.keys)) {
            this.pending('');
            return true;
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
        if (key === 'C-o' && mode === 'INSERT') {
            this.pending('C-o');
            return true;
        }
        if (this.keys === 'C-o') {
            this.pending('');
            if (key.length === 1) this.normal(ed, key);
            this.pending('');
            return true;
        }
        const move = emacsMotions[key];
        if (move && (mode === 'MARK' || !key.startsWith('Arrow'))) {
            const action = mode === 'MARK' ? 'select' + move : move[0].toLowerCase() + move.slice(1);
            ed.action('nav.' + action);
            return true;
        }
        if (key === 'C-s') {
            desktopAction('search_panel', e);
            return true;
        }
        if (key === 'M-w' || key === 'C-w' || key === 'M-d' || key === 'C-k' ||
            key === 'C-S-k' || key === 'C-backspace' || key === 'C-delete' || key === 'C-S-backspace') {
            if (ed.readOnly && key !== 'M-w') return true;
            if (ed.collapsed) {
                if (key === 'C-w') ed.wordRange(-1);
                if (key === 'M-d' || key === 'C-delete') ed.wordRange(1);
                if (key === 'C-backspace') ed.span(-ed.col, 0);
                if (key === 'C-k' || key === 'C-S-k' || key === 'C-S-backspace') ed.toEnd();
            }
            this.edit(ed, key === 'M-w' ? 'y' : 'd');
            this.finishRegion();
            return true;
        }
        if (!ed.readOnly && key === 'C-y' && this.register) {
            ed.paste(this.register, 'caret');
            return true;
        }
        if (key === 'C-o') {
            if (!ed.readOnly) ed.openBelow(true);
            return true;
        }
        if (insert || mode === 'MARK') {
            if (mode === 'MARK') this.setMode(this.state.returnTo);
            if (!ed.readOnly && key === 'C-d') {
                if (ed.collapsed) ed.span(0, 1);
                ed.apply('d');
                return true;
            }
            return false;
        }
        if (key === 'C-r') {
            if (!ed.readOnly) desktopAction('redo', e);
            return true;
        }
        if (key === 'C-d' || key === 'C-u') {
            ed.scroll(key === 'C-d' ? 0.5 : -0.5);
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

    finishRegion() {
        if (this.state.mode === 'MARK') this.setMode(this.state.returnTo);
        else if (this.commandMode) this.setMode('NORMAL');
    }

    command(ed, name) {
        if (ed.readOnly && writesPage(name)) return;
        if (jumps[name]) return new EditorJump(this, ed, jumps[name]).start();
        if (name === 'evil-window-exchange') return this.windowCommand(ed, 'exchange');
        const action = editorActions[name];
        if (action) return ed.action(action);
        if (name.startsWith('org-roam-dailies-')) return this.daily(ed, name.split('-').at(-1), name);
        if (name.startsWith('evil-window-')) return this.windowCommand(ed, name.slice(12));
        switch (name) {
            case 'winner-undo': return this.layout(ed, 'undo');
            case 'winner-redo': return this.layout(ed, 'redo');
            case 'balance-windows': return this.layout(ed, { type: 'balance' });
            case 'switch-to-buffer-other-window': return this.otherBuffer();
            case 'crux-switch-to-previous-buffer': return this.windowCommand(ed, 'back');
            case 'tab-bar-switch-to-prev-tab': return this.windowCommand(ed, 'prev');
            case 'evil-tab-next': return this.windowCommand(ed, 'next');
            case 'evil-backward-section-begin': case 'evil-forward-section-begin': {
                const step = name === 'evil-backward-section-begin' ? -1 : 1;
                let { item, row = 0 } = this.state.head;
                while ((item = item[step < 0 ? api.previous : api.next])) {
                    row += step;
                    if (item.state.type !== 'heading' || !NoteEditor.navigable(item)) continue;
                    this.state.head = { item, row, col: 0 };
                    ed.visual(this.state);
                    break;
                }
                return;
            }
            case 'helm-M-x': return desktopAction('launch_cmdpal', ed.event);
            case 'ivy-switch-buffer':
            case 'org-iswitchb': case 'helm-buffers-list': case '+helm/workspace-mini':
            case 'helm-find-files': case '+helm/projectile-find-file': case '+default/find-in-notes':
            case 'org-roam-node-find': return desktopAction('launch_cmdpal_jump', ed.event);
            case 'org-capture': case 'org-roam-capture':
                if (ed.collapsed) desktopAction('panel.link_to_new_page', ed.event);
                return;
            case 'thymer/promote-selection':
                if (!ed.promoteSelection()) {
                    this.ui.addToaster({ title: 'Select text within one line', autoDestroyTime: 2500 });
                }
                return;
            case 'org-roam-node-insert': return ed.menu('link_to');
            case 'org-roam-buffer-toggle': return ed.backlinks();
            case 'org-todo': return ed.menu('flag');
            case 'org-schedule': return ed.menu(ed.item.state.type === 'task' ? 'schedule' : 'datetime');
            case 'org-deadline': case 'org-time-stamp': return ed.menu('datetime');
            case 'org-toggle-heading': return ed.toggleType('heading');
            case 'org-toggle-item': return ed.toggleType('ulist');
            case 'mark-whole-buffer': {
                const items = ed.item.parent_container.getItems();
                const first = items.find(NoteEditor.navigable), last = items.findLast(NoteEditor.navigable);
                if (first && last) ed.select(first[api.position](0), last[api.position](-1));
                return;
            }
            case 'org-agenda': case 'org-todo-list':
                return this.ui.getActivePanel().navigateTo({
                    type: 'search_panel', rootId: null, subId: null, workspaceGuid: this.workspaceGuid,
                    state: { searchQuery: '@task' },
                });
            case '+default/search-project': case '+default/search-buffer': case 'swiper':
                return desktopAction('search_panel', ed.event);
            case 'crux-visit-term-buffer': return desktopAction('inlineTerminal', ed.event);
            case 'crux-rename-file-and-buffer': return desktopAction('panel.rename_inline', ed.event);
            case 'crux-other-window-or-switch-buffer':
                return this.windowCommand(ed, this.ui.getPanels().length > 1 ? 'next' : 'back');
            case 'split-window-right': case 'split-window-below': return this.windowCommand(ed, 'vsplit');
            case 'ace-window': return this.windowCommand(ed, 'next');
            case 'doom/window-enlargen': return this.layout(ed, { type: 'focus' });
            case 'kill-current-buffer': case '+workspace/close-window-or-workspace': case 'evil-quit':
                return this.windowCommand(ed, 'close');
            case 'previous-buffer': case 'better-jumper-jump-backward': case 'evil-switch-to-windows-last-buffer':
                return this.windowCommand(ed, 'back');
            case 'next-buffer': return this.windowCommand(ed, 'forward');
            case '+workspace/other': case '+workspace/switch-left': case '+workspace:switch-previous':
                return desktopAction('workspace_switch_previous', ed.event);
            case '+workspace/switch-right': case '+workspace:switch-next':
                return desktopAction('workspace_switch_next', ed.event);
            case 'org-cycle': case 'origami-toggle-node': return ed.fold('toggle');
            case '+org/close-fold': return ed.fold('fold');
            case '+org/open-fold': return ed.fold('unfold');
            case 'org-kill-note-or-show-branches': return ed.outline('k');
            case 'org-fold-reveal': return ed.fold('unfold', 'descendants');
            case 'hydra-outline/body': return this.pending('M-o');
            case 'org-previous-visible-heading': return ed.outline('p');
            case 'org-next-visible-heading': return ed.outline('n');
            case 'org-up-element': case 'org-up-heading': return ed.outline('u');
            case 'org-down-element': return ed.goItem(ed.item.firstChild());
            case 'org-forward-heading-same-level': return ed.outline('f');
            case 'org-backward-heading-same-level': return ed.outline('b');
            case 'org-forward-element': return ed.goItem(ed.item[api.next]);
            case 'org-backward-element': return ed.goItem(ed.item[api.previous]);
            case 'org-narrow-to-subtree': return desktopAction('panel.zoom_in', ed.event);
            case 'bh/widen': return desktopAction('panel.zoom_out', ed.event);
            case 'org-ctrl-c-ctrl-c':
                if (ed.item.state.type === 'task') ed.action('editor.toggleCheckbox');
                return;
            case 'crux-smart-open-line': case '+org/insert-item-below': case '+org/shift-return':
            case 'org-meta-return': return ed.openBelow(false);
            case 'crux-duplicate-current-line-or-region':
                if (ed.collapsed) ed.action('editor.duplicateLine');
                else ed.transform('duplicate');
                return this.finishRegion();
            case 'crux-upcase-region': case 'evil-upcase': ed.transform('upper'); return this.finishRegion();
            case 'crux-downcase-region': case 'evil-downcase': ed.transform('lower'); return this.finishRegion();
            case 'crux-capitalize-region': ed.transform('capitalize'); return this.finishRegion();
            case 'er/mark-symbol':
                if (ed.symbol() && this.state.mode !== 'MARK') {
                    this.setMode('MARK', { returnTo: this.commandMode ? 'NORMAL' : this.state.mode });
                }
                return;
            case 'embrace-commander': return this.pending('Embrace');
            case 'evil-surround-region': return this.pending('Embrace a');
            case 'kill-region': this.edit(ed, 'd'); return this.finishRegion();
            case 'evil-delete-back-to-indentation':
                if (ed.collapsed && ed.col > ed.indent()) ed.span(ed.indent() - ed.col, 0);
                this.edit(ed, 'd');
                return;
            case 'evil-copy-from-above': return ed.copyAbove();
            case 'evil-scroll-line-up': case 'evil-scroll-line-down': case 'recenter-top-bottom':
                return ed.scrollLine(name);
            case 'evil-snipe-s': case 'evil-snipe-S': return this.pending(name.at(-1));
            case 'evil-snipe-repeat': case 'evil-snipe-repeat-reverse':
                if (this.snipe) ed.find(this.snipe.text, this.snipe.reverse !== name.endsWith('-reverse'));
                return;
        }
    }

    windowCommand(ed, action) {
        if (action === 'back' || action === 'forward') return desktopAction('panel.history_' + action, ed.event);
        if (action === 'vsplit' || action === 'split') return desktopAction('panel.split', ed.event);
        const panels = this.ui.getPanels().filter(p => !p.isSidebar());
        const active = this.ui.getActivePanel()?.getId();
        const index = panels.findIndex(p => p.getId() === active);
        if (index < 0 || (panels.length < 2 && action !== 'left')) return;
        if (action === 'exchange') return this.swap(ed, panels[(index + 1) % panels.length]);
        const current = panels[index];
        if (action === 'close') return this.ui.closePanel(current);
        let target;
        if (action === 'mru') target = panels.find(p => p.getId() === this.previousPanel);
        else if (action === 'next' || action === 'prev') {
            target = panels[(index + (action === 'next' ? 1 : -1) + panels.length) % panels.length];
        } else if (action === 'top-left') target = panels[0];
        else if (action === 'bottom-right') target = panels.at(-1);
        else {
            // getElement() measures scrolling content, not the pane. A long note
            // can put its center far below the center of a neighboring table.
            const rect = current._getPanel().node.getBoundingClientRect();
            let nearest = Infinity;
            for (const p of panels) {
                if (p === current) continue;
                const box = p._getPanel().node.getBoundingClientRect();
                if (!box.width || !box.height) continue;
                // Panel edges can overlap during a split/focus animation.
                const dx = box.left + box.width / 2 - rect.left - rect.width / 2;
                const dy = box.top + box.height / 2 - rect.top - rect.height / 2;
                const direction = Math.abs(dx) > Math.abs(dy)
                    ? (dx < 0 ? 'left' : 'right') : (dy < 0 ? 'up' : 'down');
                const distance = dx * dx + dy * dy;
                if (direction === action && distance > 0 && distance < nearest) {
                    target = p;
                    nearest = distance;
                }
            }
        }
        if (target) this.ui.setActivePanel(target);
        // The sidebar is a focusable component, not a panel. Thymer keeps
        // the editor as its return target, even in a single-panel layout.
        else if (action === 'left') desktopAction('focus_sidebar', ed?.event);
    }

    daily(ed, day, command) {
        const panel = this.ui.getActivePanel();
        if (day === 'date') {
            const calendar = panel.getElement()?.querySelector('[data-action=\"plugin.journal_open_calendar\"]');
            if (calendar) calendar.click();
            else desktopAction('launch_cmdpal_jump', ed.event);
            return;
        }
        const user = this.data.getActiveUsers().find(u => u.guid === this.userGuid);
        if (!user) return;
        const date = new Date();
        if (day === 'note') {
            const current = panel.getActiveRecord()?.getJournalDetails();
            if (current) date.setTime(current.date.getTime());
            date.setDate(date.getDate() + (command.includes('previous') ? -1 : 1));
        } else if (day !== 'today') date.setDate(date.getDate() + (day === 'tomorrow' ? 1 : -1));
        panel.navigateToJournal(user, new DateTime(date));
    }

    embrace(ed, key) {
        const pending = this.keys.slice('Embrace'.length).trim();
        this.pending('');
        if (key.length !== 1) return true;
        if (!pending) {
            if ('acd'.includes(key)) this.pending(`Embrace ${key}`);
            return true;
        }
        if (pending === 'a' && ed.collapsed) {
            if (key === 'w' || key === 's') {
                if (key === 's') ed.symbol();
                else ed.object(false);
                if (!ed.collapsed) this.pending('Embrace a');
            }
        } else if (pending === 'c' && pairs[key]) this.pending(`Embrace c${key}`);
        else {
            if (pending === 'a' && pairs[key]) ed.transform('wrap', pairs[key]);
            if (pending === 'd' && pairs[key]) ed.changePair(pairs[key], ['', '']);
            if (pending.startsWith('c') && pairs[key]) ed.changePair(pairs[pending[1]], pairs[key]);
            this.finishRegion();
        }
        return true;
    }

    edit(ed, op) {
        const clip = ed.apply(op);
        if (clip) this.register = clip;
        return !!clip;
    }

    normal(ed, keys) {
        if (this.keys) this.pending('');
        const visual = this.state.mode === 'VISUAL' || this.state.mode === 'LINE';
        if (visual && ['d', 'x', 'c', 'y'].includes(keys)) {
            if (ed.readOnly && keys !== 'y') return;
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
            if (visual || !ed.collapsed || (ed.readOnly && op !== 'y')) return;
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
        // Resolve motions and copies before any command that could change the page.
        switch (motion) {
            case 'gg': case 'G':
                if (ed.readOnly) ed.browseRows(0, times ? count : motion === 'G' ? Infinity : 1);
                else ed.buffer(motion === 'G', times && count);
                return;
            case 'za': return ed.fold('toggle');
            case 'zM': return ed.action('nav.foldContainer');
            case 'zR': return ed.action('nav.unfoldContainer');
            case 'j': case 'k': return ed.browseRows(motion === 'j' ? count : -count);
            case 'Y': return this.normal(ed, 'y$');
        }
        if (ed.readOnly) return ed.motion(motion, count, false);
        switch (motion) {
            case 'i': case 'a': case 'I': case 'A': case 'o': case 'O':
                if (motion === 'a') ed.goto(ed.col + 1);
                if (motion === 'I') ed.goto(ed.indent());
                if (motion === 'A') ed.goto(ed.length);
                if (motion === 'o') ed.openBelow(false);
                if (motion === 'O') ed.action('editor.insertLineAbove');
                this.setMode('INSERT');
                break;
            case 'u': desktopAction('undo', ed.event); break;
            case 'p': case 'P': if (this.register) ed.paste(this.register, motion); break;
            case '.': if (this.lastEdit) this.normal(ed, this.lastEdit); break;
            case 'D': case 'C': this.normal(ed, motion === 'D' ? 'd$' : 'c$'); break;
            case 'x': case 'X':
                if (!ed.collapsed) return;
                if (motion === 'X') ed.span(-count, 0);
                else ed.span(0, count);
                if (this.edit(ed, 'd')) this.lastEdit = keys;
                break;
            default:
                if (/^r.$/u.test(motion)) ed.replace(motion.slice(1));
                else ed.motion(motion, count, false);
        }
    }
}

// Route the same actions Thymer uses for shortcuts. Their physical bindings
// differ by platform and can be changed in the user's keyboard settings.
function desktopAction(name, event) {
    for (let component = globalThis.g_focusedComponent; component; component = component.parent) {
        if (component.onAction(name, event) || component.isEmbeddedOperationWindow?.() === false) return;
    }
}

function editorKey(event, mac) {
    const { ctrlKey, altKey, shiftKey, code } = event;
    let key = event.key;
    // macOS reports Option+B as ∫ and Option+F as ƒ. Leave Command, dead
    // keys and composition to the OS in the keydown guard.
    if (mac && altKey) {
        if (/^Key[A-Z]$/.test(code)) key = code.slice(3);
        else if (code === 'Space') key = ' ';
        else if (shiftKey && code === 'Comma') key = '<';
        else if (shiftKey && code === 'Period') key = '>';
    }
    const modified = ctrlKey || altKey;
    return (ctrlKey ? 'C-' : '') + (altKey ? 'M-' : '') +
        (shiftKey && (key.length > 1 || modified) ? 'S-' : '') + (modified ? key.toLowerCase() : key);
}

// Emacs key-chord matches both orders. jj belongs to evil-escape, not key-chord.
const chordDelay = 100;
const chordBindings = {
    "jw": "avy-goto-word-1", "jl": "avy-goto-line", "jk": "avy-goto-char",
    "ji": "org-roam-node-insert", "jr": "org-roam-buffer-toggle",
    "DD": "winner-redo", "JJ": "crux-switch-to-previous-buffer",
    "bf": "helm-buffers-list", "bg": "switch-to-buffer-other-window", "BB": "ivy-switch-buffer",
    "fj": "doom/window-enlargen", "dj": "balance-windows", ",,": "prefix"
};
const chordKeys = new Map();
const avyStarts = new Set();
for (const [pair, command] of Object.entries(chordBindings)) {
    chordKeys.set(pair, command);
    chordKeys.set(pair[1] + pair[0], command);
    if (command.startsWith('avy-')) {
        avyStarts.add(pair[0]);
        avyStarts.add(pair[1]);
    }
}
const chordStarts = new Set(Object.keys(chordBindings).join(''));

function jumpTargets(view, kind, query = '') {
    const targets = [];
    if (!editorFocused(view) || (kind === 'char' && !query)) return targets;
    const scroll = view.$scroll_container;
    const items = view.selection[api.caret]()?.list_item?.parent_container?.getItems();
    if (!scroll?.isConnected || !items?.length) return targets;
    const viewport = scroll.getBoundingClientRect();
    const visibility = { visibilityProperty: true, opacityProperty: true, contentVisibilityAuto: true };
    const text = query.normalize();
    const ignoreCase = text === text.toLowerCase();

    function add(item, col) {
        // Consume whole editor graphemes, even when the query spans several formatted runs.
        let end = col;
        for (let offset = 0; offset < text.length;) {
            const grapheme = item[api.grapheme](end++);
            if (!grapheme) return;
            const part = ignoreCase ? grapheme.toLowerCase().normalize() : grapheme.normalize();
            if (!text.startsWith(part, offset)) return;
            offset += part.length;
        }
        let rect;
        for (let i = col; i === col || i < end; i++) {
            const position = item[api.position](i);
            const node = position.linespan?.$node;
            if (!node || !item.$line.contains(node) || !node.checkVisibility(visibility)) return;
            let box = position.getBoundingClientRect();
            if (kind === 'line' && !box.width && !item[api.length]()) {
                const row = item.$line.getBoundingClientRect();
                box = new DOMRect(row.left, row.top, 1, row.height);
            }
            if (!box.width || !box.height || box.left < viewport.left || box.right > viewport.right ||
                box.top < viewport.top || box.bottom > viewport.bottom) return;
            rect ??= box;
        }
        targets.push({ item, col, rect });
    }

    function collect(item) {
        if (kind === 'line' || kind === 'heading') {
            if (kind === 'line' || item.state.type === 'heading') add(item, 0);
            return;
        }
        const length = item[api.length]();
        if (kind === 'char') {
            for (let col = 0; col < length; col++) add(item, col);
            return;
        }
        let inWord = false;
        for (let col = 0; col <= length; col++) {
            const word = col < length && NoteEditor.kind(item, col) === 'word';
            if (word && !inWord && kind === 'word') add(item, col);
            if (!word && inWord && kind === 'end') add(item, col - 1);
            inWord = word;
        }
    }

    // Search in document order. Folded and unmounted rows cannot bound either half.
    function visit(first, last) {
        if (first >= last) return;
        const mid = (first + last) >>> 1;
        for (let i = mid; i < last; i++) {
            const item = items[i], line = item.$line;
            if (!line?.isConnected || !scroll.contains(line) || !NoteEditor.navigable(item) ||
                !item.linespans.length) continue;
            const bounds = line.getBoundingClientRect();
            if (!bounds.height) continue;
            if (bounds.bottom > viewport.top) visit(first, mid);
            if (bounds.top < viewport.bottom) {
                if (bounds.bottom > viewport.top) collect(item);
                visit(i + 1, last);
            }
            return;
        }
        visit(first, mid);
    }

    visit(0, items.length);
    return targets;
}

const jumps = {
    'avy-goto-line': ['line'], 'avy-goto-word-1': ['word', 1], 'avy-goto-char': ['char', 1],
    'evil-avy-goto-char-2': ['char', 2], 'evil-avy-goto-char-timer': ['char', 'timer'],
    'evilem-motion-next-line': ['line', 0, 1], 'evilem-motion-previous-line': ['line', 0, -1],
    'evilem-motion-forward-word-begin': ['word', 0, 1], 'evilem-motion-backward-word-begin': ['word', 0, -1],
    'evilem-motion-forward-word-end': ['end', 0, 1], '+org/goto-visible': ['heading'],
    'evilem-motion-find-char': ['char', 1, 1], 'evilem-motion-find-char-backward': ['char', 1, -1],
    'evilem-motion-find-char-to': ['char', 1, 1, -1], 'evilem-motion-find-char-to-backward': ['char', 1, -1, 1],
};

class Jump {
    constructor(plugin, scroll, [kind, length = 0, direction = 0, offset = 0]) {
        this.plugin = plugin;
        this.scroll = scroll;
        this.kind = kind;
        this.length = length;
        this.direction = direction;
        this.offset = offset;
        this.query = '';
        this.prefix = '';
    }

    start() {
        this.plugin.pending('');
        this.plugin.jump = this;
        if (!this.length) return this.search();
        this.prompt();
    }

    prompt() {
        const what = this.kind === 'word' ? 'word' : this.length === 1 ? 'character' : 'text';
        this.plugin.pending(`Avy ${what}: ${this.query}`);
    }

    close() {
        clearTimeout(this.timer);
        cancelAnimationFrame(this.frame);
        this.hints?.root.remove();
        this.plugin.jump = null;
        this.plugin.pending('');
    }

    input(key, repeat) {
        if (repeat) return;
        if (key === 'Escape' || key === 'C-g' || key === 'C-[') return this.close();
        if (this.frame) return;
        if (this.targets) {
            if (key === 'Backspace' && this.prefix) this.prefix = this.prefix.slice(0, -1);
            else this.prefix += key;
            return this.render();
        }
        if (key === 'Backspace') this.query = Array.from(this.query).slice(0, -1).join('');
        else if (key === 'Enter' && this.query) return this.search();
        else if (Array.from(key).length === 1) this.query += key;
        else return this.close();
        if (Array.from(this.query).length === this.length) return this.search();
        this.prompt();
        clearTimeout(this.timer);
        if (this.length === 'timer' && this.query) this.timer = setTimeout(() => this.search(), 500);
    }

    choose(targets, viewport = this.scroll, gutter = this.kind === 'line') {
        if (!targets.length) return this.close();
        this.plugin.pending('Avy');
        const alphabet = 'asdfghjkl';
        let digits = 1;
        while (alphabet.length ** digits < targets.length) digits++;
        this.targets = targets;
        for (const [index, target] of targets.entries()) {
            let n = index;
            target.code = '';
            for (let i = 0; i < digits; i++) {
                target.code = alphabet[n % alphabet.length] + target.code;
                n = Math.floor(n / alphabet.length);
            }
        }
        this.hints = new JumpHints(viewport, gutter);
        this.render();
    }

    render() {
        const active = this.targets.filter(t => t.code.startsWith(this.prefix));
        if (!active.length) return this.close();
        if (active[0].code === this.prefix) return this.accept(active[0]);
        this.hints.render(active, this.prefix.length);
    }
}

class EditorJump extends Jump {
    constructor(plugin, ed, spec) {
        super(plugin, ed.view.$scroll_container, spec);
        this.editor = ed;
    }

    search(painted = false) {
        clearTimeout(this.timer);
        const ed = this.editor;
        if (!ed.focused()) return this.close();
        // Removing an Insert-mode chord can leave its text run detached until
        // the next paint. A running panel transform also changes all rectangles.
        const animations = document.body.getAnimations().filter(a => a.playState === 'running' &&
            Number.isFinite(a.effect?.getComputedTiming().endTime));
        if (animations.length || (!painted && !ed.view.selection[api.caret]()?.linespan?.$node?.isConnected)) {
            this.plugin.pending('Avy');
            const repaint = () => {
                if (this.plugin.jump !== this) return;
                this.frame = requestAnimationFrame(() => {
                    this.frame = null;
                    this.search(true);
                });
            };
            if (animations.length) Promise.allSettled(animations.map(a => a.finished)).then(repaint);
            else repaint();
            return;
        }
        let targets = jumpTargets(ed.view, this.kind, this.query);
        if (this.direction || (this.kind === 'char' && this.length === 1)) {
            const origin = ed.view.selection[api.caret]()?.getBoundingClientRect();
            if (!origin) return this.close();
            const distance = target => {
                const dy = target.rect.top - origin.top;
                return Math.abs(dy) > origin.height / 2 ? dy * window.innerWidth : target.rect.left - origin.left;
            };
            if (this.direction) {
                targets = targets.filter(target => this.kind === 'line'
                    ? (target.rect.top - origin.top) * this.direction > origin.height / 2
                    : distance(target) * this.direction > 0);
                if (this.direction < 0) targets.reverse();
            } else targets.sort((a, b) => Math.abs(distance(a)) - Math.abs(distance(b)));
        }
        this.choose(targets);
    }

    accept(target) {
        this.close();
        const ed = this.editor;
        if (!ed.focused()) return;
        const { item, col } = target;
        if (!NoteEditor.navigable(item) || !item.$line?.isConnected) return;
        const length = item[api.length]();
        if (col > length) return;
        const point = Math.max(0, Math.min(length, col + this.offset));
        const state = this.plugin.state;
        if (state.mode === 'VISUAL' || state.mode === 'LINE') {
            const items = item.parent_container.getItems();
            state.head = { item, col: point, row: items.indexOf(item) - items.indexOf(state.anchor.item) };
            ed.visual(state);
        } else ed.goItem(item, point);
    }
}

class SidebarJump extends Jump {
    constructor(plugin, side, spec) {
        super(plugin, side.scrollNode, spec);
        this.side = side;
    }

    search() {
        clearTimeout(this.timer);
        const side = this.side;
        if (globalThis.g_focusedComponent !== side || !side.node.isConnected) return this.close();
        const rows = sidebarRows(side);
        const origin = rows.findIndex(row => row.guid === side.focusedItem?.guid);
        const bounds = side.node.getBoundingClientRect();
        const list = this.scroll.getBoundingClientRect();
        const word = this.kind === 'word' ? '(?<![\\p{L}\\p{N}_])(?=[\\p{L}\\p{N}_])' : '';
        const pattern = this.query && new RegExp(word + RegExp.escape(this.query), this.query === this.query.toLowerCase() ? 'iu' : 'u');
        const range = document.createRange();
        const targets = [];
        for (const [index, row] of rows.entries()) {
            if (this.direction && origin >= 0 && (index - origin) * this.direction <= 0) continue;
            if (this.kind === 'heading' && !row.targetSidebarView && !row.children?.length) continue;
            // Record titles are rendered by the collection, not stored on the menu item.
            const node = side.cachedMenuItemNodes.get(row.guid);
            const label = node?.querySelector('.sidebar-item-label');
            if (!label?.checkVisibility()) continue;
            const box = label.getBoundingClientRect();
            const clip = this.scroll.contains(node) ? list : bounds;
            if (!box.width || !box.height || box.top < clip.top || box.bottom > clip.bottom) continue;
            if (pattern) {
                const text = label.firstChild;
                if (text?.nodeType !== Node.TEXT_NODE) continue;
                const match = pattern.exec(text.data);
                if (!match) continue;
                // Don't offer a hit hidden past the clipped end of a long title.
                if (label.scrollWidth > label.clientWidth) {
                    range.setStart(text, match.index);
                    range.setEnd(text, match.index + match[0].length);
                    if (range.getBoundingClientRect().right > box.right) continue;
                }
            }
            // Rows, not individual characters, are selectable. Keep a single
            // aligned hint per row clear of indentation and disclosure arrows.
            targets.push({ guid: row.guid, node, rect: new DOMRect(bounds.right, box.top, 0, box.height) });
        }
        if (this.direction < 0) targets.reverse();
        this.choose(targets, side.node, true);
    }

    accept({ guid, node }) {
        this.close();
        const side = this.side;
        if (globalThis.g_focusedComponent !== side || !node.isConnected || side.cachedMenuItemNodes.get(guid) !== node) return;
        selectSidebarRow(side, side.cachedItemsInView[guid]);
    }
}

class CollectionJump extends Jump {
    constructor(plugin, view, spec) {
        super(plugin, view._().getVerticalScrollNode(), spec);
        this.collection = view;
    }

    search() {
        clearTimeout(this.timer);
        const view = this.collection;
        if (collectionView(globalThis.g_focusedComponent, this.plugin.workspaceGuid) !== view) return this.close();
        const bounds = this.scroll.getBoundingClientRect();
        const origin = view.getSelectedRecord()?.guid;
        const word = this.kind === 'word' ? '(?<![\\p{L}\\p{N}_])' : '';
        const pattern = this.query && new RegExp(word + RegExp.escape(this.query), this.query === this.query.toLowerCase() ? 'iu' : 'u');
        const targets = [];
        const nodes = view.node.querySelectorAll(collectionCards);
        const index = this.direction ? Array.prototype.findIndex.call(nodes, n => n.dataset.guid === origin) : -1;
        for (const [i, node] of nodes.entries()) {
            if (this.direction && index >= 0 && (i - index) * this.direction <= 0) continue;
            const rect = node.getBoundingClientRect();
            if (rect.width < 16 || rect.height < 16 || rect.top < bounds.top || rect.top + 18 > bounds.bottom ||
                rect.left < bounds.left || rect.left + 18 > bounds.right) continue;
            const guid = node.dataset.guid;
            if (pattern) {
                const record = view.cachedAllItems?.get(guid);
                if (!record || !pattern.test(view.plugin.getPropertyValue(record, 'title')?.[1] ?? '')) continue;
            }
            targets.push({ guid, node, rect: new DOMRect(rect.left + 26, rect.top + 4, 0, 18) });
        }
        if (this.direction < 0) targets.reverse();
        this.choose(targets, this.scroll, true);
    }

    accept({ guid, node }) {
        this.close();
        const view = this.collection;
        if (!node.isConnected || node.dataset.guid !== guid ||
            collectionView(globalThis.g_focusedComponent, this.plugin.workspaceGuid) !== view) return;
        focusCollectionRecord(view, node);
    }
}

class JumpHints {
    constructor(scroll, gutter) {
        this.gutter = gutter;
        const root = this.root = document.createElement('div');
        root.dataset.plugin = 'doom-thymer';
        root.dataset.doomAvy = '';
        root.setAttribute('aria-label', 'Jump targets');

        // Measure the theme's monospace cell once, not once per target.
        const cell = document.createElement('span');
        cell.style.cssText = 'width:1ch;height:1lh';
        root.append(cell);
        document.body.append(root);
        this.cell = cell.getBoundingClientRect();
        this.bounds = scroll.getBoundingClientRect();
    }

    render(active, prefix) {
        const { root, bounds, cell, gutter } = this;
        const left = Math.max(0, Math.ceil(bounds.left));
        const right = Math.min(innerWidth, Math.floor(bounds.right));
        const top = Math.max(0, Math.ceil(bounds.top));
        const bottom = Math.min(innerHeight, Math.floor(bounds.bottom));
        const padding = gutter ? 6 : 3;
        const width = Math.ceil((active[0].code.length - prefix) * cell.width) + padding;
        const single = Math.ceil(cell.width) + padding;
        const hints = document.createDocumentFragment();
        root.toggleAttribute('data-narrowed', prefix > 0);

        // Work back from the right edge. Where the full code would obscure
        // the next match, show only the next key and use the available cell.
        if (!gutter) active.sort((a, b) => a.rect.top - b.rect.top || a.rect.left - b.rect.left);
        let rowStart = active.length, nextLeft, minimum;
        for (let i = active.length - 1; i >= 0; i--) {
            const { rect, code } = active[i];
            const x = Math.round(rect.left);
            if (i < rowStart) {
                rowStart = i;
                if (!gutter) {
                    while (rowStart && active[rowStart - 1].rect.bottom > rect.top) rowStart--;
                }
                nextLeft = right;
                minimum = Math.min(Math.ceil(cell.width) + 1, (right - left) / (i - rowStart + 1));
            }
            // Reserve room for narrow neighbors (e.g. consecutive i's in a
            // proportional font) rather than stacking their labels at the edge.
            const start = left + (i - rowStart) * minimum;
            const room = nextLeft - Math.max(x, start);
            const short = !gutter && room < width;
            const size = short ? Math.max(minimum, Math.min(single, room)) : width;
            const hint = document.createElement('span');
            hint.textContent = short ? code[prefix] : code.slice(prefix);
            hint.toggleAttribute('data-compact', size < single);
            nextLeft = Math.max(start, Math.min(nextLeft - size, gutter ? x - size - 6 : x));
            const y = Math.round(rect.top + (rect.height - cell.height) / 2);
            hint.style.left = `${nextLeft}px`;
            hint.style.top = `${Math.max(top, Math.min(bottom - cell.height, y))}px`;
            hint.style.width = `${Math.max(size, cell.width)}px`;
            if (size < cell.width) {
                hint.style.transformOrigin = 'left';
                hint.style.scale = `${size / cell.width} 1`;
            }
            hints.prepend(hint);
        }
        root.replaceChildren(hints);
    }
}

class PrefixDisplay {
    constructor(status) {
        this.status = status;
    }

    update(keys, map, view) {
        // Backlink controls own DOM focus instead of a virtual editor caret.
        const target = document.activeElement;
        const show = () => {
            if (target !== document.activeElement || (view && !editorFocused(view))) return;
            this.#show(keys, map, view ? !view.selection.isCollapsed() : false);
        };
        if (this.root) return show();
        clearTimeout(this.timer);
        this.timer = setTimeout(() => {
            this.timer = null;
            show();
        }, 1000);
    }

    hide() {
        clearTimeout(this.timer);
        this.timer = null;
        this.root?.remove();
        this.root = null;
    }

    static #groups = {
        TAB: 'workspaces', b: 'pages', f: 'find', p: 'project', w: 'panels', s: 'search', l: 'zoom',
        j: 'journal', 'j k': 'daily notes', n: 'notes', 'n j': 'journal', 'n r': 'pages', 'n r d': 'journal',
        m: 'outline', 'm s': 'subtree', 'm d': 'dates', 'm l': 'links', 'm m': 'pages', 'm m d': 'journal',
        'C-x': 'checkbox', 'g s': 'jump', 't a': 'fold',
    };

    static #labels = {
        'evil-avy-goto-char-2': 'two characters', 'evil-avy-goto-char-timer': 'type to jump',
        'thymer/promote-selection': 'promote to page',
        'winner-undo': 'undo layout', 'balance-windows': 'balance panels', 'evil-window-exchange': 'swap panels',
        '+org/goto-visible': 'heading', 'helm-M-x': 'commands', 'org-roam-node-insert': 'link to page', 'org-roam-buffer-toggle': 'backlinks',
        'org-todo': 'task status', 'org-toggle-item': 'toggle bullet', 'org-ctrl-c-ctrl-c': 'toggle task',
        'org-kill-note-or-show-branches': 'expand subtree', 'org-fold-reveal': 'expand descendants',
        'org-up-element': 'parent', 'org-up-heading': 'parent', 'org-down-element': 'first child',
        'org-forward-element': 'next item', 'org-backward-element': 'previous item',
        'org-forward-heading-same-level': 'next sibling', 'org-backward-heading-same-level': 'previous sibling',
        'org-open-at-point': 'open link menu', 'org-narrow-to-subtree': 'zoom in', 'bh/widen': 'zoom out',
        'org-time-stamp': 'date and time', 'org-deadline': 'date and time', 'origami-toggle-node': 'toggle fold',
        'mark-whole-buffer': 'select all', 'kill-region': 'cut selection', 'embrace-commander': '+embrace',
        'crux-rename-file-and-buffer': 'rename page', 'crux-duplicate-current-line-or-region': 'duplicate',
        'crux-visit-term-buffer': 'terminal', 'doom/window-enlargen': 'maximize panel',
        'evil-window-mru': 'last panel', 'evil-window-top-left': 'first panel', 'evil-window-bottom-right': 'last panel',
        'ace-window': 'next panel', 'evil-tab-next': 'next panel', 'tab-bar-switch-to-prev-tab': 'previous panel',
    };

    #label(name) {
        if (PrefixDisplay.#labels[name]) return PrefixDisplay.#labels[name];
        if (name.startsWith('org-roam-dailies-')) return name.split('-').at(-1) === 'note'
            ? name.split('-').at(-2) + ' day' : name.split('-').at(-1) === 'date' ? 'choose date' : name.split('-').at(-1);
        if (/^helm-|^\+helm\/|find-in-notes|iswitchb|roam-node-find/.test(name)) return 'find page';
        if (/^\+default\/search-|^swiper$/.test(name)) return 'search';
        if (/^org-(roam-)?capture$/.test(name)) return 'new page';
        if (/^org-(agenda|todo-list)$/.test(name)) return 'tasks';
        if (/^\+workspace\/(other|switch-left)$|switch-previous$/.test(name)) return 'previous workspace';
        if (/^\+workspace[/:]switch-(right|next)$/.test(name)) return 'next workspace';
        if (/^evil-window-v?split$|^split-window-/.test(name)) return 'split panel';
        if (/^evil-quit$|^kill-current-buffer$|close-window-or-workspace/.test(name)) return 'close panel';
        if (/^previous-buffer$|windows-last-buffer/.test(name)) return 'back';
        if (name === 'next-buffer') return 'forward';
        return name.replace(/^(?:\+\w+\/|org-|crux-|evilem-motion-|evil-|avy-)/, '')
            .replace(/^window-/, 'panel-').replace(/-visible-heading$/, '-heading').replace(/-(region|buffer)$/, '')
            .replace(/^upcase$/, 'uppercase').replace(/^downcase$/, 'lowercase').replace(/[-/:]/g, ' ');
    }

    #continuations(keys, map, hasSelection) {
        if (keys === 'M-o') return {
            q: 'fold all', t: 'fold all', a: 'unfold all', c: 'fold', d: 'fold', l: 'fold children',
            e: 'unfold', i: 'unfold', s: 'expand subtree', k: 'expand subtree', o: 'fold others',
            u: 'parent', b: 'previous sibling', f: 'next sibling', n: 'next heading', p: 'previous heading',
            ...(map === orgMaps.NORMAL || map === orgMaps.VISUAL || map === orgMaps.EMACS ? { ';': 'new heading' } : {}),
            z: 'exit outline',
        };
        if (keys === 'Embrace') return { a: '+add pair', c: '+change pair', d: '+delete pair' };
        if (keys === 'Embrace a' && !hasSelection) return { w: '+word', s: '+symbol' };
        const next = Object.create(null);
        if (keys.startsWith('Embrace ')) {
            const action = keys === 'Embrace c' ? '+replace' : keys === 'Embrace d' ? 'delete' : 'wrap';
            for (const [key, [left, right]] of Object.entries(pairs)) next[key] = `${action} ${left}text${right}`;
            return next;
        }
        if (map === orgMaps.NORMAL || map === readMaps.NORMAL) {
            if (/^\d*g$/.test(keys)) next.g = keys === 'g' ? 'first line' : 'go to line';
            if (/^\d*z$/.test(keys)) Object.assign(next, { a: 'toggle fold', M: 'fold all', R: 'unfold all' });
            const operator = keys.match(/^\d*([dcy])(\d*)([ia]?)$/);
            if (operator && !hasSelection && (map === orgMaps.NORMAL || operator[1] === 'y')) {
                const [, op, count, object] = operator;
                if (object) return { w: object === 'i' ? 'inner word' : 'around word' };
                Object.assign(next, {
                    [op]: 'line', h: 'left', j: 'line below', k: 'line above', l: 'right',
                    b: 'previous word', w: op === 'c' ? 'word' : 'next word', e: 'word end', '^': 'first nonblank', '$': 'line end',
                });
                if (!count) next['0'] = 'line start';
                if (keys.length < 6) Object.assign(next, {
                    i: '+inner', a: '+around', f: 'find forward', F: 'find backward', t: 'until forward', T: 'until backward',
                });
            }
        }
        const prefix = keys + ' ';
        for (const [chord, command] of map) {
            if (!chord.startsWith(prefix) || chord.includes(' ', prefix.length)) continue;
            const key = chord.slice(prefix.length);
            const group = chord.replace(/^(SPC|M-SPC|C-c) /, '');
            next[key] = command ? this.#label(command) : '+' + (PrefixDisplay.#groups[group] ?? key);
        }
        return next;
    }

    #show(keys, map, hasSelection) {
        const next = this.#continuations(keys, map, hasSelection);
        const sorted = Object.keys(next).sort((a, b) => a.localeCompare(b, 'en'));
        if (!sorted.length) return this.hide();
        if (!this.root) {
            const top = this.status.getElement()?.getBoundingClientRect().top;
            const root = this.root = document.createElement('div');
            root.setAttribute('data-doom-which-key', '');
            root.setAttribute('role', 'status');
            root.setAttribute('aria-label', 'Available keys');
            root.style.cssText = `
                position: fixed; inset: auto 0 ${top > 0 ? window.innerHeight - top : 28}px; z-index: 10000;
                display: grid; grid-template-columns: repeat(auto-fill, minmax(min(100%, 14em), 1fr));
                gap: 2px 1em; padding: 8px 16px; box-sizing: border-box; max-height: 25vh;
                overflow: auto; overscroll-behavior: contain; overflow-wrap: anywhere;
                font-size: var(--text-size-small, 13px); line-height: 1.5;
                background: var(--color-bg-500, #192823); color: var(--color-text-300, #bfc9bd);`;
            root.addEventListener('mousedown', event => event.preventDefault());
            document.body.append(root);
        }
        const rows = document.createDocumentFragment();
        for (const key of sorted) {
            const row = document.createElement('div');
            row.style.cssText = 'display: grid; grid-template-columns: 5ch 1fr; column-gap: 0.5ch; align-items: baseline';
            const token = document.createElement('span');
            token.style.cssText = 'font: 600 1em var(--font-mono, monospace); color: var(--text-hilite, #f3f6f0)';
            token.textContent = key;
            row.append(token, next[key]);
            rows.append(row);
        }
        this.root.replaceChildren(rows);
        this.root.scrollTop = 0;
    }
}

// n = normal, v = visual, i = insert, e = Emacs. Doom's alternate leaders
// replace SPC in i/e. check.mjs --emacs checks each expansion against live Doom.
const orgBindings = [
    ["nv", "evil-avy-goto-char-2", "g s s"],
    ["nv", "evil-avy-goto-char-timer", "g s /"],
    ["nv", "evilem-motion-next-line", "g s j"],
    ["nv", "evilem-motion-previous-line", "g s k"],
    ["nv", "evilem-motion-forward-word-begin", "g s w"],
    ["nv", "evilem-motion-backward-word-begin", "g s b"],
    ["nv", "evilem-motion-forward-word-end", "g s e"],
    ["nv", "evilem-motion-find-char", "g s f"],
    ["nv", "evilem-motion-find-char-backward", "g s F"],
    ["nv", "evilem-motion-find-char-to", "g s t"],
    ["nv", "evilem-motion-find-char-to-backward", "g s T"],
    ["nv", "+org/goto-visible", "g s h"],
    ["nv", "winner-undo", "C-w u"],
    ["nvie", "winner-undo", "SPC w u"],
    ["nv", "balance-windows", "C-w ="],
    ["nvie", "balance-windows", "SPC w ="],
    ["nv", "evil-window-exchange", "C-w x"],
    ["nvie", "evil-window-exchange", "SPC w x"],
    ["nvie", "org-agenda", ",, a"],
    ["nvie", "org-capture", ",, c"],
    ["nvi", "evil-window-left", "C-h"],
    ["nvi", "evil-window-down", "C-j"],
    ["nvi", "evil-window-up", "C-k"],
    ["nvi", "evil-window-right", "C-l"],
    ["nv", "evil-window-left", "C-w h", "C-w C-h"],
    ["nv", "evil-window-down", "C-w j", "C-w C-j"],
    ["nv", "evil-window-up", "C-w k", "C-w C-k"],
    ["nv", "evil-window-right", "C-w l", "C-w C-l"],
    ["nvie", "evil-window-left", "SPC w h", "SPC w C-h"],
    ["nvie", "evil-window-down", "SPC w j", "SPC w C-j"],
    ["nvie", "evil-window-up", "SPC w k", "SPC w C-k"],
    ["nvie", "evil-window-right", "SPC w l", "SPC w C-l"],
    ["nv", "evil-window-next", "C-w w"],
    ["nv", "evil-window-prev", "C-w W"],
    ["nv", "evil-window-mru", "C-w p", "C-w C-p"],
    ["nv", "evil-window-top-left", "C-w t"],
    ["nv", "evil-window-bottom-right", "C-w b"],
    ["nv", "evil-window-vsplit", "C-w v", "C-w C-v"],
    ["nv", "evil-window-split", "C-w s", "C-w C-s"],
    ["nv", "evil-quit", "C-w q", "C-w C-q"],
    ["nv", "+workspace/close-window-or-workspace", "C-w c"],
    ["nv", "ace-window", "C-w C-w"],
    ["nv", "doom/window-enlargen", "C-w o"],
    ["nvie", "evil-window-next", "SPC w w"],
    ["nvie", "evil-window-prev", "SPC w W"],
    ["nvie", "evil-window-mru", "SPC w p"],
    ["nvie", "evil-window-top-left", "SPC w t"],
    ["nvie", "evil-window-bottom-right", "SPC w b"],
    ["nvie", "evil-window-vsplit", "SPC w v", "SPC w C-v"],
    ["nvie", "evil-window-split", "SPC w s", "SPC w C-s"],
    ["nvie", "evil-quit", "SPC w q", "SPC w C-q"],
    ["nvie", "doom/window-enlargen", "SPC w o"],
    ["nvie", "+workspace/close-window-or-workspace", "C-x 0", "SPC w c", "SPC w d"],
    ["nvie", "split-window-below", "C-x 2"],
    ["nvie", "split-window-right", "C-x 3"],
    ["nvie", "ace-window", "C-x o", "SPC w C-w"],
    ["nvie", "crux-other-window-or-switch-buffer", "M-S-o"],
    ["nvie", "helm-M-x", "SPC ;", "M-x"],
    ["nvie", "helm-buffers-list", "C-x b", "SPC b B", "SPC <"],
    ["nvie", "+helm/workspace-mini", "SPC ,", "SPC b b"],
    ["nvie", "helm-find-files", "SPC f f"],
    ["nve", "helm-find-files", "C-x C-f"],
    ["nvie", "+helm/projectile-find-file", "SPC SPC", "SPC p f"],
    ["nvie", "+default/find-in-notes", "SPC n f"],
    ["nvie", "+default/search-project", "SPC /", "SPC s p"],
    ["nvie", "+default/search-buffer", "SPC s s"],
    ["nvie", "swiper", "SPC s b"],
    ["nvie", "previous-buffer", "C-<f9>", "SPC b [", "SPC b p"],
    ["nvie", "next-buffer", "C-<f10>", "SPC b ]", "SPC b n"],
    ["nv", "previous-buffer", "[ b"],
    ["nv", "next-buffer", "] b"],
    ["nvie", "evil-switch-to-windows-last-buffer", "SPC `", "SPC b l"],
    ["nvie", "kill-current-buffer", "SPC b k", "SPC b d"],
    ["nvie", "+workspace/switch-left", "SPC TAB ["],
    ["nvie", "+workspace/switch-right", "SPC TAB ]"],
    ["n", "+workspace:switch-previous", "g T"],
    ["n", "+workspace:switch-next", "g t"],
    ["v", "tab-bar-switch-to-prev-tab", "g T"],
    ["v", "evil-tab-next", "g t"],
    ["nv", "better-jumper-jump-backward", "C-o", "M-,"],
    ["nv", "crux-visit-term-buffer", "C-c t"],
    ["nvie", "crux-rename-file-and-buffer", "C-c r"],
    ["nvie", "crux-duplicate-current-line-or-region", "C-c d"],
    ["nvie", "crux-upcase-region", "C-x C-u"],
    ["nve", "crux-downcase-region", "C-x C-l"],
    ["nvie", "crux-capitalize-region", "C-x M-c"],
    ["nvie", "crux-smart-open-line-above", "C-S-o"],
    ["nvie", "+org/insert-item-above", "C-S-<return>"],
    ["nvie", "+org/insert-item-below", "C-<return>"],
    ["nvie", "org-meta-return", "M-RET"],
    ["nvie", "+workspace/other", "SPC ."],
    ["n", "origami-toggle-node", "t a b"],
    ["nve", "crux-smart-open-line", "S-RET"],
    ["i", "+org/shift-return", "S-RET"],
    ["nvi", "er/mark-symbol", "M-m"],
    ["nvi", "embrace-commander", "C-,"],
    ["nvie", "embrace-commander", "SPC e"],
    ["nve", "kill-region", "C-x C-k"],
    ["nvie", "mark-whole-buffer", "C-x h"],
    ["nve", "save-buffer", "C-x C-s"],
    ["nvie", "+format/save-buffer", "SPC b s"],
    ["nvie", "hydra-outline/body", "M-o"],
    ["nvie", "org-cycle", "TAB", "C-i"],
    ["nvie", "org-shifttab", "<backtab>"],
    ["nvie", "org-kill-note-or-show-branches", "C-c C-k"],
    ["nvie", "org-fold-reveal", "C-c C-r"],
    ["nvie", "org-next-visible-heading", "C-c C-n"],
    ["nvie", "org-previous-visible-heading", "C-c C-p"],
    ["nvie", "org-forward-heading-same-level", "C-c C-f"],
    ["nvie", "org-backward-heading-same-level", "C-c C-b"],
    ["nvie", "org-up-heading", "C-c C-u"],
    ["n", "org-previous-visible-heading", "[ ["],
    ["n", "org-next-visible-heading", "] ]"],
    ["v", "evil-backward-section-begin", "[ ["],
    ["v", "evil-forward-section-begin", "] ]"],
    ["nv", "org-backward-heading-same-level", "[ h"],
    ["nv", "org-forward-heading-same-level", "] h"],
    ["nv", "org-up-element", "g h"],
    ["nv", "org-down-element", "g l"],
    ["nv", "org-forward-element", "g j"],
    ["nv", "org-backward-element", "g k"],
    ["nvie", "org-narrow-to-subtree", "SPC m s n"],
    ["nvie", "bh/widen", "SPC l w", "<S-f5>"],
    ["nvie", "org-metaup", "M-<up>"],
    ["nvie", "org-metadown", "M-<down>"],
    ["nvie", "org-metaleft", "M-<left>"],
    ["nvie", "org-metaright", "M-<right>"],
    ["nvi", "org-metaleft", "M-h"],
    ["nvi", "org-metaright", "M-l"],
    ["nvi", "org-metaup", "M-k"],
    ["nvi", "org-metadown", "M-j"],
    ["i", "org-metaleft", "C-d"],
    ["i", "org-metaright", "C-t"],
    ["nvie", "org-promote-subtree", "SPC m s h"],
    ["nvie", "org-demote-subtree", "SPC m s l"],
    ["nvie", "org-move-subtree-up", "SPC m s k"],
    ["nvie", "org-move-subtree-down", "SPC m s j"],
    ["nvie", "org-ctrl-c-ctrl-c", "C-c C-c"],
    ["nvie", "org-toggle-heading", "SPC m h"],
    ["nvie", "org-toggle-item", "SPC m i"],
    ["nvie", "org-schedule", "C-c C-s", "SPC m d s"],
    ["nvie", "org-deadline", "C-c C-d", "SPC m d d"],
    ["nvie", "org-time-stamp", "SPC m d t"],
    ["nvie", "org-todo", "C-c C-t", "SPC m t"],
    ["nvie", "org-toggle-checkbox", "C-c C-x C-b", "SPC m x"],
    ["nvie", "org-insert-link", "C-c C-l", "SPC m l l"],
    ["nvie", "org-open-at-point", "C-c C-o"],
    ["nvie", "org-agenda", "SPC n a", "<f12>"],
    ["nvie", "org-todo-list", "SPC m T"],
    ["nv", "org-agenda", "C-c a"],
    ["nv", "org-iswitchb", "C-c b"],
    ["nvie", "org-capture", "SPC n n", "C-M-r"],
    ["nvie", "thymer/promote-selection", "SPC n p"],
    ["nvie", "org-roam-capture", "SPC j n", "SPC n r n"],
    ["nvie", "org-roam-node-find", "SPC n r f", "SPC m m f"],
    ["nvie", "org-roam-node-insert", "SPC n r i", "SPC m m i", "SPC m m I"],
    ["nvie", "org-roam-buffer-toggle", "SPC n r r", "SPC m m b", "SPC m m m"],
    ["nvie", "org-roam-dailies-capture-today", "SPC j t", "SPC j k n", "SPC j k t", "SPC n r d n", "SPC m m d n"],
    ["nvie", "org-roam-dailies-capture-tomorrow", "SPC j k m"],
    ["nvie", "org-roam-dailies-capture-yesterday", "SPC j k y"],
    ["nvie", "org-roam-dailies-capture-date", "SPC j k d", "SPC m m d v"],
    ["nvie", "org-roam-dailies-goto-today", "SPC n j j", "SPC n r d t"],
    ["nvie", "org-roam-dailies-goto-tomorrow", "SPC n j m", "SPC n r d m"],
    ["nvie", "org-roam-dailies-goto-yesterday", "SPC n j y", "SPC n r d y"],
    ["nvie", "org-roam-dailies-goto-date", "SPC n j d", "SPC n r d d"],
    ["nvie", "org-roam-dailies-goto-previous-note", "SPC j k b", "SPC n r d b"],
    ["nvie", "org-roam-dailies-goto-next-note", "SPC j k f", "SPC n r d f"],
    ["nvie", "org-roam-dailies-find-today", "SPC m m d t"],
    ["nvie", "org-roam-dailies-find-tomorrow", "SPC m m d m"],
    ["nvie", "org-roam-dailies-find-yesterday", "SPC m m d y"],
    ["nvie", "org-roam-dailies-find-date", "SPC m m d d"],
    ["nvie", "org-roam-dailies-find-previous-note", "SPC m m d b"],
    ["nvie", "org-roam-dailies-find-next-note", "SPC m m d f"],
    ["nv", "evil-scroll-page-up", "C-b"],
    ["nv", "evil-scroll-page-down", "C-f"],
    ["nv", "evil-scroll-line-up", "C-y"],
    ["nv", "evil-scroll-line-down", "C-e"],
    ["e", "recenter-top-bottom", "C-l"],
    ["i", "evil-delete-back-to-indentation", "C-u"],
    ["i", "evil-copy-from-above", "C-y"],
    ["nv", "+org/close-fold", "z c"],
    ["nv", "+org/open-fold", "z o"],
    ["nv", "+org/hide-next-fold-level", "z m"],
    ["nv", "+org/show-next-fold-level", "z r"],
    ["nv", "evil-snipe-s", "s"],
    ["n", "evil-snipe-S", "S"],
    ["nv", "evil-snipe-repeat", ";"],
    ["nv", "evil-snipe-repeat-reverse", ","],
    ["v", "evil-surround-region", "S"],
    ["v", "evil-upcase", "U", "g U"],
    ["v", "evil-downcase", "u", "g u"]
];

function bindSequence(map, sequence, command) {
    for (let i = sequence.indexOf(' '); i !== -1; i = sequence.indexOf(' ', i + 1)) {
        map.set(sequence.slice(0, i), null);
    }
    map.set(sequence, command);
}

const orgMaps = { NORMAL: new Map(), VISUAL: new Map(), INSERT: new Map(), EMACS: new Map() };
for (const [state, map] of Object.entries(orgMaps)) {
    for (const [states, command, ...sequences] of orgBindings) {
        if (!states.includes(state[0].toLowerCase())) continue;
        for (let sequence of sequences) {
            if (state === 'INSERT' || state === 'EMACS') {
                const leader = sequence.startsWith('SPC m ') ? 'M-SPC m ' : 'C-c ';
                sequence = sequence.replace(/^SPC (m )?/, leader);
            }
            bindSequence(map, sequence, command);
        }
    }
}

const controlMotions = {
    h: 'ArrowLeft', b: 'ArrowLeft', l: 'ArrowRight', w: 'ArrowRight', k: 'ArrowUp', j: 'ArrowDown',
    'C-p': 'ArrowUp', 'C-n': 'ArrowDown', '0': 'Home', '$': 'End',
};

function sendNavigationKey(target, key, repeat = false) {
    target.dispatchEvent(new KeyboardEvent('keydown', { key, code: key, bubbles: true, cancelable: true, repeat }));
}

const backlinkControls = '.backrefs-footer :is(.id--references-toggle, .backref-source-heading, .id--references-card)';
const groupFolds = new Map([
    ['TAB', 'toggle group'], ['C-i', 'toggle group'], ['<backtab>', 'toggle all'],
    ['z', null], ['z a', 'toggle group'], ['z c', 'fold group'], ['z o', 'unfold group'],
    ['z M', 'fold all'], ['z R', 'unfold all'],
]);

function foldBacklinks(footer, target, command) {
    const all = command.endsWith(' all');
    const header = target.matches('.id--references-toggle');
    if (header && (!all || !footer.expanded)) {
        if (command.startsWith('toggle') || command.startsWith('fold') === footer.expanded) target.click();
        return;
    }

    const view = footer.referencesListview;
    if (!view) return;
    const item = view.container.items_by_guid[target.dataset.guid];
    const group = item && NoteEditor.resultGroup(item);
    if (!all) {
        if (group && (command === 'toggle group' || (command === 'fold group') !== group.is_folded)) {
            footer._toggleReferenceHeading(group.$node);
        }
        return;
    }

    // Fold only the projected source headings, not blocks inside the cards.
    const groups = view.getItems().filter(row => row.$node?.matches('.backref-source-heading') && NoteEditor.isResultGroup(row));
    const fold = command === 'fold all' || (command === 'toggle all' && groups.some(row => !row.is_folded));
    if (fold && group && item !== group) footer._focusReferenceElement(group.$node);
    for (const row of groups) view.action_handler[api.fold](row, fold ? 'fold' : 'unfold', 'item');
    view[api.paint]();
    footer._decorateReferenceCards();
}

const windowMoves = new Map([['SPC', null], ['SPC w', null], ['C-w', null]]);
for (const [sequence, command] of orgMaps.NORMAL) {
    if (/^evil-window-(left|right|up|down|next|prev|mru)$/.test(command)) windowMoves.set(sequence, command);
}
const sidebarMap = new Map([...groupFolds, ['g', null], ['g g', 'first row'], ['g s', null]]);
for (const [sequence, command] of windowMoves) {
    if (!command || /^evil-window-(right|next|prev|mru)$/.test(command)) {
        sidebarMap.set(sequence, command && 'return to panel');
    }
}
const browseMap = new Map([['g', null], ['g g', 'first line'], ['g s', null]]);
for (const [sequence, command] of orgMaps.NORMAL) {
    if (jumps[command] && !sequence.startsWith('SPC ')) {
        browseMap.set(sequence, command);
        sidebarMap.set(sequence, command);
    }
}

const collectionTypes = new Set(['list', 'table', 'board', 'gallery', 'calendar']);
const collectionCards = '.collection-list-card[data-guid], .gallery-view-card[data-guid], .board-card[data-guid], .table-view-row[data-guid]';
const panelMap = new Map([...windowMoves, ['g', null], ['g g', 'first line']]);
// Only reuse commands that don't need a note selection or an editor view.
const panelCommands = new Set([
    'helm-M-x', 'helm-buffers-list', '+helm/workspace-mini', 'helm-find-files', '+helm/projectile-find-file',
    '+default/find-in-notes', '+default/search-project', '+default/search-buffer', 'swiper',
    'previous-buffer', 'next-buffer', 'better-jumper-jump-backward', 'evil-switch-to-windows-last-buffer',
    'evil-window-top-left', 'evil-window-bottom-right', 'evil-window-vsplit', 'evil-window-split',
    'ace-window', 'evil-quit', '+workspace/close-window-or-workspace', 'kill-current-buffer',
]);
for (const [sequence, command] of orgMaps.NORMAL) {
    if (!panelCommands.has(command) || sequence.startsWith('C-x ')) continue;
    const split = sequence.lastIndexOf(' ');
    if (split > 0) panelMap.set(sequence.slice(0, split), null);
    panelMap.set(sequence, command);
}
const collectionMap = new Map([...panelMap, ...browseMap, ...groupFolds,
    ['g g', 'first record'], ['g t', 'next view'], ['g T', 'previous view'],
]);

function collectionView(component, workspace) {
    const panel = component?._?.();
    const overview = panel?.getBody?.()?.getPanelBodyComponent?.();
    const view = overview?.view?.viewClass;
    if (!view || overview.workspaceGuid !== workspace ||
        (component !== view && component !== view.boardsView && component !== panel)) return null;
    // In native move mode an arrow writes a new order. Only translate keys
    // while browsing, never while dragging, moving or editing a property.
    const nav = view.boardsView ?? view;
    const body = nav.getFocusedColumn?.() ?? view;
    if (nav.inMoveMode || view.focusState?.isEditing || body.editingCardFieldId ||
        body.inPropertyMode || body.sortable?.state === 'dragging' || view.inDragRow?.dragging) return null;
    return view;
}

function collectionKeypress(view, key) {
    const nav = view.boardsView ?? view;
    nav.onKeyboardNavigation(new KeyboardEvent('keydown', { key, code: key, cancelable: true }));
}

function focusCollectionRecord(view, node) {
    document.activeElement.closest('.id--collection-list-group-toggle')?.blur();
    const cell = node.querySelector('.is-title-cell') ?? node.querySelector('.table-view-cell');
    view.focusRecordFromContextMenu(node.dataset.guid, cell ?? node);
    view.openFocusedRecordOtherPanelAfterNavigation(node.dataset.guid);
}

function focusGroup(view, button) {
    // Otherwise a refresh restores the previously selected card over the header.
    if (view.focusedCardGuid) {
        view.stopFocus();
        view._().updateNavigationExtraState({ positions: [] });
    }
    button.focus({ preventScroll: true });
    button.scrollIntoView({ block: 'nearest' });
}

function foldCollection(view, command) {
    const buttons = Array.from(view.node.querySelectorAll('.id--collection-list-group-toggle'));
    if (!buttons.length) return;
    const row = view.getSelectedRecord();
    const key = document.activeElement.dataset.groupKey ?? (row && view.getListGroup(row).key);
    const target = buttons.find(button => button.dataset.groupKey === key) ?? buttons[0];
    const collapsed = button => view.listCollapsedGroupKeys.has(button.dataset.groupKey);
    const all = command.endsWith(' all');
    const fold = command.startsWith('toggle') ? (all ? buttons.some(b => !collapsed(b)) : !collapsed(target)) :
        command.startsWith('fold');
    const changes = (all ? buttons : [target]).filter(button => collapsed(button) !== fold);
    if (!changes.length) return;
    const keepFocus = fold || !row || document.activeElement === target;
    if (keepFocus) focusGroup(view, target);
    for (const button of changes) button.click();
    // Thymer moves the existing heading with insertBefore during its next
    // layout. That blurs the button even though the group still exists.
    if (keepFocus) requestAnimationFrame(() => {
        if (target.isConnected && globalThis.g_focusedComponent === view &&
            document.activeElement === document.body && !view.focusedCardGuid) focusGroup(view, target);
    });
}

// Native ArrowUp focuses the filter above the first row. A held k would
// start typing into it instead of stopping at the top of the collection.
function firstCardRow(view) {
    if (view.boardsView) {
        const column = view.boardsView.getFocusedColumn();
        return column && column.node.querySelector('.board-card')?.dataset.guid === column.focusedCardGuid;
    }
    if (!view.focusedCardGuid || view.pagination.currentPageNr) return false;
    if (view.options.viewConfig.type !== 'gallery' || view.emphasizeFirstCard) {
        return view.prevCardGuids[0] === view.focusedCardGuid;
    }
    const index = view.prevCardGuids.indexOf(view.focusedCardGuid);
    const cards = view.node.querySelector(view.cardsContainerSelector());
    return index < view.getCardLayoutMetrics(cards).columns;
}

function moveCollection(view, key, count) {
    const type = view.options.viewConfig.type;
    if (type === 'calendar') return moveCalendar(view, key, count);
    if (view.listGroupField && (key === 'h' || key === 'l')) {
        foldCollection(view, key === 'h' ? 'fold group' : 'unfold group');
        return true;
    }
    let dx = 0, dy = 0;
    switch (key) {
        case 'h': case 'b': dx = -count; break;
        case 'l': case 'w': dx = count; break;
        case 'j': case 'C-n': dy = count; break;
        case 'k': case 'C-p': dy = -count; break;
        case 'g g': dy = -Infinity; break;
        case 'G': dy = Infinity; break;
        case '0': case '$':
            collectionKeypress(view, key === '0' ? 'Home' : 'End');
            return true;
        case 'C-d': case 'C-u': case 'C-f': case 'C-b': {
            const row = view.node.querySelector(collectionCards);
            const page = view._().getVerticalScrollNode().clientHeight / (row?.offsetHeight || 32);
            const lines = Math.max(1, Math.floor(page / (key === 'C-d' || key === 'C-u' ? 2 : 1)));
            dy = key === 'C-u' || key === 'C-b' ? -lines : lines;
            break;
        }
        default: return false;
    }
    if (type === 'table') {
        const { row, fieldId } = view.focusState;
        const rows = view.cachedRowItemsInViewBeforePagination;
        if (!rows.length) return true;
        const field = fieldId ?? (view.columnFields.has('title') ? 'title' : view.columnFields.keys().next().value);
        if (!row && Number.isFinite(dy)) dy = dy < 0 ? rows.length + dy : Math.max(0, dy - 1);
        const cell = view.getCellCoords(field, row ?? rows[0], row ? dx : 0, dy, false);
        if (cell) {
            view.pagination.setPaginationDetails(null, null, cell.paginationPage);
            view.startFocus(cell.row, cell.field);
            view.openFocusedRecordOtherPanelAfterNavigation(cell.row.guid);
        }
        return true;
    }
    // A collapsed group has no card for Thymer's arrow handler to land on.
    if (type === 'list' && dy && (view.listCollapsedGroupKeys.size || document.activeElement.dataset.groupKey)) {
        const current = document.activeElement.closest('.collection-list-group') ?? view.cachedCardNodes.get(view.focusedCardGuid);
        const rows = [...view.node.querySelectorAll('.collection-list-group, .collection-list-card')]
            .filter(n => n.dataset.guid || n.classList.contains('is-collapsed') ||
                (n === current && Number.isFinite(dy)));
        const next = rows[Math.max(0, Math.min(rows.length - 1, rows.indexOf(current) + dy))];
        if (next?.dataset.guid) focusCollectionRecord(view, next);
        else if (next) focusGroup(view, next.querySelector('button'));
        return true;
    }
    if (type === 'list' && dy && view.pagination.nrAvailablePages <= 1) {
        const ids = view.prevCardGuids;
        const index = ids.indexOf(view.focusedCardGuid);
        const next = Math.max(0, Math.min(ids.length - 1, index + dy));
        const node = view.cachedCardNodes.get(ids[next]);
        if (node) focusCollectionRecord(view, node);
        return true;
    }
    if (!Number.isFinite(dy)) {
        if (type === 'board' && !view.getSelectedRecord()) collectionKeypress(view, 'ArrowDown');
        collectionKeypress(view, dy < 0 ? 'Home' : 'End');
        return true;
    }
    const direction = dx ? (dx < 0 ? 'Left' : 'Right') : (dy < 0 ? 'Up' : 'Down');
    for (let i = 0; i < Math.abs(dx || dy); i++) {
        if (dy < 0 && firstCardRow(view)) break;
        const before = view.getSelectedRecord()?.guid;
        collectionKeypress(view, `Arrow${direction}`);
        if (view.getSelectedRecord()?.guid === before || document.activeElement.matches('input, textarea')) break;
    }
    return true;
}

function moveCalendar(view, key, count) {
    if (!view.dateProperty) return false;
    const [year, month, day] = view.selectedDateStr.split('-').map(Number);
    let next = day;
    switch (key) {
        case 'h': next -= count; break;
        case 'l': next += count; break;
        case 'j': case 'C-n': next += 7 * count; break;
        case 'k': case 'C-p': next -= 7 * count; break;
        case 'g g': next = 1; break;
        case 'G': next = new Date(year, month, 0).getDate(); break;
        case 'C-d': case 'C-u':
            // Thymer uses setMonth, which would carry January 31 into March.
            view.currentDate.setDate(1);
            view.changeMonth(key === 'C-d' ? count : -count);
            return true;
        case 't': view.goToToday(); return true;
        default: return false;
    }
    const date = new Date(year, month - 1, next);
    const pad = n => String(n).padStart(2, '0');
    view.selectedDateStr = `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}`;
    if (next !== date.getDate()) {
        view.currentDate = new Date(date.getFullYear(), date.getMonth(), 1);
        view.bustCachedEventsInView();
        view.refresh();
    } else {
        view.updateSelectedDay();
        view.renderNarrowCalendarDetails(view.cachedEventsInView ?? []);
        view.node.querySelector('.is-selected-day')?.scrollIntoView({ block: 'nearest' });
    }
    return true;
}

function sidebarRows(side) {
    return Object.values(side.cachedItemsInView).filter(row => row.canSelect && !row.collapsedOnly && !row.meta?.mobileOnly);
}

function selectSidebarRow(side, row) {
    // Native arrow navigation also opens records. Browsing should not replace
    // the note that sent us here until the user presses Enter.
    if (!row) return;
    side.focusItem(row);
    side.ensureFocusInView();
}

function moveSidebar(side, key, count) {
    let step;
    switch (key) {
        case 'j': case 'C-n': step = count; break;
        case 'k': case 'C-p': step = -count; break;
        case 'g g': step = -Infinity; break;
        case 'G': step = Infinity; break;
        case 'C-d': case 'C-u': case 'C-f': case 'C-b': {
            const row = side.cachedMenuItemNodes.get(side.focusedItem?.guid);
            const page = side.scrollNode.clientHeight / (row?.offsetHeight || 24);
            const lines = Math.max(1, Math.floor(key === 'C-d' || key === 'C-u' ? page / 2 : page));
            step = key === 'C-u' || key === 'C-b' ? -lines : lines;
            break;
        }
        default: return false;
    }
    const rows = sidebarRows(side);
    const index = rows.findIndex(row => row.guid === side.focusedItem?.guid);
    selectSidebarRow(side, rows[Math.max(0, Math.min(rows.length - 1, index + step))]);
    return true;
}

function sidebarParent(rows, item) {
    if (item.parent?.canSelect) return item.parent;
    if (item.targetSidebarView) return;
    // Collections, pins and tags are siblings of their section headers.
    for (let i = rows.indexOf(item) - 1; i >= 0; i--) {
        if (rows[i].targetSidebarView) return rows[i];
    }
}

function foldSidebar(side, command) {
    const rows = sidebarRows(side);
    let item = rows.find(row => row.guid === side.focusedItem?.guid);
    if (command.endsWith(' all')) {
        // Keep section headers available. Include nested pages even when
        // their parent is closed and they are not in cachedItemsInView.
        const branches = [];
        function collect(items) {
            for (const row of items) {
                if (!row.children?.length) continue;
                branches.push(row);
                collect(row.children);
            }
        }
        collect(side.items);
        const open = command === 'unfold all' ||
            (command === 'toggle all' && !branches.some(row => side.expandedItems[row.guid]));
        if (!open && item?.parent) {
            while (item.parent?.canSelect) item = item.parent;
            selectSidebarRow(side, item);
        }
        for (const row of branches) {
            if (!!side.expandedItems[row.guid] !== open) side.expandOrCollapseItem(row.guid, open);
        }
        return;
    }
    if (!item) return;
    if (!item.children?.length && !item.targetSidebarView) {
        if (command === 'l') return;
        item = sidebarParent(rows, item);
        if (!item) return;
        if (command === 'h') return selectSidebarRow(side, item);
    }
    const section = item.targetSidebarView;
    const open = section ? side.isSectionExpanded(section) : !!side.expandedItems[item.guid];
    const expand = command === 'toggle group' ? !open : command === 'l' || command === 'unfold group';
    if (open === expand) {
        if (command === 'h') selectSidebarRow(side, sidebarParent(rows, item));
        if (command === 'l') {
            const child = rows[rows.indexOf(item) + 1];
            if (child && sidebarParent(rows, child) === item) selectSidebarRow(side, child);
        }
        return;
    }
    if (!expand && item !== side.focusedItem) selectSidebarRow(side, item);
    if (section) side.setActiveViewWithAnimation(section);
    else side.expandOrCollapseItem(item.guid, expand);
}

const editorActions = {
    'org-metaleft': 'editor.dedent', 'org-metaright': 'editor.indent',
    'org-promote-subtree': 'editor.dedentTree', 'org-demote-subtree': 'editor.indentTree',
    'org-metaup': 'editor.moveSiblingUp', 'org-metadown': 'editor.moveSiblingDown',
    'org-move-subtree-up': 'editor.moveSiblingUp', 'org-move-subtree-down': 'editor.moveSiblingDown',
    'save-buffer': 'editor.save', '+format/save-buffer': 'editor.save',
    'org-open-at-point': 'nav.openRefMenu', 'org-insert-link': 'editor.url',
    'org-toggle-checkbox': 'editor.toggleCheckbox',
    'crux-smart-open-line-above': 'editor.insertLineAbove', '+org/insert-item-above': 'editor.insertLineAbove',
    'evil-scroll-page-up': 'nav.pageUp', 'evil-scroll-page-down': 'nav.pageDown',
    'org-shifttab': 'nav.toggleFoldContainer', '+org/hide-next-fold-level': 'nav.foldCascade',
    '+org/show-next-fold-level': 'nav.unfoldCascade',
};

const pageEdits = new Set([
    'thymer/promote-selection', 'org-roam-node-insert', 'org-todo', 'org-schedule', 'org-deadline',
    'org-time-stamp', 'org-toggle-heading', 'org-toggle-item', 'org-ctrl-c-ctrl-c', 'org-meta-return',
    'crux-rename-file-and-buffer', 'crux-smart-open-line', '+org/insert-item-below', '+org/shift-return',
    'crux-duplicate-current-line-or-region', 'crux-upcase-region', 'crux-downcase-region',
    'crux-capitalize-region', 'evil-upcase', 'evil-downcase', 'embrace-commander', 'evil-surround-region',
    'kill-region', 'evil-delete-back-to-indentation', 'evil-copy-from-above',
]);

function writesPage(command) {
    return pageEdits.has(command) || editorActions[command]?.startsWith('editor.');
}

// Which-key should advertise only usable commands and their prefixes.
const readMaps = {};
for (const mode of ['NORMAL', 'VISUAL', 'EMACS']) {
    const map = readMaps[mode] = new Map();
    for (const [sequence, command] of orgMaps[mode]) {
        if (command && !writesPage(command)) bindSequence(map, sequence, command);
    }
}

const once = new Set(['evil-quit', 'kill-current-buffer', '+workspace/close-window-or-workspace',
    'org-capture', 'org-roam-capture', 'thymer/promote-selection', 'org-cycle', 'org-todo', 'org-toggle-checkbox', 'crux-duplicate-current-line-or-region']);
const pairs = {
    j: ['[[', ']]'], '(': ['(', ')'], ')': ['( ', ' )'], '[': ['[', ']'], ']': ['[ ', ' ]'],
    '{': ['{', '}'], '}': ['{ ', ' }'], '<': ['<', '>'], '>': ['< ', ' >'],
    ...Object.fromEntries([...`'\"*~=_/`].map(c => [c, [c, c]])),
};

const emacsNames = {
    ' ': 'SPC', 'M- ': 'M-SPC', Tab: 'TAB', 'S-Tab': '<backtab>', 'S-Enter': 'S-RET',
    'C-enter': 'C-<return>', 'C-S-enter': 'C-S-<return>', 'M-enter': 'M-RET',
    F12: '<f12>', 'S-F5': '<S-f5>', 'C-f9': 'C-<f9>', 'C-f10': 'C-<f10>',
    'M-arrowleft': 'M-<left>', 'M-arrowright': 'M-<right>', 'M-arrowup': 'M-<up>', 'M-arrowdown': 'M-<down>',
};

function emacsKey(key) {
    return emacsNames[key] ?? key;
}

const emacsMotions = {
    'C-b': 'Left', 'C-f': 'Right', 'C-p': 'Up', 'C-n': 'Down', 'C-a': 'Home', 'C-e': 'End',
    'M-b': 'WordLeft', 'M-f': 'WordRight', 'C-arrowleft': 'WordLeft', 'C-arrowright': 'WordRight',
    'C-v': 'PageDown', 'M-v': 'PageUp',
    ArrowLeft: 'Left', ArrowRight: 'Right', ArrowUp: 'Up', ArrowDown: 'Down', Home: 'Home', End: 'End',
};

// Each renderer loads one editor implementation. Resolve it once, after a
// real selection exists, without invoking candidate methods or getters.
let api;

function methodSources(instance) {
    const sources = Object.create(null);
    if (!instance) return sources;
    const descriptors = Object.getOwnPropertyDescriptors(Object.getPrototypeOf(instance));
    for (const [name, { value, get }] of Object.entries(descriptors)) {
        const fn = get ?? value;
        if (name !== 'constructor' && typeof fn === 'function') {
            sources[name] = Function.prototype.toString.call(fn).replace(/\s+/g, '');
        }
    }
    return sources;
}

function detectEditor(view) {
    const range = view.selection?._range;
    const position = range?.first_pos;
    return resolveEditor({
        view: methodSources(view),
        action: methodSources(view.action_handler),
        container: methodSources(view.container),
        selection: methodSources(view.selection),
        range: methodSources(range),
        position: methodSources(position),
        item: methodSources(position?.list_item),
    });
}

function resolveEditor(sources) {
    const keys = Object.create(null);
    // Minified names get reused for unrelated operations. Match the method's
    // domain terms and the calls it makes, never its spelling or table order.
    function bind(owner, patterns) {
        const methods = sources[owner];
        const entries = Object.entries(methods);
        for (const [role, pattern] of Object.entries(patterns)) {
            for (const [name, source] of entries) {
                const match = pattern.exec(source);
                if (!match) continue;
                if (keys[role]) throw new Error(`Ambiguous ${owner}.${role}`);
                keys[role] = name;
                // Named captures identify delegated operations on the same prototype.
                if (match.groups) {
                    for (const [callee, key] of Object.entries(match.groups)) {
                        if (!methods[key]) throw new Error(`Missing ${owner}.${callee}`);
                        keys[callee] = key;
                    }
                }
            }
            if (!keys[role]) throw new Error(`Missing ${owner}.${role}`);
        }
    }

    bind('action', {
        run: /\.startsWith\("nav\."\).*\.undoHandler\.storeRedoCaret\(\).*\.call\([\w$]+\.action_handler\)/,
        fold: /this\.sel\..*\.isCollapsed\(\).*=="item".*=="toggle".*=="fold".*=="unfold"/,
    });
    bind('view', {
        focus: /lastFocusedListView=this.*classList\.add\("listview-focus"\)/,
        blur: /this\.hasFocus\(\).*classList\.remove\("listview-focus"\)/,
        focusFirst: /=this\.(?<first>[\w$]+)\(\);returnthis\.selection\..*\(0\)\),!0}/,
        focusLast: /=this\.(?<last>[\w$]+)\(\);returnthis\.selection\..*\(-1\)\),!0}/,
        menu: /\.instance\.autocomplete;return.*\.isDestroyed\(\).*\.dropdown\?/,
        paste: /\.preventDefault\(\).*this\.selection\.isCollapsed\(\).*\.fromClipboardJSON\(.*\.thymerJson\)/,
        redraw: /minimal_redraw_callback_id=requestAnimationFrame\(this\.(?<draw>[\w$]+)\.bind\(this\)\)/,
    });
    bind('view', {
        paint: new RegExp(`this\\.isDestroyed\\(\\)\\|\\|\\(this\\.[\\w$]+\\(\\),this\\.${RegExp.escape(keys.draw)}\\(\\)\\)`),
    });
    bind('container', {
        writable: /return!\(this\.isDisabled\(\)\|\|this\.readonly.*this\.container_state\.is_trashed\)/,
    });
    bind('selection', {
        caret: /returnthis\._caret\.[\w$]+\(\)}/,
        canEdit: /return!\(this\.listview\..*&&\(!this\._range\..*\|\|this\._range\./,
        validRange: /returnthis\._range\.[\w$]+\(\)\|\|this\._range\.first_pos\.nudgeFromDeletedOrHidden\(\)/,
    });
    bind('range', {
        invalid: /return!!\(this\.first_pos\..*this\.first_pos!=this\.last_pos.*this\.last_pos\./,
        selectedText: /returnthis\.(?<singleLine>[\w$]+)\(\)\?this\.first_pos\.list_item\.[\w$]+\(this\.first_pos\..*this\.last_pos\./,
        items: /^\*[\w$]+\(\).*this\.first_pos\.list_item.*this\.last_pos\.list_item.*yield/,
        fragment: /\{returnthis\.[\w$]+\(this\.[\w$]+\(\)\)}$|if\(this\.isCollapsed\(\)\)returnnew[\w$]+\(\[\]\).*\.text_segments/,
        remove: /!this\.hasValidEndpoints\(\).*"expireddeletionrange"|\.isCollapsed\(\)\)returnnull;.*\?\.first_pos\.linespan.*\.entries\(\)/,
    });
    bind('selection', { range: new RegExp(`returnthis\\.${RegExp.escape(keys.validRange)}\\(\\)\\.[\\w$]+\\(\\)}`) });
    bind('position', {
        column: /this\.lr=="B".*this\.lr=="E".*returnthis\.linespan\.start_column\+this\.grapheme_offset/,
        link: /\["ref","link","linkobj"\]\.includes\(.*this\.linespan/,
    });
    bind('item', {
        previous: /^get.*this\.state\.is_deleted.*this\.state\.type=="document".*this\.parent_in_block/,
        next: /^get.*!this\.(?<block>[\w$]+)\(\)&&this\.firstChild\(\).*\.nextSibling\(\)/,
        parent: /this\.parent_in_block\|\|this\.parent_block}/,
        depth: /returnthis\.[\w$]+\(\)\?-1:0;.*this\.state\.overindent.*this\.parent_in_block/,
        visible: /this\.is_hidden\?!1:this\.isRenderableOrHidden\(\)/,
        editable: /this\.parent_container\..*this\.listview\.options\.disableTextEditing.*this\.isRef\(\)/,
        protected: /this\.state\.is_virtual\|\|this\.[\w$]+\(\)}/,
        foldable: /this\.parent_block\?\..*\?!1:!this\.[\w$]+\(\)&&this\.state\./,
        length: /if\(this\.(?<hasText>[\w$]+)\(\)&&!this\.[\w$]+\(\)\).*this\.linespans\.at\(-1\).*\.start_column\+.*\.grapheme_length/,
        grapheme: /ofthis\.linespans\).*\.grapheme_length\)return.*:null;.*\.grapheme_length}returnnull/,
        position: /=="B"\|\|[\w$]+=="E".*this\.linespans.*\.grapheme_length/,
        wholeLine: /return[\w$]+\.[\w$]+\(this,this,[\w$]+\)}/,
        itemMenu: /\.closeItemActionsOrDropActionsDropdown\(\).*\.openItemActionsDropdown\(/,
        setType: /\.is_deleted\|\|[\w$]+\.type==.*this\.listview\.[\w$]+\(.*"set_type"/,
    });
    return keys;
}

function editorFocused(view) {
    const input = globalThis.g_virtual_input;
    return !!view && input?.view === view && document.activeElement === input.$wrapper && view.hasFocus();
}

// Thymer positions are grapheme offsets, not JavaScript string indices.
class NoteEditor {
    static editable(view) {
        return view.container?.[api.writable]() && !view.options?.disableTextEditing && typeof view[api.paste] === 'function';
    }

    static focusedView(plugin, event, detached) {
        const input = globalThis.g_virtual_input;
        const view = detached ?? input?.view;
        if (!view || !input || input.is_composing || input.edit_context) return null;
        if (!detached && (!editorFocused(view) || input.$textarea !== event.composedPath()[0])) return null;
        if (!plugin.prepareEditor(view)) return null;
        if (view[api.menu]()?.dropdown || view.editorPanel?.searchResultDropdown ||
            document.body.classList.contains('is-cmdpal-open') ||
            document.querySelector('.modal-dialog:not(.hidden), .cmdpal--inline.active:not(.hidden)')) return null;
        const panel = plugin.ui.getActivePanel();
        const type = panel?.getType();
        if (!['edit_panel', 'search_panel', 'version_panel', 'static_text_panel'].includes(type) ||
            panel.getElement() !== view.editorPanel.node) return null;
        // Help pages use a synthetic universe without a workspace.
        if (type !== 'static_text_panel' && view.universe?.workspaceGuid !== plugin.workspaceGuid) return null;
        if (detached) {
            if (!view.selection[api.caret]()) return null;
            view[api.focus]();
            if (!editorFocused(view)) return null;
        }
        return { view, readOnly: type !== 'edit_panel' || !this.editable(view) };
    }

    static atCaret(view, event, allowReference = false) {
        const caret = view.selection[api.caret]();
        if (!caret || !view.selection[api.canEdit]() || !this.writableLine(caret.list_item)) return null;
        if (caret.list_item.isRef() ? !allowReference : !caret.linespan) return null;
        return new NoteEditor(view, caret, event);
    }

    static onLink(caret) {
        if (!caret) return false;
        if (caret.list_item.isRef() || caret.list_item.state.type === 'linkbtn') return true;
        const type = caret[api.link]()?.type;
        return type === 'ref' || type === 'link' || type === 'linkobj';
    }

    static followLink(view, repeat) {
        const caret = view.selection[api.caret]();
        if (!caret) return false;
        // A nearby reference can belong to the preceding character. Prefer
        // the span selected by the motion at a shared edge.
        const span = caret.linespan ?? caret[api.link]();
        const type = span?.type;
        if (type === 'link' || type === 'linkobj') {
            const anchor = span.$node;
            if (!repeat && anchor instanceof HTMLAnchorElement && anchor.hasAttribute('href') &&
                /^(https?:|ftp:|mailto:|tel:|sms:)$/.test(anchor.protocol)) {
                window.open(anchor.href, '_blank', 'noopener,noreferrer');
            }
            return true;
        }
        const item = caret.list_item;
        if (type !== 'ref' && !item.isRef()) return false;
        if (repeat) return true;
        const target = type === 'ref' ? span.text_segments[span.segment_index + 1] : item.state.itemref?.guid;
        const guid = typeof target === 'string' ? target : target?.guid;
        if (guid) view.editorPanel._().openItemWithHighlight(guid, false, target.viewId);
        return true;
    }

    static directions = { h: 'nav.left', j: 'nav.down', k: 'nav.up', l: 'nav.right' };

    static navigate(view, event, motion, count = 1) {
        const action = this.directions[motion];
        for (let i = 0; i < count && editorFocused(view); i++) {
            view.action_handler[api.run]('', action, event);
        }
    }

    static foldedBlock(item) {
        return item?.is_folded && item[api.block]();
    }

    static navigable(item) {
        return item?.[api.visible]() && (NoteEditor.foldedBlock(item) ||
            (item[api.hasText]() && (!NoteEditor.editable(item.listview) || NoteEditor.writableLine(item))));
    }

    static writableLine(item) {
        return item?.[api.visible]() && !item[api.protected]() && !item.table_helper &&
            (item.isRef() ? !!item.state.props.itemref : item[api.editable]());
    }

    static writable(item) {
        return NoteEditor.writableLine(item) && !item.isRef();
    }

    constructor(view, caret, event, readOnly = false) {
        this.readOnly = readOnly;
        this.view = view;
        this.event = event;
        this.item = caret.list_item;
        this.col = caret[api.column]();
        this.length = this.item[api.length]();
    }

    focused() { return editorFocused(this.view); }
    get collapsed() { return this.view.selection.isCollapsed(); }
    point(col = this.col) { return { item: this.item, col }; }
    action(name) { this.view.action_handler[api.run]('', name, this.event); }
    panelGrid() {
        for (let node = this.view.editorPanel; node; node = node.parent) {
            if (node.node?.classList.contains('panels-grid')) return node;
        }
        return null;
    }

    promoteSelection() {
        // The global new-page shortcut creates a blank page if the selection
        // isn't usable. Open just its selection picker, never that fallback.
        const selection = this.view.selection;
        const title = selection[api.range]()[api.selectedText]()?.trim();
        if (!title) return false;
        this.item[api.itemMenu]('new_in_collection', selection[api.caret](), { newItemTitle: title, forceOwnInput: true });
        return true;
    }

    menu(category) {
        this.item[api.itemMenu]('handle', null, { onAfterCreated: menu => menu.preselectCategory(category) });
    }

    backlinks() {
        const footer = this.view.editorPanel.backrefsFooter;
        const toggle = footer?.node?.querySelector('.id--references-toggle');
        if (toggle?.getClientRects().length) toggle.click();
        else if (footer?.canShowFromCommandPalette()) footer.showFromCommandPalette();
    }

    toggleType(type) {
        if (!this.collapsed || !['text', type].includes(this.item.state.type)) return;
        this.view.undoHandler.newUndoChunk();
        this.setType(this.item, this.item.state.type === type ? 'text' : type);
    }

    setType(item, type) {
        if (type === 'heading') item.setHeadingSize(1);
        item[api.setType](type);
        this.goItem(item, Math.min(this.col, item[api.length]()));
    }

    fold(operation, scope = 'item') {
        if (!this.collapsed) return;
        // Direct folds bypass the native action dispatcher's redraw request.
        const parent = this.item.parent_block;
        const target = scope === 'item' && parent?.state.type === 'block' && !this.item[api.foldable]() ? parent : this.item;
        const closed = NoteEditor.foldedBlock(target);
        this.view.action_handler[api.fold](target, operation, scope);
        if (closed && !target.is_folded) this.goItem(target.firstChild());
        this.view[api.redraw]();
    }

    goItem(item, col = 0) {
        if (NoteEditor.navigable(item)) this.select(item[api.position](col));
    }

    outline(key) {
        switch (key) {
            case 'q': case 't': this.action('nav.foldContainer'); break;
            case 'a': this.action('nav.unfoldContainer'); break;
            case 'c': case 'd': this.fold('fold'); break;
            case 'l': this.fold('fold', 'children'); break;
            case 'e': case 'i': this.fold('unfold'); break;
            case 's': case 'k': this.fold('unfold'); this.fold('unfold', 'descendants'); break;
            case 'u': this.goItem(this.item[api.parent]()); break;
            case 'b': case 'f': case 'n': case 'p': {
                const previous = key === 'p' || key === 'b';
                const peer = key === 'b' || key === 'f';
                const level = this.item[api.depth]();
                let item = this.item;
                while ((item = item[previous ? api.previous : api.next])) {
                    if (!item[api.visible]()) continue;
                    if (peer && item[api.depth]() < level) break;
                    if (peer ? item[api.depth]() === level : item.state.type === 'heading' || item.firstChild()) {
                        this.goItem(item);
                        break;
                    }
                }
                break;
            }
            case 'o': {
                const path = new Set();
                for (let i = this.item; i && !path.has(i); i = i[api.parent]()) path.add(i);
                for (const item of this.item.parent_container.getItems()) {
                    if (item[api.visible]() && item.firstChild() && !path.has(item)) {
                        this.view.action_handler[api.fold](item, 'fold', 'item');
                    }
                }
                this.view[api.redraw]();
                break;
            }
            case ';': {
                this.openBelow(false);
                const item = this.view.selection[api.caret]()?.list_item;
                if (item !== this.item && NoteEditor.writable(item) && !item[api.length]()) this.setType(item, 'heading');
                return false;
            }
            case 'z': return false;
        }
        return true;
    }

    pageLines(fraction) {
        const height = this.item.$node?.getBoundingClientRect().height || 24;
        return Math.max(1, Math.round(this.view.$scroll_container.clientHeight * Math.abs(fraction) / height));
    }

    static isResultGroup(item) {
        return item?.state.is_virtual && item.state.type === 'heading' && item.firstChild();
    }

    static resultGroup(item) {
        // Flat results are references too, but have no virtual heading parent.
        const group = item.state.type === 'heading' ? item : item[api.parent]();
        return NoteEditor.isResultGroup(group) ? group : null;
    }

    foldGroup(group, command) {
        // Thymer moves to the first result on every container fold. Keep the
        // current match when it stays visible, otherwise land on its heading.
        if (command.endsWith(' all')) {
            if (command === 'fold all') this.action('nav.foldContainer');
            else if (command === 'unfold all') this.action('nav.unfoldContainer');
            else this.action('nav.toggleFoldContainer');
            if (group) this.focusResult(group.is_folded ? group : this.item);
            return;
        }
        if (!group) return this.fold(command.split(' ')[0]);
        if (command === 'fold group' && group.is_folded) return;
        if (command === 'unfold group' && !group.is_folded) return;

        // Move off a match before hiding it, keeping navigation and Peek in sync.
        if (this.item !== group || !this.collapsed) this.focusResult(group);
        this.action('nav.toggleFold');
    }

    focusResult(target) {
        const panel = this.view.editorPanel;
        panel.focusSearchResult(target);
        if (panel._()?.hasNavigationPreview()) panel.previewSearchResult(target);
    }

    browseRows(delta, line) {
        const panel = this.view.editorPanel;
        if (!panel.focusSearchResult) {
            if (line) this.buffer(line === Infinity, line === Infinity ? null : line);
            else NoteEditor.navigate(this.view, this.event, delta > 0 ? 'j' : 'k', Math.abs(delta));
            return;
        }
        // A wrapped match is one result. Keep Peek following the focused row.
        const rows = this.view.getItems().filter(item => item[api.visible]() && panel.getSearchResultGuid(item));
        if (!rows.length) return;
        const index = line ? line - 1 : rows.indexOf(this.item) + delta;
        this.focusResult(rows[Math.max(0, Math.min(rows.length - 1, index))]);
    }

    scroll(fraction) {
        NoteEditor.navigate(this.view, this.event, fraction > 0 ? 'j' : 'k', Math.min(100, this.pageLines(fraction)));
    }

    scrollLine(command) {
        const line = this.item.$node;
        if (!line) return;
        if (command === 'recenter-top-bottom') line.scrollIntoView({ block: 'center' });
        else this.view.$scroll_container.scrollBy(0, line.getBoundingClientRect().height * (command.endsWith('up') ? -1 : 1));
    }

    copyAbove() {
        const previous = NoteEditor.adjacent(this.item, true);
        if (previous && this.collapsed && this.col < previous[api.length]()) {
            const text = previous[api.grapheme](this.col);
            if (text) this.view[api.paste](this.event, { text });
        }
    }

    symbol() {
        const word = i => i >= 0 && i < this.length && /[\p{L}\p{N}_-]/u.test(this.item[api.grapheme](i) ?? '');
        let left = this.col, right = left;
        while (word(left - 1)) left--;
        while (word(right)) right++;
        if (left === right) return false;
        this.select(this.item[api.position](left), this.item[api.position](right, 'R'));
        return true;
    }

    find(text, reverse) {
        const step = reverse ? -1 : 1;
        for (let item = this.item; item; item = item[reverse ? api.previous : api.next]) {
            if (!NoteEditor.navigable(item) || !item[api.hasText]()) continue;
            const last = item[api.length]() - text.length;
            const start = item === this.item ? this.col + step : reverse ? last : 0;
            for (let i = reverse ? Math.min(start, last) : start; i >= 0 && i <= last; i += step) {
                if (item[api.grapheme](i) === text[0] && item[api.grapheme](i + 1) === text[1]) return this.goItem(item, i);
            }
        }
    }

    changePair([left, right], replacement) {
        let start = this.col, end = this.col;
        const matches = (i, text) => i >= 0 && i + text.length <= this.length &&
            [...text].every((c, n) => this.item[api.grapheme](i + n) === c);
        while (start >= 0 && !matches(start, left)) start--;
        if (start < 0) return;
        end = Math.max(end, start + left.length);
        while (end < this.length && !matches(end, right)) end++;
        if (end === this.length) return;
        this.select(this.item[api.position](start), this.item[api.position](end + right.length, 'R'));
        this.transform('wrap', replacement, left.length, right.length);
    }

    transform(op, pair, trimStart = 0, trimEnd = 0) {
        // Keep formatting, references and the editor's own undo transaction.
        const range = this.view.selection[api.range]();
        if (range[api.invalid]() || !range[api.singleLine]() || !range.first_pos.linespan || !range.last_pos.linespan) return;
        const data = range[api.fragment]();
        const fragment = data.items[0];
        if (!fragment?.text_segments?.length) return;
        // A full-line fragment can share its segment array with the live item.
        const segments = fragment.text_segments.slice();
        fragment.text_segments = segments;
        if (op === 'duplicate') {
            this.select(range.last_pos);
        } else if (op === 'wrap') {
            if (trimStart || trimEnd) {
                const last = segments.length - 1;
                if (typeof segments[1] !== 'string' || typeof segments[last] !== 'string' ||
                    segments[1].length < trimStart || segments[last].length < trimEnd) return this.collapse();
                segments[1] = segments[1].slice(trimStart);
                segments[last] = segments[last].slice(0, -trimEnd);
            }
            if (pair[0]) segments.unshift('text', pair[0]);
            if (pair[1]) segments.push('text', pair[1]);
        } else {
            for (let i = 0; i < segments.length; i += 2) {
                if (!['text', 'strong', 'emphasize', 'code'].includes(segments[i])) continue;
                const s = segments[i + 1];
                segments[i + 1] = op === 'upper' ? s.toUpperCase() : op === 'lower' ? s.toLowerCase() :
                    s.toLowerCase().replace(/\p{L}[\p{L}\p{N}]*/gu, word => word[0].toUpperCase() + word.slice(1));
            }
        }
        this.view[api.paste](this.event, { thymerJson: JSON.stringify(data) });
    }

    select(a, b = a) { this.view.setSelectionRange(a, b); }
    goto(col) { this.select(this.item[api.position](Math.min(this.length, Math.max(0, col)))); }
    collapse() { this.goto(this.col); }
    span(start, end) {
        const left = Math.max(0, this.col + start), right = Math.min(this.length, this.col + end);
        if (left < right) this.select(this.item[api.position](left), this.item[api.position](right, 'R'));
    }
    buffer(bottom, number, extend = false) {
        // Native docStart/docEnd stop at the current line or section on the first press.
        const items = this.item.parent_container.getItems();
        const visible = NoteEditor.navigable;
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
        const end = target[api.position](bottom ? -1 : 0);
        if (extend) {
            const range = this.view.selection[api.range]();
            this.select(range.inverted ? range.last_pos : range.first_pos, end);
        } else this.select(end);
    }

    eraseChordKey(col, key, escape) {
        if (this.item[api.grapheme](col) !== key) return false;
        // Remove the first typed key within its undo group, not as another edit.
        const Range = this.view.selection[api.range]().constructor;
        const range = new Range(this.item[api.position](col), this.item[api.position](col + 1, 'R'));
        if (range[api.invalid]() || range.first_pos[api.column]() !== col || range.last_pos[api.column]() !== col + 1) return false;
        range[api.remove]();
        this.goto(escape ? col - 1 : col);
        this.view.undoHandler.newUndoChunk();
        return true;
    }

    toEnd() { this.span(0, this.length - this.col); }
    indent() {
        let i = 0;
        while (i < this.length && /\s/u.test(this.item[api.grapheme](i))) i++;
        return i;
    }

    static adjacent(item, backward, linewise = false) {
        const next = item[backward ? api.previous : api.next];
        const allowed = linewise ? this.writableLine(next) : this.writable(next);
        return allowed && next.parent_block === item.parent_block && next[api.depth]() === item[api.depth]() ? next : null;
    }

    static nextVisible(item, backward) {
        const direction = backward ? api.previous : api.next;
        let next = item[direction];
        while (next && !NoteEditor.navigable(next)) next = next[direction];
        return next;
    }

    lines(count, backward = false, keepLine = false) {
        let end = this.item;
        for (let i = 1; i < count; i++) {
            const next = this.readOnly ? NoteEditor.nextVisible(end, backward) : NoteEditor.adjacent(end, backward, !keepLine);
            if (!next) break;
            end = next;
        }
        const a = backward ? end : this.item, b = backward ? this.item : end;
        if (keepLine) this.select(a[api.position](0), b[api.position](-1));
        else this.select(a[api.wholeLine]().first_pos, b[api.wholeLine]().last_pos);
    }

    static embedded(item, col) {
        return col < item[api.length]() && item[api.grapheme](col) == null;
    }

    static kind(item, col) {
        const ch = item[api.grapheme](col);
        // Each embedded object is one word, even without a space between links.
        return ch == null ? col : /\s/u.test(ch) ? 'space' : /[\p{L}\p{N}_]/u.test(ch) ? 'word' : 'punct';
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

    target(motion, count, point = this.point(), includeCurrent = false) {
        let { item, col, row = 0 } = point;
        const length = item[api.length]();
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
                const next = this.readOnly ? NoteEditor.nextVisible(item, motion === 'k') : NoteEditor.adjacent(item, motion === 'k');
                if (!next) break;
                item = next;
                row += motion === 'k' ? -1 : 1;
                col = Math.min(item[api.length](), col);
            } else if (motion === 'b') {
                while (col && kind(col - 1) === 'space') col--;
                const group = col && kind(col - 1);
                while (col && kind(col - 1) === group) col--;
            } else if (motion === 'w' || motion === 'e') {
                if (motion === 'e' && col < length && !(includeCurrent && i === 0)) col++;
                if (motion === 'e') while (col < length && kind(col) === 'space') col++;
                const group = col < length && kind(col);
                while (col < length && kind(col) === group) col++;
                if (motion === 'w') while (col < length && kind(col) === 'space') col++;
                if (motion === 'e' && col) col--;
            } else if (/^[fFtT].$/u.test(motion)) {
                const step = /[FT]/.test(motion[0]) ? -1 : 1;
                do { col += step; } while (col >= 0 && col < length && item[api.grapheme](col) !== motion.slice(1));
                if (col < 0 || col >= length) return null;
                if (i === count - 1 && /[tT]/.test(motion[0])) col -= step;
            } else return null;
        }
        return { item, col, row };
    }

    motion(motion, count, select, change = false) {
        if (!select) {
            // Crossing a row must work in both directions, including from plain text.
            if (motion === 'w' || motion === 'b' || motion === 'e') return this.moveWord(motion, count);
            if (motion === '$' && NoteEditor.foldedBlock(this.item)) return this.select(this.item[api.position](-1));
            if ((motion === 'h' || motion === 'l') &&
                (NoteEditor.foldedBlock(this.item) || NoteEditor.onLink(this.view.selection[api.caret]()) ||
                    (motion === 'l' && this.col === this.length))) {
                return NoteEditor.navigate(this.view, this.event, motion, count);
            }
        }
        if (change && motion === 'w' && this.col < this.length && NoteEditor.kind(this.item, this.col) !== 'space') motion = 'e';
        const includeCurrent = change || (motion === 'e' && NoteEditor.embedded(this.item, this.col));
        const end = this.target(motion, count, this.point(), includeCurrent);
        if (!end) return;
        if (!select) return this.goto(Math.min(end.col, Math.max(0, this.length - 1)));
        const inclusive = motion === 'e' || /^[fFtT]/.test(motion);
        this.span(Math.min(0, end.col - this.col), Math.max(0, end.col - this.col) + Number(inclusive));
    }

    moveWord(motion, count) {
        let { item, col } = this;
        const backward = motion === 'b';
        // The right edge shares a column with the next glyph. Resume from
        // the object itself so repeated e and counted e visit the same ends.
        if (NoteEditor.foldedBlock(item)) {
            const atEnd = this.view.selection[api.caret]().lr === 'E';
            if ((backward && atEnd) || (motion === 'e' && !atEnd)) count--;
        } else if (motion === 'e') {
            if (col > 0 && this.view.selection[api.caret]().grapheme_offset && NoteEditor.embedded(item, col - 1)) col--;
            else if (NoteEditor.embedded(item, col)) count--;
        }
        for (let i = 0; i < count; i++) {
            const end = this.target(motion, 1, { item, col });
            if (backward ? end.col < col : end.col > col && end.col < item[api.length]()) {
                col = end.col;
                continue;
            }
            // Only cursor motion can cross rows here, never an operator.
            const next = NoteEditor.nextVisible(item, backward);
            if (!next) {
                col = backward ? 0 : Math.max(0, item[api.length]() - 1);
                break;
            }
            item = next;
            if (backward) col = this.target('b', 1, { item, col: item[api.length]() }).col;
            else if (motion === 'e') col = this.target('e', 1, { item, col: -1 }).col;
            else {
                col = 0;
                while (col < item[api.length]() && NoteEditor.kind(item, col) === 'space') col++;
            }
        }
        if (motion === 'e' && NoteEditor.embedded(item, col)) this.select(item[api.position](col + 1, 'R'));
        else this.goItem(item, motion === 'e' && NoteEditor.foldedBlock(item) ? -1 : col);
    }

    visual({ mode, anchor, head }) {
        const a = anchor.item, b = head.item;
        const reverse = a === b ? head.col < anchor.col : head.row < 0;
        if (mode === 'LINE') {
            const first = a[api.wholeLine](), last = b[api.wholeLine]();
            this.select(reverse ? first.last_pos : first.first_pos, reverse ? last.first_pos : last.last_pos);
        } else {
            this.select(a[api.position](Math.min(a[api.length](), anchor.col + Number(reverse))),
                b[api.position](Math.min(b[api.length](), head.col + Number(!reverse))));
        }
        // The forward endpoint is exclusive. Its glyph can have a different
        // width or even be on the following wrapped row.
        const caret = this.view.selection._caret?.$caret;
        if (!caret) return;
        const last = b[api.length]() - 1;
        const active = !reverse && last >= 0 && b[api.position](mode === 'LINE' ? last : Math.min(head.col, last));
        const end = this.view.selection[api.caret]();
        if (!active?.linespan?.$node?.isConnected || !end?.linespan?.$node?.isConnected) {
            caret.dataset.doomCursor = 'hollow';
            return;
        }
        const glyph = active.getBoundingClientRect(), edge = end.getBoundingClientRect();
        // Thymer replaces the caret's inline style on every paint. Inherit the
        // geometry instead of depending on typed CSS attr() support.
        const style = caret.parentElement.style;
        style.setProperty('--doom-glyph-width', `${glyph.width}px`);
        style.setProperty('--doom-glyph-offset', `${glyph.left - edge.left}px ${glyph.top - edge.top}px`);
        caret.dataset.doomCursor = 'hollow-end';
    }

    apply(op) {
        // Thymer treats a collapsed cut as an entire item, including folded children.
        const selection = this.view.selection;
        if (this.collapsed || !this.focused() || (this.readOnly ? op !== 'y' : !selection[api.canEdit]())) return null;
        const range = selection[api.range]();
        if (!range || range[api.invalid]()) return null;
        const a = range.first_pos, b = range.last_pos;
        const line = a.lr === 'B' && b.lr === 'E';
        const structural = line || a.list_item !== b.list_item;
        if (!line && (!a.linespan || !b.linespan)) return this.collapse();
        if (!this.readOnly) {
            for (const item of range[api.items]()) {
                const allowed = line ? NoteEditor.writableLine(item) : NoteEditor.writable(item);
                if (!allowed || item.parent_block !== a.list_item.parent_block ||
                    (structural && (item.is_folded || item.firstChild() || item[api.depth]() !== a.list_item[api.depth]()))) {
                    // Don't leave a rejected selection for the next typed character to replace.
                    this.collapse();
                    return null;
                }
            }
        }
        const clip = { line, thymerJson: JSON.stringify(range[api.fragment]()) };
        if (op === 'y') this.select(a.list_item[api.position](a[api.column]()));
        else {
            const next = line && NoteEditor.adjacent(b.list_item, false);
            this.action('editor.deleteLine');
            if (next && this.focused() && NoteEditor.writable(next)) this.select(next[api.position](0));
        }
        return clip;
    }

    paste(clip, position) {
        if (!this.collapsed || !this.focused()) return;
        if (position !== 'caret') {
            if (clip.line) this.goto(position === 'p' ? this.length : 0);
            else if (position === 'p') this.goto(this.col + 1);
        }
        this.view[api.paste](this.event, clip);
    }

    replace(char) {
        if (!this.collapsed || this.col === this.length) return;
        this.span(0, 1);
        if (!this.collapsed && this.view.selection[api.canEdit]()) this.view[api.paste](this.event, { text: char });
    }

    openBelow(stay) {
        if (!this.collapsed) return;
        if (!stay) this.goto(this.length);
        const input = globalThis.g_virtual_input.$textarea;
        input.dispatchEvent(new InputEvent('beforeinput', { inputType: 'insertLineBreak', cancelable: true, bubbles: true }));
        if (stay && this.focused()) this.action('nav.left');
    }
}
