const SUPERVISOR_SYMBOL = Symbol.for('sillytavern.extension-hot-reload.runtime-supervisor');

/**
 * Resolve an extension owner from one module URL.
 * @param {unknown} value
 * @returns {string}
 */
export function extensionOwnerFromUrl(value) {
    let text = String(value ?? '');
    try {
        if (text.includes('%')) text = decodeURIComponent(text);
    } catch {
        // Keep the undecoded URL when a stack contains malformed escapes.
    }
    const match = text.match(/\/scripts\/extensions\/(third-party\/[^/?#\s):]+)/i);
    return match?.[1] ?? '';
}

/**
 * Resolve the first third-party extension frame in an Error stack.
 * @param {unknown} stack
 * @param {string} selfOwner
 * @param {Map<string, string>} [moduleOwners] Registered module owners retain precedence.
 * @returns {string}
 */
export function extensionOwnerFromStack(stack, selfOwner = '', moduleOwners) {
    const text = String(stack ?? '');
    const urls = moduleOwners?.size ? /(?:blob:|https?:\/\/|file:\/\/)[^\s)]+/g : null;
    let fallback = '';
    let start = 0;
    while (start < text.length) {
        const newline = text.indexOf('\n', start);
        const end = newline < 0 ? text.length : newline;
        const line = text.slice(start, end);
        if (urls) {
            urls.lastIndex = 0;
            let match;
            while ((match = urls.exec(line))) {
                const frame = match[0];
                const owner = moduleOwners.get(frame) ?? moduleOwners.get(frame.replace(/:\d+(?::\d+)?$/, ''));
                if (owner && owner !== selfOwner) return owner;
            }
        }
        if (!fallback) {
            const owner = extensionOwnerFromUrl(line);
            if (owner && owner !== selfOwner) {
                if (!urls) return owner;
                fallback = owner;
            }
        }
        if (newline < 0) break;
        start = end + 1;
    }
    return fallback;
}

const NATIVE_LISTENER = Symbol('native-listener');
const CAPTURE_FALSE = { native: false, capture: false, once: false, signal: null };
const CAPTURE_TRUE = { native: true, capture: true, once: false, signal: null };

function listenerBucket() {
    const bucket = [new WeakMap(), new WeakMap()];
    bucket.count = 0;
    return bucket;
}

function forgetListenerIdentity(index, type, listener, capture) {
    const bucket = index.get(type);
    if (!bucket || !bucket[capture ? 1 : 0].delete(listener)) return;
    if (--bucket.count === 0) index.delete(type);
}

function forgetDomEntry(entry) {
    forgetListenerIdentity(entry.index, entry.type, entry.listener, entry.capture);
    entry.detachAbort?.();
    entry.detachAbort = null;
    entry.supervisor.listenerFinalizer?.unregister(entry);
    entry.supervisor.deactivate(entry.resource);
}

function removeDomEntry(entry) {
    const target = entry.target.deref();
    if (target) Reflect.apply(entry.originalRemove, target, [entry.type, entry.wrapped, { capture: entry.capture }]);
    forgetDomEntry(entry);
}

function makeDomListener(entry) {
    return function (...args) {
        if (entry.once) forgetDomEntry(entry);
        const listener = entry.listener;
        return typeof listener === 'function'
            ? entry.supervisor.runWithOwner(entry.owner, listener, this, args)
            : entry.supervisor.runWithOwner(entry.owner, listener.handleEvent, listener, args);
    };
}

function watchListenerAbort(entry, signal, add, remove) {
    const reference = new WeakRef(entry);
    const onAbort = () => {
        const value = reference.deref();
        if (value) forgetDomEntry(value);
    };
    Reflect.apply(add, signal, ['abort', onAbort, { once: true }]);
    entry.detachAbort = abortDetacher(new WeakRef(signal), onAbort, remove);
    entry.supervisor.listenerFinalizer.register(entry, entry.detachAbort, entry);
}

function abortDetacher(reference, callback, remove) {
    return eventDetacher(reference, 'abort', callback, remove);
}

function eventDetacher(reference, type, callback, remove) {
    return () => {
        const signal = reference.deref();
        if (signal) Reflect.apply(remove, signal, [type, callback]);
    };
}

function jqueryCleanup(jquery, off, reference) {
    return (handle) => {
        const element = reference.deref();
        if (element) Reflect.apply(off, jquery(element), [
            `${handle.origType}${handle.namespace ? `.${handle.namespace}` : ''}`,
            handle.selector, handle.handler,
        ]);
    };
}

function captureValue(value) {
    if (value == null) return false;
    if (typeof value !== 'object' && typeof value !== 'function') return Boolean(value);
    return Boolean(value.capture);
}

function listenerOptions(options) {
    if (options == null || (typeof options !== 'object' && typeof options !== 'function')) {
        return options ? CAPTURE_TRUE : CAPTURE_FALSE;
    }
    // Snapshot WebIDL dictionary members once; getters must not be evaluated
    // again by both the instrumentation and the native implementation.
    const capture = Boolean(options.capture);
    const once = Boolean(options.once);
    const passive = options.passive;
    const signal = options.signal;
    return { native: { capture, once, passive, signal }, capture, once, signal };
}

function resourceByHandle(index, id) {
    // Browser handle arguments are WebIDL longs; callers may pass "12" or 12.9.
    // Keep object handles intact for embedded/Node runtimes.
    return index.get(id) ?? ((typeof id === 'number' || typeof id === 'string') ? index.get(Number(id) | 0) : undefined);
}

class RuntimeSupervisor {
    constructor(root, selfOwner) {
        this.root = root;
        this.selfOwner = selfOwner;
        this.currentOwner = '';
        this.suppressionDepth = 0;
        this.installed = false;
        this.coverageComplete = false;
        this.patchFailures = [];
        this.ledgers = new Map();
        this.nodeOwners = new WeakMap();
        this.nodeResources = new WeakMap();
        this.patchedEventBuses = new WeakSet();
        this.moduleOwners = new Map();
        this.enabled = true;
        this.timerResources = new Map();
        this.frameResources = new Map();
        this.listenerResources = new WeakMap();
        this.eventBusResources = new WeakMap();
        this.observerStates = new WeakMap();
        this.jqueryResources = new WeakMap();
        this.jqueryOwner = '';
        this.persistentResources = new WeakMap();
        this.listenerFinalizer = typeof WeakRef === 'function' && typeof FinalizationRegistry === 'function'
            ? new FinalizationRegistry((detach) => detach()) : null;
        this.finalizer = typeof WeakRef === 'function' && typeof FinalizationRegistry === 'function'
            ? new FinalizationRegistry((resource) => this.deactivate(resource)) : null;
    }

    install(eventBus) {
        if (!this.installed) {
            this.coverageComplete = this.findPreviouslyLoadedOwners().length === 0;
            this.patchEventTargets();
            this.patchTimers();
            this.patchFetch();
            this.patchObservers();
            this.patchPersistentResources();
            this.patchJQuery();
            this.patchDomInsertion();
            this.installed = true;
        }
        this.patchEventBus(eventBus);
        return this;
    }

    findPreviouslyLoadedOwners() {
        const document = this.root.document;
        if (!document?.querySelectorAll) return [];
        return [...document.querySelectorAll('script[type="module"][src*="/scripts/extensions/third-party/"]')]
            .map((script) => extensionOwnerFromUrl(script.src))
            .filter((owner) => owner && owner !== this.selfOwner);
    }

    resolveOwner() {
        if (!this.enabled || this.suppressionDepth > 0) return '';
        if (this.currentOwner && this.currentOwner !== this.selfOwner) return this.currentOwner;
        return extensionOwnerFromStack(new Error().stack, this.selfOwner, this.moduleOwners);
    }

    registerModuleUrl(owner, url) {
        this.moduleOwners.set(url, owner);
    }

    unregisterModuleUrl(url) {
        this.moduleOwners.delete(url);
    }

    ownsNode(owner, node) {
        return this.nodeOwners.get(node) === owner;
    }

    runWithOwner(owner, callback, thisArg, args = []) {
        const previousOwner = this.currentOwner;
        this.currentOwner = owner;
        try {
            return Reflect.apply(callback, thisArg, args);
        } finally {
            this.currentOwner = previousOwner;
        }
    }

    withoutNestedTracking(callback) {
        this.suppressionDepth++;
        try {
            return callback();
        } finally {
            this.suppressionDepth--;
        }
    }

    getLedger(owner) {
        let ledger = this.ledgers.get(owner);
        if (!ledger) {
            ledger = {
                owner,
                createdAt: Date.now(),
                everTracked: false,
                resources: new Set(),
                sequence: 0,
                opaqueReasons: new Set(),
            };
            this.ledgers.set(owner, ledger);
        }
        return ledger;
    }

    track(owner, kind, cleanup, meta = {}) {
        if (!this.enabled || !owner || owner === this.selfOwner || typeof cleanup !== 'function') return null;
        const ledger = this.getLedger(owner);
        const resource = {
            owner,
            kind,
            cleanup,
            meta,
            active: true,
            sequence: ledger.sequence++,
            releases: [],
        };
        ledger.everTracked = true;
        ledger.resources.add(resource);
        return resource;
    }

    deactivate(resource) {
        if (!resource?.active) return;
        resource.active = false;
        this.ledgers.get(resource.owner)?.resources.delete(resource);
        this.finalizer?.unregister(resource);
        const releases = resource.releases;
        resource.cleanup = null;
        resource.meta = null;
        resource.releases = null;
        for (const release of releases) release();
    }

    indexResource(index, key, resource) {
        if (!resource) return;
        index.set(key, resource);
        resource.releases.push(() => {
            if (index.get(key) === resource) index.delete(key);
        });
    }

    bucket(index, target) {
        let bucket = index.get(target);
        if (!bucket) index.set(target, bucket = new Set());
        return bucket;
    }

    indexInBucket(bucket, resource) {
        bucket.add(resource);
        resource.releases.push(() => bucket.delete(resource));
    }

    trackWeak(owner, kind, target, cleanup, meta = {}) {
        if (!this.enabled || !owner || owner === this.selfOwner) return null;
        if (!this.finalizer) {
            this.markOpaque(owner, `weak-lifecycle-unavailable:${kind}`);
            return null;
        }
        const reference = new WeakRef(target);
        const resource = this.track(owner, kind, () => {
            const value = reference.deref();
            if (value) cleanup(value);
        }, { ...meta, reference });
        if (resource) this.finalizer.register(target, resource, resource);
        return resource;
    }

    setEnabled(enabled) {
        if (this.enabled === enabled) return;
        this.enabled = enabled;
        // A pause creates a coverage gap. Never certify later resources as a
        // complete runtime until the page is loaded with tracking enabled.
        this.coverageComplete = false;
        if (!enabled) {
            for (const owner of this.ledgers.keys()) this.discard(owner);
            this.moduleOwners.clear();
        }
    }

    markOpaque(owner, reason) {
        if (!this.enabled || !owner || owner === this.selfOwner) return;
        this.getLedger(owner).opaqueReasons.add(reason);
    }

    getSnapshot(owner) {
        const ledger = this.ledgers.get(owner);
        const activeResources = [...(ledger?.resources ?? [])];
        const counts = {};
        for (const resource of activeResources) {
            counts[resource.kind] = (counts[resource.kind] ?? 0) + 1;
        }
        const opaqueReasons = [...(ledger?.opaqueReasons ?? [])];
        const eligible = this.coverageComplete
            && this.patchFailures.length === 0
            && Boolean(ledger?.everTracked)
            && activeResources.length > 0
            && opaqueReasons.length === 0;
        return {
            owner,
            installed: this.installed,
            coverageComplete: this.coverageComplete,
            patchFailures: [...this.patchFailures],
            everTracked: Boolean(ledger?.everTracked),
            activeResources: activeResources.length,
            counts,
            opaqueReasons,
            eligible,
        };
    }

    getStatus() {
        return {
            installed: this.installed,
            coverageComplete: this.coverageComplete,
            patchFailures: [...this.patchFailures],
            trackedOwners: [...this.ledgers.keys()],
        };
    }

    discard(owner) {
        for (const resource of this.ledgers.get(owner)?.resources ?? []) this.deactivate(resource);
        this.ledgers.delete(owner);
    }

    async dispose(owner) {
        const ledger = this.ledgers.get(owner);
        if (!ledger) {
            return { complete: false, cleaned: 0, failures: ['runtime-ledger-missing'], counts: {} };
        }
        const resources = [...ledger.resources]
            .sort((left, right) => right.sequence - left.sequence);
        const counts = {};
        const failures = [];
        let cleaned = 0;
        for (const resource of resources) {
            if (!resource.active) continue;
            const { cleanup, kind } = resource;
            this.deactivate(resource);
            try {
                await cleanup();
                cleaned++;
                counts[kind] = (counts[kind] ?? 0) + 1;
            } catch (error) {
                failures.push(`${kind}: ${error?.message ?? error}`);
            }
        }
        if (ledger.resources.size > 0) failures.push('runtime-resources-created-during-dispose');
        if (failures.length) {
            this.markOpaque(owner, 'runtime-dispose-incomplete');
        } else if (this.ledgers.get(owner) === ledger) {
            this.ledgers.delete(owner);
        }
        return { complete: failures.length === 0, cleaned, failures, counts };
    }

    assignPatch(target, key, replacement, label) {
        try {
            target[key] = replacement;
            if (target[key] !== replacement) throw new Error('assignment was ignored');
        } catch (error) {
            this.patchFailures.push(`${label}: ${error?.message ?? error}`);
        }
    }

    patchEventTargets() {
        const prototype = this.root.EventTarget?.prototype;
        if (!prototype?.addEventListener || !prototype?.removeEventListener) return;
        const supervisor = this;
        const originalAdd = prototype.addEventListener;
        const originalRemove = prototype.removeEventListener;
        this.nativeEventAdd = originalAdd;
        this.nativeEventRemove = originalRemove;

        function addEventListener(type, listener, options) {
            if (!listener || (typeof listener !== 'function' && typeof listener !== 'object') || !supervisor.finalizer) {
                if (listener && !supervisor.finalizer) {
                    supervisor.markOpaque(supervisor.resolveOwner(), 'weak-lifecycle-unavailable:dom-listener');
                }
                return Reflect.apply(originalAdd, this, arguments);
            }
            if (typeof type === 'symbol') return Reflect.apply(originalAdd, this, arguments);
            let index = supervisor.listenerResources.get(this);
            if ((!supervisor.enabled || supervisor.suppressionDepth > 0) && !index?.size) {
                return Reflect.apply(originalAdd, this, arguments);
            }
            type = String(type);
            const normalized = listenerOptions(options);
            const { capture, once, signal } = normalized;
            let bucket = index?.get(type);
            const existing = bucket?.[capture ? 1 : 0].get(listener);
            if (existing) return Reflect.apply(originalAdd, this, [type,
                existing === NATIVE_LISTENER ? listener : existing.wrapped, normalized.native]);
            if (!supervisor.enabled || supervisor.suppressionDepth > 0 || signal?.aborted) {
                return Reflect.apply(originalAdd, this, [type, listener, normalized.native]);
            }
            const owner = supervisor.resolveOwner();
            // Ordinary native listeners need only an identity marker. Without
            // it, a later owned duplicate could wrap/cancel a native binding.
            if (!owner && !once && !signal) {
                const result = Reflect.apply(originalAdd, this, [type, listener, normalized.native]);
                if (!index) supervisor.listenerResources.set(this, index = new Map());
                if (!bucket) index.set(type, bucket = listenerBucket());
                bucket[capture ? 1 : 0].set(listener, NATIVE_LISTENER);
                bucket.count++;
                return result;
            }
            if (!index) supervisor.listenerResources.set(this, index = new Map());
            if (!bucket) index.set(type, bucket = listenerBucket());
            const entry = {
                target: owner ? new WeakRef(this) : null, index, type, listener, capture,
                once, owner, supervisor, originalRemove,
            };
            entry.wrapped = once ? makeDomListener(entry) : listener;
            bucket[capture ? 1 : 0].set(listener, entry);
            bucket.count++;
            entry.resource = owner ? supervisor.trackWeak(owner, 'dom-listener', entry, removeDomEntry) : null;
            try {
                const result = supervisor.withoutNestedTracking(() => Reflect.apply(originalAdd, this, [type, entry.wrapped, normalized.native]));
                if (signal) watchListenerAbort(entry, signal, originalAdd, originalRemove);
                return result;
            } catch (error) {
                forgetDomEntry(entry);
                throw error;
            }
        }

        function removeEventListener(type, listener, options) {
            const index = supervisor.listenerResources.get(this);
            if (!index?.size || arguments.length < 2 || typeof type === 'symbol') return Reflect.apply(originalRemove, this, arguments);
            type = String(type);
            const capture = captureValue(options);
            const entry = index.get(type)?.[capture ? 1 : 0].get(listener);
            const result = Reflect.apply(originalRemove, this, [type,
                entry && entry !== NATIVE_LISTENER ? entry.wrapped : listener, { capture }]);
            if (entry === NATIVE_LISTENER) forgetListenerIdentity(index, type, listener, capture);
            else if (entry) forgetDomEntry(entry);
            return result;
        }

        this.assignPatch(prototype, 'addEventListener', addEventListener, 'EventTarget.addEventListener');
        this.assignPatch(prototype, 'removeEventListener', removeEventListener, 'EventTarget.removeEventListener');
    }

    patchTimers() {
        const supervisor = this;
        const root = this.root;
        const originalSetTimeout = root.setTimeout;
        const originalClearTimeout = root.clearTimeout;
        const originalSetInterval = root.setInterval;
        const originalClearInterval = root.clearInterval;

        if (typeof originalSetTimeout === 'function' && typeof originalClearTimeout === 'function') {
            function setTimeout(callback, delay) {
                if (typeof callback !== 'function') return Reflect.apply(originalSetTimeout, root, arguments);
                const owner = supervisor.resolveOwner();
                if (!owner) return Reflect.apply(originalSetTimeout, root, arguments);
                let resource;
                const wrapped = function (...callbackArgs) {
                    supervisor.deactivate(resource);
                    return supervisor.runWithOwner(owner, callback, this, callbackArgs);
                };
                const args = arguments.length > 2 ? [...arguments] : [wrapped, delay];
                args[0] = wrapped;
                const id = Reflect.apply(originalSetTimeout, root, args);
                resource = supervisor.track(owner, 'timeout', () => Reflect.apply(originalClearTimeout, root, [id]), { id });
                supervisor.indexResource(supervisor.timerResources, id, resource);
                return id;
            }
            function clearTimeout(id) {
                const result = Reflect.apply(originalClearTimeout, root, [id]);
                supervisor.deactivate(resourceByHandle(supervisor.timerResources, id));
                return result;
            }
            this.assignPatch(root, 'setTimeout', setTimeout, 'setTimeout');
            this.assignPatch(root, 'clearTimeout', clearTimeout, 'clearTimeout');
        }

        if (typeof originalSetInterval === 'function' && typeof originalClearInterval === 'function') {
            function setInterval(callback, delay) {
                if (typeof callback !== 'function') return Reflect.apply(originalSetInterval, root, arguments);
                const owner = supervisor.resolveOwner();
                if (!owner) return Reflect.apply(originalSetInterval, root, arguments);
                const wrapped = function (...callbackArgs) {
                    return supervisor.runWithOwner(owner, callback, this, callbackArgs);
                };
                const args = arguments.length > 2 ? [...arguments] : [wrapped, delay];
                args[0] = wrapped;
                const id = Reflect.apply(originalSetInterval, root, args);
                const resource = supervisor.track(owner, 'interval', () => Reflect.apply(originalClearInterval, root, [id]), { id });
                supervisor.indexResource(supervisor.timerResources, id, resource);
                return id;
            }
            function clearInterval(id) {
                const result = Reflect.apply(originalClearInterval, root, [id]);
                supervisor.deactivate(resourceByHandle(supervisor.timerResources, id));
                return result;
            }
            this.assignPatch(root, 'setInterval', setInterval, 'setInterval');
            this.assignPatch(root, 'clearInterval', clearInterval, 'clearInterval');
        }

        const originalRequestAnimationFrame = root.requestAnimationFrame;
        const originalCancelAnimationFrame = root.cancelAnimationFrame;
        if (typeof originalRequestAnimationFrame === 'function' && typeof originalCancelAnimationFrame === 'function') {
            function requestAnimationFrame(callback) {
                if (typeof callback !== 'function') return Reflect.apply(originalRequestAnimationFrame, root, arguments);
                const owner = supervisor.resolveOwner();
                if (!owner) return Reflect.apply(originalRequestAnimationFrame, root, arguments);
                let resource;
                const wrapped = function (...callbackArgs) {
                    supervisor.deactivate(resource);
                    return supervisor.runWithOwner(owner, callback, this, callbackArgs);
                };
                const id = Reflect.apply(originalRequestAnimationFrame, root, [wrapped]);
                resource = supervisor.track(owner, 'animation-frame', () => Reflect.apply(originalCancelAnimationFrame, root, [id]), { id });
                supervisor.indexResource(supervisor.frameResources, id, resource);
                return id;
            }
            function cancelAnimationFrame(id) {
                const result = Reflect.apply(originalCancelAnimationFrame, root, [id]);
                supervisor.deactivate(resourceByHandle(supervisor.frameResources, id));
                return result;
            }
            this.assignPatch(root, 'requestAnimationFrame', requestAnimationFrame, 'requestAnimationFrame');
            this.assignPatch(root, 'cancelAnimationFrame', cancelAnimationFrame, 'cancelAnimationFrame');
        }
    }

    patchFetch() {
        const root = this.root;
        const originalFetch = root.fetch;
        const AbortControllerClass = root.AbortController;
        if (typeof originalFetch !== 'function' || typeof AbortControllerClass !== 'function') return;
        const supervisor = this;

        function fetch(input, init) {
            const owner = supervisor.resolveOwner();
            if (!owner) return Reflect.apply(originalFetch, this, arguments);

            const controller = new AbortControllerClass();
            const existingSignal = init?.signal === null ? null : init?.signal ?? input?.signal;
            if (existingSignal && typeof root.AbortSignal === 'function' && !(existingSignal instanceof root.AbortSignal)) {
                supervisor.markOpaque(owner, 'unsupported-fetch-signal');
                return Reflect.apply(originalFetch, this, arguments);
            }
            const add = supervisor.nativeEventAdd;
            const remove = supervisor.nativeEventRemove;
            const addAbort = (signal, callback) => supervisor.withoutNestedTracking(() => add
                ? Reflect.apply(add, signal, ['abort', callback, { once: true }])
                : signal.addEventListener('abort', callback, { once: true }));
            const removeAbort = (signal, callback) => supervisor.withoutNestedTracking(() => remove
                ? Reflect.apply(remove, signal, ['abort', callback])
                : signal.removeEventListener('abort', callback));
            let detachExistingSignal;
            if (existingSignal) {
                if (existingSignal.aborted) controller.abort(existingSignal.reason);
                else {
                    const forwardAbort = () => controller.abort(existingSignal.reason);
                    addAbort(existingSignal, forwardAbort);
                    detachExistingSignal = () => removeAbort(existingSignal, forwardAbort);
                }
            }
            const resource = supervisor.track(owner, 'fetch', () => controller.abort('extension-hot-reload'));
            const onAbort = () => supervisor.deactivate(resource);
            addAbort(controller.signal, onAbort);
            resource.releases.push(() => {
                detachExistingSignal?.();
                removeAbort(controller.signal, onAbort);
            });
            try {
                const request = Reflect.apply(originalFetch, this, [input, { ...init, signal: controller.signal }]);
                if (controller.signal.aborted) supervisor.deactivate(resource);
                return Promise.resolve(request).finally(() => supervisor.deactivate(resource));
            } catch (error) {
                supervisor.deactivate(resource);
                throw error;
            }
        }

        this.assignPatch(root, 'fetch', fetch, 'fetch');
    }

    patchObservers() {
        for (const name of ['MutationObserver', 'ResizeObserver', 'IntersectionObserver']) {
            const Original = this.root[name];
            if (typeof Original !== 'function') continue;
            const supervisor = this;
            const prototype = Original.prototype;
            const disconnect = prototype.disconnect;
            for (const method of ['observe', 'disconnect', 'unobserve']) {
                const original = prototype[method];
                if (typeof original !== 'function') continue;
                this.assignPatch(prototype, method, function () {
                    const result = Reflect.apply(original, this, arguments);
                    const state = supervisor.observerStates.get(this);
                    if (!state) return result;
                    if (method === 'observe' && supervisor.enabled) {
                        if (!state.targets.has(arguments[0])) {
                            state.targets.add(arguments[0]);
                            state.count++;
                        }
                        if (!state.resource?.active) {
                            state.resource = supervisor.trackWeak(state.owner, name, this,
                                (instance) => supervisor.disconnectObserver(instance, disconnect));
                        }
                    } else if (method === 'disconnect') {
                        state.targets = new WeakSet();
                        state.count = 0;
                        supervisor.deactivate(state.resource);
                        state.resource = null;
                    } else if (method === 'unobserve' && state.targets.delete(arguments[0]) && --state.count === 0) {
                        supervisor.deactivate(state.resource);
                        state.resource = null;
                    }
                    return result;
                }, `${name}.${method}`);
            }
            let Patched;
            Patched = new Proxy(Original, {
                construct(target, args, newTarget) {
                    const owner = supervisor.resolveOwner();
                    const actualNewTarget = newTarget === Patched ? target : newTarget;
                    if (!owner) return Reflect.construct(target, args, actualNewTarget);
                    const callback = args[0];
                    const wrapped = owner && typeof callback === 'function'
                        ? function (...callbackArgs) {
                            return supervisor.runWithOwner(owner, callback, this, callbackArgs);
                        }
                        : callback;
                    const ownedArgs = args.slice();
                    ownedArgs[0] = wrapped;
                    const instance = Reflect.construct(target, ownedArgs, actualNewTarget);
                    if (owner) {
                        if (typeof prototype.observe !== 'function' || typeof disconnect !== 'function') {
                            supervisor.markOpaque(owner, `unsupported-observer:${name}`);
                        } else {
                            supervisor.observerStates.set(instance, { owner, targets: new WeakSet(), count: 0, resource: null });
                        }
                    }
                    return instance;
                },
            });
            this.assignPatch(this.root, name, Patched, name);
        }
    }

    disconnectObserver(instance, disconnect) {
        Reflect.apply(disconnect, instance, []);
        const state = this.observerStates.get(instance);
        if (state) {
            state.targets = new WeakSet();
            state.count = 0;
            this.deactivate(state.resource);
            state.resource = null;
        }
    }

    patchPersistentResources() {
        const definitions = [
            ['Worker', 'worker', 'terminate'],
            ['SharedWorker', 'shared-worker', 'close'],
            ['WebSocket', 'websocket', 'close'],
            ['EventSource', 'event-source', 'close'],
        ];
        const patched = new WeakSet();
        for (const [name, kind, method] of definitions) {
            const Original = this.root[name];
            if (typeof Original !== 'function') continue;
            const supervisor = this;
            const prototype = name === 'SharedWorker' ? this.root.MessagePort?.prototype : Original.prototype;
            const originalClose = prototype?.[method];
            if (typeof originalClose === 'function' && !patched.has(prototype)) {
                patched.add(prototype);
                this.assignPatch(prototype, method, function () {
                    const result = Reflect.apply(originalClose, this, arguments);
                    supervisor.deactivate(supervisor.persistentResources.get(this));
                    supervisor.persistentResources.delete(this);
                    return result;
                }, `${name}.${method}`);
            }
            let Patched;
            Patched = new Proxy(Original, {
                construct(target, args, newTarget) {
                    const owner = supervisor.resolveOwner();
                    const actualNewTarget = newTarget === Patched ? target : newTarget;
                    const instance = Reflect.construct(target, args, actualNewTarget);
                    if (owner) {
                        const receiver = name === 'SharedWorker' ? instance.port : instance;
                        if (typeof originalClose !== 'function' || !receiver) {
                            supervisor.markOpaque(owner, `unsupported-persistent-resource:${kind}`);
                        } else {
                            const resource = supervisor.trackWeak(owner, kind, receiver, (value) => Reflect.apply(originalClose, value, []));
                            if (resource) {
                                supervisor.persistentResources.set(receiver, resource);
                                if (kind === 'websocket' && supervisor.nativeEventAdd) {
                                    supervisor.releaseOnEvent(resource, receiver, 'close');
                                }
                            }
                        }
                    }
                    return instance;
                },
            });
            this.assignPatch(this.root, name, Patched, name);
        }
    }

    releaseOnEvent(resource, target, type) {
        const supervisor = this;
        const onEvent = () => supervisor.deactivate(resource);
        Reflect.apply(this.nativeEventAdd, target, [type, onEvent, { once: true }]);
        resource.releases.push(eventDetacher(new WeakRef(target), type, onEvent, this.nativeEventRemove));
    }

    patchEventBus(eventBus) {
        if (!eventBus || typeof eventBus !== 'object' || this.patchedEventBuses.has(eventBus)) return;
        const originalOn = typeof eventBus.on === 'function' ? eventBus.on : null;
        const originalOnce = typeof eventBus.once === 'function' ? eventBus.once : null;
        const originalRemove = typeof eventBus.removeListener === 'function'
            ? eventBus.removeListener
            : typeof eventBus.off === 'function' ? eventBus.off : null;
        if (!originalOn || !originalRemove) return;
        const supervisor = this;
        let onceContext = null;
        let removalDepth = 0;

        function on(eventName, listener, ...args) {
            const context = onceContext;
            const owner = context?.owner ?? supervisor.resolveOwner();
            let resource;
            if (owner && typeof listener === 'function') {
                // ST once() registers its actual wrapper through on(). Track that
                // wrapper before on(), since APP_READY can fire synchronously.
                resource = supervisor.track(owner, context ? 'st-event-once' : 'st-event',
                    () => Reflect.apply(originalRemove, this, [eventName, listener]),
                    { eventBus: this, eventName, listener, originalListener: context?.listener ?? listener });
                if (resource) supervisor.indexInBucket(supervisor.bucket(supervisor.eventBusResources, this), resource);
                if (context) context.captured = true;
            }
            try {
                return supervisor.withoutNestedTracking(() => Reflect.apply(originalOn, this, [eventName, listener, ...args]));
            } catch (error) {
                supervisor.deactivate(resource);
                throw error;
            }
        }
        this.assignPatch(eventBus, 'on', on, 'eventSource.on');
        if (originalOnce) {
            this.assignPatch(eventBus, 'once', function (eventName, listener, ...args) {
                const previous = onceContext;
                const owner = supervisor.resolveOwner();
                const context = { owner, listener, captured: false };
                onceContext = context;
                try {
                    return Reflect.apply(originalOnce, this, [eventName, listener, ...args]);
                } finally {
                    onceContext = previous;
                    // Unknown emitter implementations must retain the existing
                    // conservative fallback rather than claim complete coverage.
                    if (owner && !context.captured) supervisor.markOpaque(owner, 'untracked-event-bus-once');
                }
            }, 'eventSource.once');
        }
        for (const method of ['removeListener', 'off']) {
            const original = eventBus[method];
            if (typeof original !== 'function') continue;
            this.assignPatch(eventBus, method, function (eventName, listener, ...args) {
                if (removalDepth) return Reflect.apply(original, this, [eventName, listener, ...args]);
                let result;
                removalDepth++;
                try {
                    result = Reflect.apply(original, this, [eventName, listener, ...args]);
                } finally {
                    removalDepth--;
                }
                // SillyTavern removes the first matching registration, not all
                // duplicate registrations. Keep the other live records.
                const bucket = supervisor.eventBusResources.get(this);
                if (bucket) for (const resource of bucket) {
                    if (resource.meta.eventName === eventName && resource.meta.listener === listener) {
                        supervisor.deactivate(resource);
                        break;
                    }
                }
                return result;
            }, `eventSource.${method}`);
        }
        this.patchedEventBuses.add(eventBus);
    }

    patchJQuery() {
        const jquery = this.root.jQuery;
        const prototype = jquery?.fn;
        if (!prototype?.on || !prototype?.off) return;
        const supervisor = this;
        const supported = typeof jquery._data === 'function' && typeof jquery.event?.add === 'function'
            && typeof jquery.event?.remove === 'function' && this.finalizer;
        let captureDepth = 0;
        let kind = 'jquery-event';
        const handles = (element) => {
            const result = new Set();
            const events = jquery._data(element, 'events');
            for (const type in events) {
                if (Object.hasOwn(events, type)) for (const handle of events[type]) result.add(handle);
            }
            return result;
        };

        for (const method of ['on', 'one']) {
            const original = prototype[method];
            if (typeof original !== 'function') continue;
            this.assignPatch(prototype, method, function (...args) {
                if (!supervisor.enabled) return Reflect.apply(original, this, args);
                const owner = supervisor.resolveOwner();
                if (owner && !supported) supervisor.markOpaque(owner, 'unsupported-jquery-lifecycle');
                const previousOwner = supervisor.jqueryOwner;
                const previousKind = kind;
                supervisor.jqueryOwner = owner;
                kind = method === 'one' ? 'jquery-event-once' : 'jquery-event';
                captureDepth++;
                try {
                    return supervisor.withoutNestedTracking(() => Reflect.apply(original, this, args));
                } finally {
                    captureDepth--;
                    supervisor.jqueryOwner = previousOwner;
                    kind = previousKind;
                }
            }, `jQuery.${method}`);
        }
        if (!supported) return;

        const originalAdd = jquery.event.add;
        const originalRemove = jquery.event.remove;
        const originalOff = prototype.off;
        this.assignPatch(jquery.event, 'add', function (element, ...args) {
            const owner = captureDepth ? supervisor.jqueryOwner : supervisor.resolveOwner();
            const before = owner ? handles(element) : null;
            const result = supervisor.withoutNestedTracking(() => Reflect.apply(originalAdd, this, [element, ...args]));
            if (owner) {
                const bucket = supervisor.bucket(supervisor.jqueryResources, element);
                for (const handle of handles(element)) {
                    if (before.has(handle)) continue;
                    const resource = supervisor.trackWeak(owner, kind, handle,
                        jqueryCleanup(jquery, originalOff, new WeakRef(element)),
                        { handle: new WeakRef(handle) });
                    if (resource) supervisor.indexInBucket(bucket, resource);
                }
            }
            return result;
        }, 'jQuery.event.add');
        this.assignPatch(jquery.event, 'remove', function (element, ...args) {
            const result = Reflect.apply(originalRemove, this, [element, ...args]);
            const bucket = supervisor.jqueryResources.get(element);
            if (bucket?.size) {
                const remaining = handles(element);
                for (const resource of bucket) {
                    if (!remaining.has(resource.meta.handle.deref())) supervisor.deactivate(resource);
                }
            }
            return result;
        }, 'jQuery.event.remove');
        if (typeof jquery.cleanData === 'function') {
            const originalCleanData = jquery.cleanData;
            this.assignPatch(jquery, 'cleanData', function (elements, ...args) {
                const result = Reflect.apply(originalCleanData, this, [elements, ...args]);
                for (const element of elements) {
                    for (const resource of supervisor.jqueryResources.get(element) ?? []) supervisor.deactivate(resource);
                }
                return result;
            }, 'jQuery.cleanData');
        } else {
            this.patchFailures.push('jQuery.cleanData unavailable');
        }
    }

    nodesFromInsertion(node) {
        if (!node) return [];
        if (this.root.DocumentFragment && node instanceof this.root.DocumentFragment) {
            return [...node.childNodes];
        }
        return [node];
    }

    trackInsertedNodes(owner, candidates, wasConnected) {
        for (const node of candidates) {
            if (!node || wasConnected.get(node) || !node.isConnected) {
                if (wasConnected.get(node)) {
                    this.markOpaque(owner, 'moved-existing-dom');
                    this.markOpaque(this.nodeOwners.get(node), 'owned-dom-moved');
                }
                continue;
            }
            if (this.nodeResources.get(node)?.active) continue;
            const previousOwner = this.nodeOwners.get(node);
            if (previousOwner && previousOwner !== owner) {
                this.markOpaque(owner, 'owned-dom-moved');
                this.markOpaque(previousOwner, 'owned-dom-moved');
                continue;
            }
            this.nodeOwners.set(node, owner);
            const resource = this.trackWeak(owner, 'dom-node', node, (value) => {
                if (value.isConnected) value.remove();
            });
            if (resource) this.nodeResources.set(node, resource);
        }
    }

    patchDomInsertion() {
        const NodePrototype = this.root.Node?.prototype;
        if (!NodePrototype) return;
        const supervisor = this;

        const patchNodeMethod = (name, nodeIndex) => {
            const original = NodePrototype[name];
            if (typeof original !== 'function') return;
            function insertionMethod() {
                if (!supervisor.enabled || supervisor.suppressionDepth > 0) return Reflect.apply(original, this, arguments);
                const owner = supervisor.resolveOwner();
                if (!owner) return Reflect.apply(original, this, arguments);
                const candidates = supervisor.nodesFromInsertion(arguments[nodeIndex]);
                const wasConnected = new Map();
                for (const node of candidates) wasConnected.set(node, Boolean(node.isConnected));
                if (owner && name === 'replaceChild') supervisor.markOpaque(owner, 'replaced-existing-dom');
                const result = Reflect.apply(original, this, arguments);
                if (owner) supervisor.trackInsertedNodes(owner, candidates, wasConnected);
                return result;
            }
            supervisor.assignPatch(NodePrototype, name, insertionMethod, `Node.${name}`);
        };

        patchNodeMethod('appendChild', 0);
        patchNodeMethod('insertBefore', 0);
        patchNodeMethod('replaceChild', 0);

        const ElementPrototype = this.root.Element?.prototype;
        if (!ElementPrototype) return;
        for (const name of ['append', 'prepend']) {
            const original = ElementPrototype[name];
            if (typeof original !== 'function') continue;
            function insertionMethod() {
                if (!supervisor.enabled || supervisor.suppressionDepth > 0) return Reflect.apply(original, this, arguments);
                const owner = supervisor.resolveOwner();
                if (!owner) return Reflect.apply(original, this, arguments);
                const args = [...arguments];
                const candidates = args.filter((item) => item instanceof supervisor.root.Node);
                if (owner && candidates.length !== args.length) supervisor.markOpaque(owner, 'untracked-dom-text-insertion');
                const wasConnected = new Map();
                for (const node of candidates) wasConnected.set(node, Boolean(node.isConnected));
                const result = Reflect.apply(original, this, arguments);
                if (owner) supervisor.trackInsertedNodes(owner, candidates, wasConnected);
                return result;
            }
            this.assignPatch(ElementPrototype, name, insertionMethod, `Element.${name}`);
        }
    }
}

/**
 * Install or reuse the page-wide runtime supervisor singleton.
 * @param {{eventSource?: object, selfUrl?: string}} options
 * @returns {RuntimeSupervisor}
 */
export function getRuntimeSupervisor(options = {}) {
    const root = globalThis;
    const selfOwner = extensionOwnerFromUrl(options.selfUrl ?? import.meta.url);
    let supervisor = root[SUPERVISOR_SYMBOL];
    if (!supervisor) {
        supervisor = new RuntimeSupervisor(root, selfOwner);
        Object.defineProperty(root, SUPERVISOR_SYMBOL, {
            configurable: false,
            enumerable: false,
            writable: false,
            value: supervisor,
        });
    }
    return supervisor.install(options.eventSource);
}

/**
 * Create an isolated supervisor for tests or embedded runtimes.
 * @param {object} root
 * @param {{eventSource?: object, selfUrl?: string}} options
 * @returns {RuntimeSupervisor}
 */
export function createRuntimeSupervisor(root, options = {}) {
    const selfOwner = extensionOwnerFromUrl(options.selfUrl ?? '');
    return new RuntimeSupervisor(root, selfOwner).install(options.eventSource);
}
