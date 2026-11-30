import test from 'node:test';
import assert from 'node:assert/strict';
import vm from 'node:vm';
import { readFile } from 'node:fs/promises';
import { createRuntimeSupervisor } from '../lib/runtime-supervisor.js';

const source = await readFile(new URL('../index.js', import.meta.url), 'utf8');
const code = source.slice(source.indexOf('function scheduleEnsureUi()'), source.indexOf('\nfunction teardown()'));
function fixture() {
    let mounted = null, seq = 0, calls = 0;
    const timers = new Map(), frames = new Map(), observers = new Set();
    class Observer {
        constructor(fn) { this.fn = fn; this.targets = new Set(); }
        observe(target) { this.targets.add(target); observers.add(this); }
        disconnect() { this.targets.clear(); observers.delete(this); }
    }
    const runtime = { AbortController, MutationObserver: Observer,
        setTimeout(fn) { const id = ++seq; timers.set(id, fn); return id; }, clearTimeout(id) { timers.delete(id); } };
    const supervisor = createRuntimeSupervisor(runtime);
    const context = vm.createContext({ initialized: true, runtimeSupervisor: supervisor,
        document: { body: {}, querySelector: () => mounted }, ensureUi() { calls++; },
        requestAnimationFrame(fn) { const id = ++seq; frames.set(id, fn); return id; }, cancelAnimationFrame(id) { frames.delete(id); } });
    vm.runInContext(`let managerTask = null, managerUiFrame = null, managerFrameResource = null;\n${code}`, context);
    const run = code => vm.runInContext(code, context);
    const flush = () => { for (const [id, fn] of frames) { frames.delete(id); fn(); } };
    return { supervisor, observers, timers, frames, run, flush, calls: () => calls,
        mount() { const popup = new EventTarget(); popup.parentElement = {}; popup.isConnected = true;
            mounted = { isConnected: true, closest: () => popup }; return popup; },
        deliver() { for (const observer of [...observers]) observer.fn([]); } };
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
});
