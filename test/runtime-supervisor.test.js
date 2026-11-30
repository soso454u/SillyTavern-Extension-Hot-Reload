import test from 'node:test';
import assert from 'node:assert/strict';

import {
    createRuntimeSupervisor,
    extensionOwnerFromStack,
    extensionOwnerFromUrl,
} from '../lib/runtime-supervisor.js';

test('extracts third-party extension owners from module URLs and stacks', () => {
    assert.equal(
        extensionOwnerFromUrl('http://localhost/scripts/extensions/third-party/Demo/index.js?v=1'),
        'third-party/Demo',
    );
    assert.equal(extensionOwnerFromStack(`Error\n at start (http://localhost/scripts/extensions/third-party/Demo/index.js:4:2)`), 'third-party/Demo');
    assert.equal(extensionOwnerFromStack(`Error\n at self (http://localhost/scripts/extensions/third-party/Self/index.js:1:1)`, 'third-party/Self'), '');
});

test('tracks and disposes reversible listeners, timers, fetches, and event bus handlers', async () => {
    class TestEventTarget extends EventTarget {}
    const listeners = new Map();
    const eventBus = {
        on(eventName, listener) {
            listeners.set(eventName, listener);
        },
        once(eventName, listener) {
            listeners.set(eventName, listener);
        },
        removeListener(eventName, listener) {
            if (listeners.get(eventName) === listener) listeners.delete(eventName);
        },
    };
    const runtime = {
        EventTarget: TestEventTarget,
        AbortController,
        AbortSignal,
        setTimeout,
        clearTimeout,
        setInterval,
        clearInterval,
    };
    let pendingFetchSignal;
    runtime.fetch = (_input, init) => {
        pendingFetchSignal = init.signal;
        return new Promise(() => {});
    };
    const supervisor = createRuntimeSupervisor(runtime, { eventSource: eventBus });
    const target = new TestEventTarget();
    let calls = 0;
    const listener = () => calls++;

    supervisor.runWithOwner('third-party/Demo', () => {
        target.addEventListener('demo', listener);
        runtime.setInterval(() => calls++, 60_000);
        eventBus.on('chat-changed', listener);
        void runtime.fetch('/pending');
    });

    const snapshot = supervisor.getSnapshot('third-party/Demo');
    assert.equal(snapshot.eligible, true);
    assert.deepEqual(snapshot.counts, {
        'dom-listener': 1,
        fetch: 1,
        interval: 1,
        'st-event': 1,
    });

    target.dispatchEvent(new Event('demo'));
    assert.equal(calls, 1);
    assert.equal(listeners.has('chat-changed'), true);
    assert.equal(pendingFetchSignal.aborted, false);

    const disposal = await supervisor.dispose('third-party/Demo');
    assert.equal(disposal.complete, true);
    assert.equal(disposal.cleaned, 4);
    assert.equal(listeners.has('chat-changed'), false);
    assert.equal(pendingFetchSignal.aborted, true);
    target.dispatchEvent(new Event('demo'));
    assert.equal(calls, 1);
});

const OWNER = 'third-party/Demo';

function timerFixture() {
    let sequence = 0;
    const timers = new Map();
    const frames = new Map();
    const runtime = {
        setTimeout(callback, _delay, ...args) { const id = ++sequence; timers.set(id, () => callback(...args)); return id; },
        setInterval(callback, _delay, ...args) { const id = ++sequence; timers.set(id, () => callback(...args)); return id; },
        clearTimeout(id) { timers.delete(id); }, clearInterval(id) { timers.delete(id); },
        requestAnimationFrame(callback) { const id = ++sequence; frames.set(id, callback); return id; },
        cancelAnimationFrame(id) { frames.delete(id); },
    };
    const supervisor = createRuntimeSupervisor(runtime);
    return { runtime, supervisor, timers, frames, run: (fn) => supervisor.runWithOwner(OWNER, fn) };
}

