import test from 'node:test';
import assert from 'node:assert/strict';
import { createRuntimeSupervisor } from '../lib/runtime-supervisor.js';

function fixture() {
    const timers = new Map();
    let sequence = 0;
    const root = { AbortController, setTimeout(fn) { const id = ++sequence; timers.set(id, fn); return id; }, clearTimeout(id) { timers.delete(id); } };
    return { root, timers, supervisor: createRuntimeSupervisor(root) };
}

test('creation is idle and does not replace any host API', () => {
    const f = fixture();
    const before = { ...f.root };
    assert.equal(f.supervisor.getStatus().state, 'IDLE');
    assert.equal(f.supervisor.tasks.size, 0);
    assert.deepEqual(f.root, before);
    assert.equal(f.timers.size, 0);
});

for (const cancel of [true, false]) test(`2000 ${cancel ? 'cancelled' : 'completed'} timers immediately leave the ledger`, () => {
    const f = fixture();
    const task = f.supervisor.start('stress');
    const handles = Array.from({ length: 2000 }, () => task.timeout(() => {}, 50));
    assert.equal(task.resources.size, 2000);
    if (cancel) handles.forEach(handle => handle.cancel());
    else for (const [id, fn] of f.timers) { f.timers.delete(id); fn(); }
    assert.equal(task.resources.size, 0);
    assert.equal(f.timers.size, 0);
    task.close(); task.close();
    assert.equal(f.supervisor.getStatus().resources, 0);
    assert.equal(f.supervisor.state, 'IDLE');
});

test('cleanup is idempotent, clears failed cleanup and bounds scalar history', async () => {
    const f = fixture();
    for (let i = 0; i < 100; i++) await f.supervisor.run('cycle', async task => {
        task.timeout(() => {}, 5);
        task.track('resource', () => {});
    });
    assert.equal(f.supervisor.history.length, 50);
    assert.equal(f.timers.size, 0);
    assert.equal(f.supervisor.tasks.size, 0);
    for (const record of f.supervisor.history) assert.deepEqual(Object.keys(record).sort(), ['failures', 'label']);
    const task = f.supervisor.start();
    const entry = { cleanup() { throw new Error('failed'); } };
    task.track('failed', entry.cleanup);
    const record = [...task.resources][0];
    const warn = console.warn;
    console.warn = () => {};
    try { task.close(); task.close(); } finally { console.warn = warn; }
    assert.equal(record.cleanup, null);
    assert.equal(task.resources.size, 0);
    assert.equal(f.supervisor.history.at(-1).failures, 1);
});

test('listeners, once handlers and observers release without touching another extension', () => {
    const f = fixture();
    let disconnected = 0, calls = 0, otherCalls = 0;
    f.root.MutationObserver = class { observe() {} disconnect() { disconnected++; } };
    const target = new EventTarget();
    const other = () => otherCalls++;
    target.addEventListener('event', other);
    const task = f.supervisor.start();
    task.listen(target, 'event', () => calls++, { once: true });
    task.observe({}, {}, () => {});
    target.dispatchEvent(new Event('event'));
    assert.equal(task.resources.size, 1);
    task.close();
    target.dispatchEvent(new Event('event'));
    assert.equal(calls, 1);
    assert.equal(otherCalls, 2);
    assert.equal(disconnected, 1);
    target.removeEventListener('event', other);
});

test('fetch keeps body within deadline and releases every timer and listener on completion/error', async () => {
    for (const fails of [true, false]) {
        const f = fixture();
        let signal;
        f.root.fetch = async (_url, init) => { signal = init.signal; return { text: async () => { if (fails) throw new Error('bad body'); return 'ok'; } }; };
        const task = f.supervisor.start();
        const request = task.fetch('/asset');
        if (fails) await assert.rejects(request, /bad body/); else assert.equal(await request, 'ok');
        assert.equal(task.resources.size, 0);
        assert.equal(f.timers.size, 0);
        assert.equal(signal.aborted, true);
        task.close();
    }
});

test('cancellation rejects a hung body immediately and stops queue work', async () => {
    const f = fixture();
    let signal;
    f.root.fetch = async (_url, init) => { signal = init.signal; return { text: () => new Promise(() => {}) }; };
    const task = f.supervisor.start();
    const request = task.fetch('/hung');
    task.close('cancelled');
    await assert.rejects(request, { name: 'AbortError' });
    assert.equal(signal.aborted, true);
    assert.equal(task.resources.size, 0);
    assert.equal(f.timers.size, 0);
    assert.throws(() => task.timeout(() => {}, 5), { name: 'AbortError' });
});

test('resource exceptions still close the task and retain no functions', async () => {
    const f = fixture();
    await assert.rejects(f.supervisor.run('error', async task => { task.timeout(() => {}, 5); throw new Error('test'); }), /test/);
    assert.equal(f.supervisor.state, 'IDLE');
    assert.equal(f.supervisor.tasks.size, 0);
    assert.equal(f.timers.size, 0);
});
