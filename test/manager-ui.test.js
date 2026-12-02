import test from 'node:test';
import assert from 'node:assert/strict';
import vm from 'node:vm';
import { readFile } from 'node:fs/promises';
import { normalizeExternalId } from '../lib/core.js';
import { createRuntimeSupervisor } from '../lib/runtime-supervisor.js';

const source = await readFile(new URL('../index.js', import.meta.url), 'utf8');
const code = source.slice(source.indexOf('function scheduleEnsureUi('), source.indexOf('\nfunction teardown()'));
function fixture() {
    let mounted = null, seq = 0, calls = 0, incrementalCalls = 0;
    const timers = new Map(), frames = new Map(), observers = new Set();
    class Observer {
        constructor(fn) { this.fn = fn; this.targets = new Set(); }
        observe(target) { this.targets.add(target); observers.add(this); }
        disconnect() { this.targets.clear(); observers.delete(this); }
    }
    const runtime = { AbortController, MutationObserver: Observer,
        setTimeout(fn) { const id = ++seq; timers.set(id, fn); return id; }, clearTimeout(id) { timers.delete(id); } };
    const supervisor = createRuntimeSupervisor(runtime);
    const context = vm.createContext({ initialized: true, runtimeSupervisor: supervisor, BULK_BUTTON_CLASS: 'bulk', batchRowIndexes: new Set(),
        document: { body: {}, querySelector: () => mounted }, ensureUi() { calls++; },
        initializeManagerIndex() {}, processManagerMutations(records) { incrementalCalls += records.length || 1; },
        requestAnimationFrame(fn) { const id = ++seq; frames.set(id, fn); return id; }, cancelAnimationFrame(id) { frames.delete(id); } });
    vm.runInContext(`let managerTask = null, managerUiFrame = null, managerFrameResource = null, managerUiState = null, managerMutations = [];\n${code}`, context);
    const run = code => vm.runInContext(code, context);
    const flush = () => { for (const [id, fn] of frames) { frames.delete(id); fn(); } };
    return { supervisor, observers, timers, frames, run, flush, calls: () => calls, incrementalCalls: () => incrementalCalls,
        mount() { const popup = new EventTarget(); popup.parentElement = {}; popup.isConnected = true;
            mounted = { isConnected: true, closest: () => popup }; return popup; },
        deliver(records = []) { for (const observer of [...observers]) observer.fn(records); } };
}

test('default idle starts no observers, frames or timers', () => {
    const f = fixture();
    assert.equal(f.observers.size, 0);
    assert.equal(f.frames.size, 0);
    assert.equal(f.timers.size, 0);
    assert.equal(f.supervisor.state, 'IDLE');
});

test('100 repeated opens and closes release popup observers, handlers and task ledgers', () => {
    const f = fixture();
    for (let i = 0; i < 100; i++) {
        const popup = f.mount();
        f.run('startObserver(); startObserver()'); f.flush();
        assert.equal(f.supervisor.tasks.size, 1);
        assert.equal(f.observers.size, 2);
        popup.dispatchEvent(new Event('close'));
        assert.equal(f.observers.size, 0);
        assert.equal(f.supervisor.tasks.size, 0);
        assert.equal(f.supervisor.getStatus().resources, 0);
        assert.equal(f.frames.size, 0);
        assert.equal(f.timers.size, 0);
    }
    assert.equal(f.supervisor.state, 'IDLE');
    assert.equal(f.supervisor.history.length, 50);
});

test('explicit discovery is bounded and mounting immediately releases its deadline and global observer', () => {
    const f = fixture();
    f.run('startObserver()');
    assert.equal(f.timers.size, 1);
    f.mount(); f.deliver(); f.flush();
    assert.equal(f.timers.size, 0);
    assert.equal(f.observers.size, 2);
    f.run('stopManagerSession()');
    assert.equal(f.observers.size, 0);
    assert.equal(f.supervisor.state, 'IDLE');
});

test('discovery without a manager returns to completely idle after deadline', () => {
    const f = fixture();
    f.run('startObserver()');
    for (const [id, fn] of f.timers) { f.timers.delete(id); fn(); }
    assert.equal(f.supervisor.state, 'IDLE');
    assert.equal(f.observers.size, 0);
    assert.equal(f.frames.size, 0);
});