function assertReleased(supervisor, resources) {
    assert.equal(supervisor.ledgers.get(OWNER)?.resources.size ?? 0, 0);
    for (const resource of resources) {
        assert.equal(resource.active, false);
        assert.equal(resource.cleanup, null);
        assert.equal(resource.meta, null);
        assert.equal(resource.releases, null);
    }
}

test('completed and cancelled timer/rAF records and closures leave the actual ledger and indexes', () => {
    const { runtime, supervisor, timers, frames, run } = timerFixture();
    const resources = [];
    for (let i = 0; i < 2000; i++) {
        run(() => {
            const timeout = runtime.setTimeout(() => {}, 1);
            const interval = runtime.setInterval(() => {}, 1);
            const frame = runtime.requestAnimationFrame(() => {});
            resources.push(...supervisor.ledgers.get(OWNER).resources);
            if (i % 2) {
                const callback = timers.get(timeout);
                timers.delete(timeout);
                callback();
                const raf = frames.get(frame);
                frames.delete(frame);
                raf(i);
            } else {
                // HTML timers share a handle pool and allow cross-cancellation.
                runtime.clearInterval(timeout);
                runtime.cancelAnimationFrame(frame);
            }
            runtime.clearTimeout(interval);
        });
    }
    assert.equal(timers.size, 0);
    assert.equal(frames.size, 0);
    assert.equal(supervisor.timerResources.size, 0);
    assert.equal(supervisor.frameResources.size, 0);
    assertReleased(supervisor, resources);
});

test('fetch success, rejection, synchronous failure and abort release records and signal listeners', async () => {
    class Target extends EventTarget {}
    const runtime = { EventTarget: Target, AbortController, AbortSignal };
    let signal;
    let mode = 'success';
    runtime.fetch = (_input, init) => {
        signal = init.signal;
        if (mode === 'throw') throw new Error('synchronous failure');
        if (mode === 'reject') return Promise.reject(new Error('failed request'));
        if (mode === 'pending') return new Promise(() => {});
        return Promise.resolve('response');
    };
    const supervisor = createRuntimeSupervisor(runtime);
    for (let i = 0; i < 200; i++) {
        const controller = new AbortController();
        const request = supervisor.runWithOwner(OWNER, () => runtime.fetch('/snapshot', { signal: controller.signal }));
        const resources = [...supervisor.ledgers.get(OWNER).resources];
        assert.equal(resources.length, 1); // no internal abort-listener double tracking
        assert.equal(await request, 'response');
        assertReleased(supervisor, resources);
        controller.abort('after completion');
        assert.equal(signal.aborted, false); // forward listener was detached
    }
    mode = 'reject';
    await assert.rejects(supervisor.runWithOwner(OWNER, () => runtime.fetch('/fail')), /failed request/);
    mode = 'throw';
    assert.throws(() => supervisor.runWithOwner(OWNER, () => runtime.fetch('/throw')), /synchronous failure/);
    assertReleased(supervisor, []);
    mode = 'pending';
    const controller = new AbortController();
    supervisor.runWithOwner(OWNER, () => { void runtime.fetch('/pending', { signal: controller.signal }); });
    const resources = [...supervisor.ledgers.get(OWNER).resources];
    controller.abort('cancelled');
    assert.equal(signal.reason, 'cancelled');
    assertReleased(supervisor, resources);
    supervisor.runWithOwner(OWNER, () => { void runtime.fetch({ signal: controller.signal }, { signal: null }); });
    assert.equal(signal.aborted, false); // explicit null overrides a Request signal
    await supervisor.dispose(OWNER);
});

