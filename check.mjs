#!/usr/bin/env node
import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';

const usage = `Usage: node check.mjs [--emacs] [--client FILE] [--hyprland FILE] [shortcuts.jsonc]
Checks the plugin package and optional Linux shortcut profile against Thymer.
--emacs compares bindings with a running Doom instance in a temporary Org buffer.
--client uses a local copy of Thymer's public js/frontend/app-*.js bundle.
--hyprland checks a Hyprland Nix file instead of the current session.`;
const read = path => readFileSync(path, 'utf8');
const warn = message => console.error(`warning: ${message}`);
function error(message) {
    console.error(`error: ${message}`);
    process.exitCode = 1;
}

function download(url) {
    return execFileSync('curl', ['-fsSL', '--max-time', '15', url], {
        encoding: 'utf8', maxBuffer: 12 * 1024 * 1024,
    });
}

function registry(file) {
    let source;
    if (file) {
        source = read(file);
    } else {
        const base = 'https://login.thymer.com/';
        const script = download(base).match(/src=["']\/?(js\/frontend\/app-[\w-]+\.js)["']/);
        if (!script) throw new Error(`No client script found at ${base}`);
        source = download(base + script[1]);
    }

    // The minified bundle contains separate Windows/Linux and macOS arrays,
    // followed by actions without default keys. Only decode data literals.
    const tables = source.match(/\[\{action:"panel\.rename_inline",.*?\}\]/g);
    const desktop = tables?.find(table => table.includes('key:"Ctrl+Z"'));
    const optional = source.match(/\["panel\.close","global\.close_all_panels",.*?\]/);
    if (!desktop || !optional) throw new Error('Unrecognized Thymer shortcut tables');
    const defaults = JSON.parse(desktop.replace(/([{,])(action|key|alt|runtime):/g, '$1"$2":'));
    const names = new Map();
    for (const action of [...defaults.map(row => row.action), ...JSON.parse(optional[0])]) {
        names.set(action.toLowerCase(), action);
    }
    return { names, defaults: defaults.filter(row => !row.runtime || row.runtime === 'electron') };
}

const modifiers = { Meta: 64, Ctrl: 4, Alt: 8, Shift: 1 };
const keyNames = 'Escape Enter Tab Space Backspace Delete ArrowUp ArrowDown ArrowLeft ArrowRight Home End PageUp PageDown F1 F2 F3 F4 F5 F6 F7 F8 F9 F10 F11 F12 NumpadEnter Insert'.split(' ');
const keys = new Map(keyNames.map(name => [name.toLowerCase(), name]));
keys.set('copy', 'C').set('cut', 'X').set('paste', 'V');

function chord(mask, key) {
    return [...Object.keys(modifiers).filter(mod => mask & modifiers[mod]), key].join('+');
}

function normalize(text) {
    const parts = text.split('+').map(part => part.trim().toLowerCase());
    const key = parts.pop();
    const name = key.length === 1 && !/\p{So}/u.test(key) ? key.toUpperCase() : keys.get(key);
    if (!name) throw new Error(`invalid key in "${text}"`);
    let mask = 0;
    for (const part of parts) {
        const mod = Object.keys(modifiers).find(name => name.toLowerCase() === part);
        if (!mod) throw new Error(`invalid modifier in "${text}" (use Meta, Ctrl, Alt or Shift)`);
        mask |= modifiers[mod];
    }
    return chord(mask, name);
}

function parse(file, text) {
    const bindings = new Map();
    const disabled = [];
    if (/^\s*\{\s*\}\s*$/.test(text)) return { bindings, disabled };
    // Thymer parses one pair per line, preserving repeated action names and literal backslashes.
    const pair = /^(?:"([^"]*)"|'([^']*)')\s*:\s*(?:"([^"]*)"|'([^']*)')\s*,?\s*(?:\/\/.*)?$/;
    for (const [index, raw] of text.split('\n').entries()) {
        const line = raw.trim();
        if (!line || line.startsWith('//') || line === '{' || line === '}') continue;
        const where = `${file}:${index + 1}`;
        const match = line.match(pair);
        if (!match) {
            error(`${where}: expected one "scope.action": "key" pair`);
            continue;
        }
        const action = match[1] ?? match[2];
        const value = match[3] ?? match[4];
        if (!action && !value) error(`${where}: action and key cannot both be empty`);
        else if (!value) disabled.push({ action, where });
        else {
            try {
                const key = normalize(value);
                const previous = bindings.get(key);
                if (previous) error(`${where}: ${key} already assigned at ${previous.where} (${previous.action || 'unbind'})`);
                else bindings.set(key, { action, where });
            } catch (e) {
                error(`${where}: ${e.message}`);
            }
        }
    }
    return { bindings, disabled };
}

function checkActions({ bindings, disabled }, { names, defaults }) {
    const assigned = new Set();
    for (const { action, where } of [...bindings.values(), ...disabled]) {
        if (!action) continue;
        if (/^plugin\.(?:(?:editor|nav)\.)?[^.]+$/.test(action)) warn(`${where}: plugin action not verified: ${action}`);
        else if (!names.has(action.toLowerCase())) error(`${where}: unknown action "${action}"`);
        else if (names.get(action.toLowerCase()) !== action) error(`${where}: use "${names.get(action.toLowerCase())}" (dispatch is case-sensitive)`);
    }
    // A stock action can have several rows or an alternate key. Warn only
    // when none of those bindings survive and the user supplied no replacement.
    const displaced = new Map();
    for (const { action } of bindings.values()) assigned.add(action);
    for (const { action, key, alt } of defaults) {
        if (!bindings.has(key) || (alt && !bindings.has(alt))) assigned.add(action);
        else displaced.set(action, key);
    }
    for (const [action, key] of displaced) {
        if (!assigned.has(action)) warn(`${bindings.get(key).where}: ${key} displaces ${action} without a replacement`);
    }
}

function liveBinds() {
    const query = (args, env) => JSON.parse(execFileSync('hyprctl', args, { env, encoding: 'utf8', stdio: 'pipe', timeout: 2000 }));
    let env = process.env;
    if (!env.HYPRLAND_INSTANCE_SIGNATURE) {
        const instances = query(['instances', '-j'], env);
        const matches = instances.filter(row => !env.WAYLAND_DISPLAY || row.wl_socket === env.WAYLAND_DISPLAY);
        if (matches.length !== 1 || !matches[0].instance) throw new Error('cannot identify the active instance');
        env = { ...env, HYPRLAND_INSTANCE_SIGNATURE: matches[0].instance };
    }
    const binds = query(['-j', 'binds'], env);
    if (!Array.isArray(binds) || !binds.length) throw new Error('no live binds returned');
    return binds;
}

function configuredBinds(file) {
    const nix = read(file);
    const mod = nix.match(/^\s*"\$mod"\s*=\s*"(\w+)"/m)?.[1];
    const bits = { SUPER: 64, CTRL: 4, ALT: 8, SHIFT: 1 };
    const binds = [];
    for (const [, body] of nix.matchAll(/^\s*bind\w*\s*=\s*\[([\s\S]*?)^\s*\];/gm)) {
        for (const [, mods, key, description] of body.matchAll(/^[ \t]*(?:"|'')([^,\n]*),\s*([^,\n]+),\s*([^,\n]+)/gm)) {
            const parts = mods.replace('$mod', mod).toUpperCase().split(/[ _]+/).filter(Boolean);
            const modmask = parts.reduce((mask, part) => mask | bits[part], 0);
            if (parts.some(part => !bits[part])) warn(`unrecognized Hyprland modifiers: ${mods}`);
            else binds.push({ key: key.trim(), modmask, description });
        }
    }
    if (!binds.length) throw new Error('no literal binds found in hyprland.nix');
    return binds;
}

function checkHyprland(bindings, pluginKeys, binds) {
    const symbols = {
        return: 'Enter', kp_enter: 'NumpadEnter', prior: 'PageUp', next: 'PageDown', page_up: 'PageUp', page_down: 'PageDown',
        left: 'ArrowLeft', right: 'ArrowRight', up: 'ArrowUp', down: 'ArrowDown', bracketleft: '[', bracketright: ']',
        grave: '`', apostrophe: "'", semicolon: ';', backslash: '\\', minus: '-', equal: '=', slash: '/', comma: ',', period: '.',
    };
    const reserved = new Map();
    for (const { key, modmask, description, dispatcher, keycode } of binds) {
        if (!key || keycode || !Number.isInteger(modmask)) {
            warn(`unchecked Hyprland bind: ${description || dispatcher || keycode}`);
            continue;
        }
        const sym = key.toLowerCase();
        const name = symbols[sym] ?? keys.get(sym) ?? key.toUpperCase();
        reserved.set(chord(modmask, name), description || dispatcher);
    }
    for (const [key, { action, where }] of bindings) {
        if (!action) continue;
        // Hyprland reports base keysyms, Thymer sees shifted punctuation (US layout).
        const offset = '~!@#$%^&*()_+{}:"|<>?'.indexOf(key.at(-1));
        const physical = key.includes('Shift+') && offset >= 0 ? key.slice(0, -1) + "`1234567890-=[];'\\,./"[offset] : key;
        if (reserved.has(physical)) error(`${where}: ${key} conflicts with Hyprland (${reserved.get(physical)})`);
    }
    for (const [key, sequence] of pluginKeys) {
        if (reserved.has(key)) error(`${sequence}: ${key} conflicts with Hyprland (${reserved.get(key)})`);
    }
    console.log(`${bindings.size} custom chords; ${reserved.size} distinct Hyprland binds`);
}

function physicalKey(stroke) {
    const parts = stroke.replace(/^<S-(f\d+)>$/, 'S-<$1>').split('-');
    const key = parts.pop();
    const names = { SPC: 'Space', RET: 'Enter', TAB: 'Tab', '<backtab>': 'Tab', '<return>': 'Enter',
        '<up>': 'ArrowUp', '<down>': 'ArrowDown', '<left>': 'ArrowLeft', '<right>': 'ArrowRight', '<': ',', '>': '.' };
    const shift = parts.includes('S') || /^[A-Z<>]$/.test(key) || key === '<backtab>';
    const mask = (parts.includes('C') ? 4 : 0) | (parts.includes('M') ? 8 : 0) | Number(shift);
    return chord(mask, names[key] ?? key.replace(/^<(f\d+)>$/, '$1').toUpperCase());
}

function checkEmacs() {
    const source = read(new URL('plugin.js', import.meta.url));
    const bindings = JSON.parse(source.match(/^const orgBindings = (\[[\s\S]*?\n\]);/m)[1]);
    const chords = JSON.parse(source.match(/^const chordBindings = (\{[\s\S]*?\n\});/m)[1]);
    const modes = { n: 'normal', i: 'insert', v: 'visual', e: 'emacs' };
    const checks = [];
    const groups = [];
    const pluginKeys = new Map();
    for (const [state, mode] of Object.entries(modes)) {
        const keys = new Map();
        for (const [states, command, ...sequences] of bindings) {
            if (!states.includes(state)) continue;
            for (let sequence of sequences) {
                if (state === 'i' || state === 'e') {
                    sequence = sequence.replace(/^SPC m /, 'M-SPC m ').replace(/^SPC /, 'C-c ');
                }
                if (keys.has(sequence)) error(`${mode}: duplicate sequence ${sequence}`);
                for (const stroke of sequence.split(' ')) pluginKeys.set(physicalKey(stroke), sequence);
                keys.set(sequence, command);
                // Thymer-only shortcuts must remain unbound in Doom.
                checks.push({ mode, sequence, command: command.startsWith('thymer/') ? 'nil' : command });
            }
        }
        for (const sequence of keys.keys()) {
            for (const match of sequence.matchAll(/ /g)) {
                if (keys.has(sequence.slice(0, match.index))) error(`${mode}: shadowed sequence ${sequence}`);
            }
        }
        for (const [pair, name] of Object.entries(chords)) {
            const command = name.startsWith('avy-') && 'nv'.includes(state) ? `evil-${name}` : name;
            for (const sequence of new Set([pair, pair[1] + pair[0]])) {
                checks.push({ mode, sequence, command });
                keys.set(`chord:${sequence}`, command);
                for (const key of sequence) pluginKeys.set(physicalKey(key), sequence);
            }
        }
        groups.push(`(${mode} ${[...keys.keys()].map(k => JSON.stringify(k)).join(' ')})`);
    }
    // Ask Evil to compose its minor-mode and buffer-local maps. Reading
    // global-map or a literal map! form alone misses Org and Company overrides.
    const expression = `(with-temp-buffer
      (org-mode) (evil-local-mode 1)
      (mapconcat (lambda (group)
        (evil-change-state (car group))
        (mapconcat (lambda (k)
          (let* ((sequence (cond
                    ((string-prefix-p "chord:" k) (vconcat '(key-chord) (substring k 6)))
                    ((string-prefix-p ",, " k) (vconcat '(key-chord 44 44) (kbd (substring k 3))))
                    (t (kbd k))))
                 (binding (key-binding sequence)))
            (cond ((keymapp binding) \"prefix\") ((symbolp binding) (symbol-name binding)) (t \"lambda\"))))
          (cdr group) \" \"))
        '(${groups.join(' ')}) \" \"))`;
    const reply = execFileSync('emacsclient', ['--eval', expression], { encoding: 'utf8', timeout: 10000 });
    const resolved = JSON.parse(reply).split(' ');
    if (resolved.length !== checks.length) throw new Error('Incomplete keymap response from Emacs');
    for (const [i, { mode, sequence, command }] of checks.entries()) {
        if (resolved[i] !== command) error(`${mode}: ${sequence} resolves to ${resolved[i]}, expected ${command}`);
    }
    const local = checks.filter(check => check.command === 'nil').length;
    console.log(`${checks.length - local} Org key/state lookups; ${local} Thymer-only collision checks`);
    return pluginKeys;
}

function checkPackage() {
    const manifest = JSON.parse(read(new URL('thymer-plugin.json', import.meta.url)));
    const config = JSON.parse(read(new URL(manifest.files.config, import.meta.url)));
    if (manifest.type !== 'global' || manifest.name !== config.name || config.ver !== 1) {
        error('Expected matching global plugin metadata and a version 1 configuration');
    }
    if (!/^\d+\.\d+\.\d+$/.test(manifest.version)) error('Expected a three-part manifest version');
    const source = fileURLToPath(new URL(manifest.files.js, import.meta.url));
    execFileSync(process.execPath, ['--check', source], { stdio: 'inherit' });
    console.log(`${manifest.name} ${manifest.version}`);
}

function main() {
    const { values, positionals } = parseArgs({ allowPositionals: true, options: {
        client: { type: 'string' }, emacs: { type: 'boolean' }, hyprland: { type: 'string' }, help: { type: 'boolean', short: 'h' },
    } });
    if (values.help) return console.log(usage);
    if (positionals.length > 1) throw new Error(usage);
    checkPackage();
    const file = positionals[0] ?? fileURLToPath(new URL('shortcuts.jsonc', import.meta.url));
    const shortcuts = parse(file, read(file));
    try {
        const client = registry(values.client);
        checkActions(shortcuts, client);
        console.log(`${client.names.size} Thymer Windows/Linux actions`);
    } catch (e) {
        error(`Thymer actions and defaults unchecked: ${e.message}. Supply --client FILE with the public app bundle.`);
    }
    const pluginKeys = values.emacs ? checkEmacs() : [];
    if (values.hyprland || process.env.HYPRLAND_INSTANCE_SIGNATURE) {
        const binds = values.hyprland ? configuredBinds(values.hyprland) : liveBinds();
        checkHyprland(shortcuts.bindings, pluginKeys, binds);
    }
}

try {
    main();
} catch (e) {
    error(e.message);
}