test('cancelling before the UI frame runs also cancels that frame', () => {
    const f = fixture();
    f.mount(); f.run('startObserver()');
    assert.equal(f.frames.size, 1);
    f.supervisor.cancelAll('cancel');
    assert.equal(f.frames.size, 0);
    assert.equal(f.observers.size, 0);
    assert.equal(f.supervisor.getStatus().resources, 0);
    assert.equal(f.run('managerUiState'), null);
    assert.equal(f.run('managerMutations.length'), 0);
});

test('initial manager setup is complete once; subsequent observer records use incremental processing', () => {
    const f = fixture();
    f.mount(); f.run('startObserver()'); f.flush();
    assert.equal(f.calls(), 1);
    f.deliver([{ addedNodes: [{}], removedNodes: [] }, { addedNodes: [{}], removedNodes: [] }]);
    f.flush();
    assert.equal(f.calls(), 1);
    assert.equal(f.incrementalCalls(), 2);
    f.run('stopManagerSession()');
});

// Minimal tree fixture: exercise real index/mutation code without introducing
// a DOM dependency. Browser selector and observer behavior is checked separately.
function indexFixture() {
    const decorated = [], queries = [];
    const popup = { isConnected: true, contains: node => node.isConnected };
    const row = (name) => ({ nodeType: 1, isConnected: true, dataset: { name }, parentElement: popup,
        matches: selector => selector === '.extension_block',
        closest(selector) { return selector === '.extension_block' ? this : selector === '.extensions_info' ? popup : null; },
        querySelectorAll(selector) { queries.push(selector); return []; } });
    const state = { popup, rows: new Map(), toolbars: new Set() };
    const batch = new Map();
    const context = vm.createContext({ document: {}, normalizeExternalId, managerUiState: state,
        managerTask: { closed: false }, batchRowIndexes: new Set([batch]), BULK_BUTTON_CLASS: 'bulk',
        decorateManager(rows) { decorated.push(...rows); } });
    vm.runInContext(source.slice(source.indexOf('function addIndexedBlock('), source.indexOf('\nfunction findActionButton(')), context);
    return { row, state, batch, decorated, queries, process: records => context.processManagerMutations(records) };
}

test('a row-internal rerender decorates only that row and does not scan other entries', () => {
    const f = indexFixture(), row = f.row('/Demo');
    f.process([{ target: row, addedNodes: [], removedNodes: [] }]);
    assert.deepEqual(f.decorated, [row]);
    assert.equal(f.queries.length, 0);
    assert.equal(f.state.rows.get('/Demo').has(row), true);
    assert.equal(f.batch.get('/Demo').has(row), true);
});

test('nested additions coalesce, renamed rows leave no stale IDs, and removals release both indexes', () => {
    const f = indexFixture(), row = f.row('/Demo');
    let subtreeScans = 0;
    const wrapper = { nodeType: 1, isConnected: true, parentElement: f.state.popup,
        matches: () => false,
        querySelectorAll(selector) { subtreeScans++; return selector === '.extension_block' ? [row] : []; } };
    row.parentElement = wrapper;
    f.process([{ target: f.state.popup, addedNodes: [wrapper, row], removedNodes: [] }]);
    assert.equal(subtreeScans, 3); // one query per relevant selector, no nested rescan
    assert.deepEqual(f.decorated, [row]);
    row.dataset.name = '/Renamed';
    f.process([{ type: 'attributes', target: row, oldValue: '/Demo' }]);
    for (const index of [f.state.rows, f.batch]) {
        assert.equal(index.has('/Demo'), false);
        assert.equal(index.get('/Renamed').has(row), true);
    }
    row.isConnected = false;
    f.process([{ target: f.state.popup, addedNodes: [], removedNodes: [wrapper] }]);
    assert.equal(f.state.rows.size, 0);
    assert.equal(f.batch.size, 0);
});

test('nodes added and removed before the frame are never retained', () => {
    const f = indexFixture(), row = f.row('/Demo');
    row.isConnected = false;
    f.process([{ target: f.state.popup, addedNodes: [row], removedNodes: [] },
        { target: f.state.popup, addedNodes: [], removedNodes: [row] }]);
    assert.equal(f.state.rows.size, 0);
    assert.equal(f.batch.size, 0);
    assert.equal(f.decorated.length, 0);
});