test('DOM listeners preserve duplicate identity, capture, once, signal, object callbacks and re-registration', async () => {
    class Target extends EventTarget {}
    const supervisor = createRuntimeSupervisor({ EventTarget: Target });
    const target = new Target();
    let calls = 0;
    const listener = () => calls++;
    supervisor.runWithOwner(OWNER, () => {
        target.addEventListener('event', listener);
        target.addEventListener('event', listener, { capture: false, once: true });
    });
    assert.equal(supervisor.ledgers.get(OWNER).resources.size, 1);
    target.dispatchEvent(new Event('event'));
    target.dispatchEvent(new Event('event'));
    assert.equal(calls, 2); // duplicate cannot change original once option
    const resources = [...supervisor.ledgers.get(OWNER).resources];
    target.removeEventListener('event', listener, false);
    assertReleased(supervisor, resources);
    supervisor.runWithOwner(OWNER, () => target.addEventListener('event', listener, { once: true }));
    target.dispatchEvent(new Event('event'));
    target.dispatchEvent(new Event('event'));
    assert.equal(calls, 3);
    assertReleased(supervisor, []);
    const controller = new AbortController();
    const objectListener = { handleEvent() { assert.equal(this, objectListener); calls++; } };
    supervisor.runWithOwner(OWNER, () => target.addEventListener('signal', objectListener, { signal: controller.signal }));
    target.dispatchEvent(new Event('signal'));
    controller.abort();
    target.dispatchEvent(new Event('signal'));
    assert.equal(calls, 4);
    assertReleased(supervisor, []);
    supervisor.runWithOwner(OWNER, () => target.addEventListener('signal', listener, { signal: controller.signal }));
    assertReleased(supervisor, []);
    supervisor.runWithOwner(OWNER, () => target.addEventListener('capture', listener, true));
    target.removeEventListener('capture', listener, false);
    assert.equal(supervisor.ledgers.get(OWNER).resources.size, 1);
    await supervisor.dispose(OWNER);
    target.dispatchEvent(new Event('capture'));
    assert.equal(calls, 4);
});

test('ST once tracks the actual native wrapper, including synchronous auto-fire and duplicate off', async () => {
    const bus = {
        events: new Map(),
        on(name, listener) {
            if (!this.events.has(name)) this.events.set(name, []);
            this.events.get(name).push(listener);
            if (name === 'ready') listener.call(this);
        },
        once(name, listener) { this.on(name, function g(...args) { this.removeListener(name, g); return listener.apply(this, args); }); },
        removeListener(name, listener) {
            const list = this.events.get(name) ?? [];
            const index = list.indexOf(listener);
            if (index >= 0) list.splice(index, 1);
        },
        off(name, listener) { return this.removeListener(name, listener); },
        emit(name) { for (const listener of [...(this.events.get(name) ?? [])]) listener.call(this); },
    };
    const supervisor = createRuntimeSupervisor({}, { eventSource: bus });
    let calls = 0;
    const listener = () => calls++;
    supervisor.runWithOwner(OWNER, () => {
        bus.once('ready', listener);
        bus.once('later', listener);
        bus.on('duplicate', listener);
        bus.on('duplicate', listener);
    });
    assert.equal(calls, 1);
    assert.equal(supervisor.ledgers.get(OWNER).resources.size, 3);
    bus.off('duplicate', listener);
    assert.equal(supervisor.ledgers.get(OWNER).resources.size, 2);
    bus.emit('later');
    bus.emit('later');
    assert.equal(calls, 2);
    assert.equal(supervisor.ledgers.get(OWNER).resources.size, 1);
    await supervisor.dispose(OWNER);
    bus.emit('duplicate');
    assert.equal(calls, 2);
    assertReleased(supervisor, []);
});

