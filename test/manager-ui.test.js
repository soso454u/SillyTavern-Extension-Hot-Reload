import test from 'node:test';
import assert from 'node:assert/strict';
import vm from 'node:vm';
import { readFile } from 'node:fs/promises';

const source = await readFile(new URL('../index.js', import.meta.url), 'utf8');
const observerCode = source.slice(source.indexOf('function scheduleEnsureUi()'), source.indexOf('\nfunction teardown()'));
const stateCode = source.slice(source.indexOf('let managerObserver ='), source.indexOf('\nlet settings ='));

// A small observer-delivery boundary, not a DOM implementation. Selector/layout
// behavior is also exercised in Chrome against actual Elements and observers.
function fixture(withHost = true) {
    class Element {
        constructor(selector, parent = null) { this.selector = selector; this.parentElement = parent; this.isConnected = true; }
        matches(selector) { return selector.split(',').some(s => s.trim() === this.selector); }
        closest(selector) { return this.matches(selector) ? this : this.parentElement?.closest(selector) ?? null; }
        contains(node) { return node === this || Boolean(node.parentElement && this.contains(node.parentElement)); }
        querySelector() { return null; }
        querySelectorAll() { return []; }
    }
    const body = new Element('body');
    const shell = new Element('#shell', body);
    const host = new Element('#extensions_settings2', shell);
    const chat = new Element('#chat', shell);
    const message = new Element('.mes', chat);
    const observers = [], frames = new Map(), timers = new Map(), calls = [];
    let sequence = 0, currentHost = withHost ? host : null, managers = [];
    const context = vm.createContext({
        Element, ROOT_ID: 'extension-hot-reload-settings', BULK_BUTTON_CLASS: 'extension-hot-reload-all',
        MANAGER_UI_SELECTOR: '.extensions_info, .extensions_toolbar, #extensions_settings2, #extensions_settings, #extensions_settings_block',
        document: {
            body, getElementById: () => ({}),
            querySelectorAll: selector => selector === '.extensions_info' ? managers : [],
        },
        getSettingsHost: () => currentHost,
        requestAnimationFrame(fn) { const id = ++sequence; frames.set(id, fn); return id; },
        setTimeout(fn) { const id = ++sequence; timers.set(id, fn); return id; },
        clearTimeout(id) { timers.delete(id); },
        MutationObserver: class {
            constructor(callback) { this.callback = callback; this.targets = new Map(); observers.push(this); }
            observe(target, options) { this.targets.set(target, options); }
            disconnect() { this.targets.clear(); }
        },
        ensureUi: (...args) => calls.push(args.map(value => value === null ? null : Array.from(value))),
    });
    vm.runInContext(`${stateCode}\n${observerCode}`, context);
    const flush = () => { for (const [id, fn] of frames) { frames.delete(id); fn(); } };
    const emit = (target, addedNodes = [], removedNodes = []) => {
        let delivered = 0;
        for (const observer of observers) {
            if ([...observer.targets].some(([root, options]) => root === target || (options.subtree && root.contains(target)))) {
                delivered++;
                observer.callback([{ type: 'childList', target, addedNodes, removedNodes }]);
            }
        }
        return delivered;
    };
    const run = code => vm.runInContext(code, context);
    run('startObserver()'); flush(); calls.length = 0;
    return { Element, body, shell, host, chat, message, observers, frames, timers, calls, flush, emit, run,
        mountHost() { currentHost = host; host.isConnected = true; }, unmountHost() { currentHost = null; host.isConnected = false; }, setManagers(value) { managers = value; } };
}

test('steady-state observers do not receive chat subtree mutations and coalesce changed extension rows', () => {
    const f = fixture();
    assert.equal(f.observers.length, 2);
    assert.equal(f.emit(f.message), 0);
    assert.equal(f.frames.size, 0);
    const manager = new f.Element('.extensions_info', f.body);
    f.setManagers([manager]);
    f.emit(f.body, [manager]); f.flush(); f.calls.length = 0;
    const block = new f.Element('.extension_block', manager);
    f.emit(block); f.emit(block);
    assert.equal(f.frames.size, 1);
    f.flush();
    assert.equal(f.calls.length, 1);
    assert.deepEqual(f.calls[0][0], [block]);
    assert.deepEqual(f.calls[0][1], []); // no toolbar/global refresh for a changed row
    assert.equal(f.emit(f.message), 0);
    manager.isConnected = false;
    f.setManagers([]);
    f.emit(f.body, [], [manager]); f.flush();
    assert.ok(f.observers.every(observer => !observer.targets.has(manager)));
    const reopened = new f.Element('.extensions_info', f.body);
    f.setManagers([reopened]);
    f.emit(f.body, [reopened]); f.flush();
    assert.ok(f.observers.some(observer => observer.targets.has(reopened)));
    assert.equal(f.emit(f.message), 0);
});

test('missing settings host uses bounded discovery then switches to local observation when mounted', () => {
    const f = fixture(false);
    assert.equal(f.timers.size, 1);
    assert.ok(f.observers.some(observer => observer.targets.get(f.body)?.subtree));
    f.mountHost();
    f.emit(f.body, [f.host]); f.flush();
    assert.equal(f.timers.size, 0);
    assert.ok(f.observers.some(observer => observer.targets.has(f.host)));
    assert.equal(f.observers.some(observer => observer.targets.get(f.body)?.subtree), false);
    assert.equal(f.emit(f.message), 0);
    f.run('startObserver()'); f.flush();
    assert.ok(f.observers.some(observer => observer.targets.has(f.host)), 'restart binds the new observer');
});

test('discovery timeout removes body subtree observation while preserving shallow mount detection', () => {
    const f = fixture(false);
    for (const fn of [...f.timers.values()]) fn();
    assert.equal(f.observers.some(observer => observer.targets.get(f.body)?.subtree), false);
    assert.ok(f.observers.some(observer => observer.targets.has(f.body)));
    f.mountHost();
    f.emit(f.body, [f.host]); f.flush();
    assert.ok(f.observers.some(observer => observer.targets.has(f.host)));
});


test('a temporarily absent settings host retains only connected parent anchors for later replacement', () => {
    const f = fixture();
    f.unmountHost();
    f.emit(f.shell, [], [f.host]); f.flush();
    assert.ok(f.observers.some(observer => observer.targets.has(f.shell)));
    assert.equal(f.observers.some(observer => observer.targets.get(f.body)?.subtree), false);
    f.mountHost();
    f.emit(f.shell, [f.host]); f.flush();
    assert.ok(f.observers.some(observer => observer.targets.has(f.host)));
    assert.equal(f.emit(f.message), 0);
});