test('all observer types release on disconnect/unobserve and can observe again', async () => {
    for (const name of ['MutationObserver', 'ResizeObserver', 'IntersectionObserver']) {
        class Observer {
            observe(target) { if (!target) throw new TypeError('target required'); }
            disconnect() {}
            unobserve() {}
        }
        const runtime = { [name]: Observer };
        const supervisor = createRuntimeSupervisor(runtime);
        let observer;
        supervisor.runWithOwner(OWNER, () => { observer = new runtime[name](() => {}); });
        assert.equal(supervisor.ledgers.size, 0); // idle constructor retains nothing
        const a = {}, b = {};
        observer.observe(a);
        observer.observe(a);
        observer.observe(b);
        const resources = [...supervisor.ledgers.get(OWNER).resources];
        assert.equal(resources.length, 1);
        observer.unobserve(a);
        assert.equal(supervisor.ledgers.get(OWNER).resources.size, 1);
        observer.unobserve(b);
        assertReleased(supervisor, resources);
        observer.observe(a);
        observer.disconnect();
        assertReleased(supervisor, []);
        assert.throws(() => observer.observe(null), /target required/);
        assertReleased(supervisor, []);
        observer.observe(b);
        assert.equal((await supervisor.dispose(OWNER)).cleaned, 1);
        observer.observe(a);
        observer.unobserve(a);
        assertReleased(supervisor, []);
    }
});

test('persistent resources release on explicit shutdown and websocket remote close', async () => {
    class Target extends EventTarget {}
    class Worker { terminate() { this.closed = true; } }
    class MessagePort { close() { this.closed = true; } }
    class SharedWorker { constructor() { this.port = new MessagePort(); } }
    class WebSocket extends Target { close() { this.closed = true; } }
    class EventSource extends Target { close() { this.closed = true; } }
    const runtime = { EventTarget: Target, Worker, MessagePort, SharedWorker, WebSocket, EventSource };
    const supervisor = createRuntimeSupervisor(runtime);
    const instances = supervisor.runWithOwner(OWNER, () => [new runtime.Worker(), new runtime.SharedWorker(), new runtime.WebSocket(), new runtime.EventSource()]);
    const resources = [...supervisor.ledgers.get(OWNER).resources];
    instances[0].terminate();
    instances[1].port.close();
    instances[2].dispatchEvent(new Event('close'));
    instances[3].close();
    assertReleased(supervisor, resources);
    const worker = supervisor.runWithOwner(OWNER, () => new runtime.Worker());
    assert.equal((await supervisor.dispose(OWNER)).complete, true);
    assert.equal(worker.closed, true);
});

test('discard releases bookkeeping, disposal is reverse ordered and failures remain unsafe', async () => {
    const { runtime, supervisor, run, timers } = timerFixture();
    const id = run(() => runtime.setTimeout(() => {}, 1));
    const resources = [...supervisor.ledgers.get(OWNER).resources];
    supervisor.discard(OWNER);
    assertReleased(supervisor, resources);
    assert.equal(supervisor.timerResources.size, 0);
    assert.equal(timers.has(id), true); // discard does not cancel externally managed resources
    runtime.clearTimeout(id);
    const order = [];
    supervisor.track(OWNER, 'first', () => order.push(1));
    supervisor.track(OWNER, 'second', () => { order.push(2); throw new Error('close failed'); });
    supervisor.track(OWNER, 'third', () => order.push(3));
    const result = await supervisor.dispose(OWNER);
    assert.deepEqual(order, [3, 2, 1]);
    assert.equal(result.complete, false);
    assertReleased(supervisor, []);
    supervisor.track(OWNER, 'new', () => {});
    assert.equal(supervisor.getSnapshot(OWNER).eligible, false);
});

test('disabled supervisor bypasses ownership and does not cancel running plugins; reactivation keeps coverage gap unsafe', () => {
    const { runtime, supervisor, run, timers } = timerFixture();
    const id = run(() => runtime.setInterval(() => {}, 1));
    const resources = [...supervisor.ledgers.get(OWNER).resources];
    supervisor.setEnabled(false);
    assertReleased(supervisor, resources);
    assert.equal(timers.has(id), true);
    assert.equal(supervisor.timerResources.size, 0);
    run(() => runtime.setTimeout(() => {}, 1));
    assert.equal(supervisor.ledgers.size, 0);
    supervisor.setEnabled(true);
    run(() => runtime.setTimeout(() => {}, 1));
    assert.equal(supervisor.getSnapshot(OWNER).eligible, false);
});

test('unknown once implementations remain opaque rather than claim complete hot reload coverage', () => {
    const supervisor = createRuntimeSupervisor({}, { eventSource: { on() {}, once() {}, off() {} } });
    // Persistent unknown-once registrations have no reliable native wrapper identity.
    const bus = { on() {}, once() {}, off() {} };
    supervisor.patchEventBus(bus);
    supervisor.runWithOwner(OWNER, () => bus.once('event', () => {}));
    assert.deepEqual(supervisor.getSnapshot(OWNER).opaqueReasons, ['untracked-event-bus-once']);
    assert.equal(supervisor.getSnapshot(OWNER).eligible, false);
});

test('listener option getters run once and ordinary pre-install listener identity remains native', () => {
    class Target extends EventTarget {}
    const target = new Target();
    let calls = 0;
    const handler = () => calls++;
    target.addEventListener('event', handler);
    const supervisor = createRuntimeSupervisor({ EventTarget: Target });
    let captureReads = 0, onceReads = 0, signalReads = 0;
    supervisor.runWithOwner(OWNER, () => target.addEventListener('event', handler, {
        get capture() { captureReads++; return false; },
        get once() { onceReads++; return false; },
        get signal() { signalReads++; return undefined; },
    }));
    target.dispatchEvent(new Event('event'));
    assert.equal(calls, 1);
    assert.deepEqual([captureReads, onceReads, signalReads], [1, 1, 1]);
    target.removeEventListener('event', handler);
    assertReleased(supervisor, []);
});

test('module ownership resolves indexed stack URLs without iterating registered modules', () => {
    const supervisor = createRuntimeSupervisor({});
    supervisor.registerModuleUrl(OWNER, import.meta.url);
    supervisor.moduleOwners[Symbol.iterator] = () => { throw new Error('linear module scan'); };
    assert.equal(supervisor.resolveOwner(), OWNER);
    supervisor.unregisterModuleUrl(import.meta.url);
    assert.equal(supervisor.resolveOwner(), '');
});

test('resources registered during cleanup prevent a successful disposal assessment', async () => {
    const supervisor = createRuntimeSupervisor({});
    supervisor.track(OWNER, 'reentrant', () => { supervisor.track(OWNER, 'survivor', () => {}); });
    const result = await supervisor.dispose(OWNER);
    assert.equal(result.complete, false);
    assert.ok(result.failures.includes('runtime-resources-created-during-dispose'));
    assert.equal(supervisor.ledgers.get(OWNER).resources.size, 1);
    assert.equal(supervisor.getSnapshot(OWNER).eligible, false);
});

test('native listener identities stay native across owned duplicates without allocating resource entries', async () => {
    class Target extends EventTarget {}
    const supervisor = createRuntimeSupervisor({ EventTarget: Target });
    const target = new Target();
    let calls = 0;
    const handler = function () { assert.equal(this, target); calls++; };
    const originalTrackWeak = supervisor.trackWeak;
    supervisor.trackWeak = function (owner, ...args) {
        assert.ok(owner, 'native listeners must not enter weak-resource tracking');
        return originalTrackWeak.call(this, owner, ...args);
    };
    target.addEventListener('event', handler);
    supervisor.runWithOwner(OWNER, () => target.addEventListener('event', handler, { once: true }));
    target.dispatchEvent(new Event('event'));
    target.dispatchEvent(new Event('event'));
    assert.equal(calls, 2);
    assert.equal(supervisor.ledgers.size, 0);
    await supervisor.dispose(OWNER);
    target.dispatchEvent(new Event('event'));
    assert.equal(calls, 3, 'owned duplicate must not acquire cleanup rights to a native listener');
    target.removeEventListener('event', handler);
    assert.equal(supervisor.listenerResources.get(target).size, 0);
    supervisor.runWithOwner(OWNER, () => target.addEventListener('event', handler, { once: true }));
    target.addEventListener('event', handler); // native duplicate must retain the once wrapper
    target.dispatchEvent(new Event('event'));
    target.dispatchEvent(new Event('event'));
    assert.equal(calls, 4);
    assertReleased(supervisor, []);
    assert.equal(supervisor.listenerResources.get(target).size, 0);
});

test('native once and signal bindings expire before owned re-registration', () => {
    class Target extends EventTarget {}
    const supervisor = createRuntimeSupervisor({ EventTarget: Target });
    const target = new Target();
    const controller = new AbortController();
    let calls = 0;
    const handler = () => calls++;
    target.addEventListener('once', handler, { once: true });
    target.addEventListener('signal', handler, { signal: controller.signal });
    target.dispatchEvent(new Event('once'));
    controller.abort();
    assert.equal(supervisor.ledgers.size, 0);
    assert.equal(supervisor.listenerResources.get(target).size, 0);
    supervisor.runWithOwner(OWNER, () => {
        target.addEventListener('once', handler, { once: true });
        target.addEventListener('signal', handler, { once: true });
    });
    target.dispatchEvent(new Event('once'));
    target.dispatchEvent(new Event('signal'));
    assert.equal(calls, 3);
    assertReleased(supervisor, []);
});

test('stack parsing keeps registered-module precedence and encoded/malformed owner handling', () => {
    const stack = 'Error\n at native (https://tavern/scripts/core.js:1:2)\n'
        + ' at direct (https://tavern/scripts/extensions/third-party/Direct/main.js:4:5)\n'
        + ' at blob (blob:https://tavern/module:7:8)';
    const modules = new Map([['blob:https://tavern/module', 'third-party/Blob']]);
    assert.equal(extensionOwnerFromStack(stack, '', modules), 'third-party/Blob');
    assert.equal(extensionOwnerFromStack(stack, 'third-party/Blob', modules), 'third-party/Direct');
    assert.equal(extensionOwnerFromStack('Error\n at /scripts/extensions/third-party/%E6%B5%8B%E8%AF%95/a.js:1:2'), 'third-party/测试');
    assert.equal(extensionOwnerFromStack('Error\n at /scripts/extensions/third-party/bad%zz/a.js:1:2'), 'third-party/bad%zz');
    assert.equal(extensionOwnerFromStack('Error\n at /scripts/extensions/third-party/Direct/a.js:1:2', 'third-party/Direct'), '');
});

test('install reuses wrappers and tracked resources rather than patching global APIs twice', () => {
    const { runtime, supervisor, run } = timerFixture();
    const timeout = runtime.setTimeout;
    run(() => runtime.setTimeout(() => {}, 1));
    const ledger = supervisor.ledgers.get(OWNER);
    supervisor.install();
    assert.equal(runtime.setTimeout, timeout);
    assert.equal(supervisor.ledgers.get(OWNER), ledger);
    assert.equal(ledger.resources.size, 1);
});

test('timer native and owned paths preserve additional callback arguments and ownership', () => {
    const { runtime, supervisor, run, timers } = timerFixture();
    const received = [];
    const native = runtime.setTimeout((...args) => received.push(args), 1, 'native', 1);
    timers.get(native)(); timers.delete(native);
    assert.equal(supervisor.ledgers.size, 0);
    const owned = run(() => runtime.setTimeout((...args) => {
        assert.equal(supervisor.currentOwner, OWNER);
        received.push(args);
    }, 1, 'owned', 2));
    timers.get(owned)(); timers.delete(owned);
    const interval = run(() => runtime.setInterval((...args) => received.push(args), 1, 'interval', 3));
    timers.get(interval)(); runtime.clearInterval(interval);
    assert.deepEqual(received, [['native', 1], ['owned', 2], ['interval', 3]]);
    assertReleased(supervisor, []);
});
