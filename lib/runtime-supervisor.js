// Explicit task ownership only. Never patch browser APIs or other extensions.
export class RuntimeSupervisor {
    constructor(root = globalThis) {
        this.root = root;
        this.tasks = new Set();
        this.history = [];
        this.state = 'IDLE';
    }

    start(label = 'task') {
        const task = new TaskScope(this, String(label).slice(0, 80));
        this.tasks.add(task);
        this.state = 'ACTIVE';
        return task;
    }

    async run(label, callback) {
        const task = this.start(label);
        try { return await callback(task); }
        finally { task.close(); }
    }

    cancelAll(reason = 'Operation cancelled') {
        for (const task of [...this.tasks]) task.close(reason);
    }

    getStatus() {
        return { state: this.state, tasks: this.tasks.size,
            resources: [...this.tasks].reduce((n, task) => n + task.resources.size, 0),
            history: this.history.map(item => ({ ...item, ...(item.reasons ? { reasons: [...item.reasons] } : {}) })) };
    }
}

class TaskScope {
    constructor(supervisor, label) {
        this.supervisor = supervisor;
        this.root = supervisor.root;
        this.label = label;
        this.controller = new this.root.AbortController();
        this.signal = this.controller.signal;
        this.resources = new Set();
        this.closed = false;
        this.failures = [];
        this.failureCount = 0;
    }

    check() { this.signal.throwIfAborted(); }

    // The returned handle never retains cleanup after release/cancellation.
    track(kind, cleanup) {
        this.check();
        const entry = { kind: String(kind).slice(0, 80), cleanup };
        this.resources.add(entry);
        const finish = (dispose) => {
            if (!this.resources.delete(entry)) return;
            const fn = entry.cleanup;
            entry.cleanup = null;
            if (dispose) {
                try { fn(); } catch (error) { this.recordFailure(entry.kind, error); throw error; }
            }
        };
        return { release: () => finish(false), cancel: () => finish(true) };
    }

    timeout(callback, milliseconds) {
        this.check();
        const id = this.root.setTimeout(() => {
            handle.release();
            if (!this.closed) callback();
        }, milliseconds);
        const handle = this.track('timeout', () => this.root.clearTimeout(id));
        return handle;
    }

    listen(target, type, listener, options = {}) {
        this.check();
        const capture = typeof options === 'boolean' ? options : Boolean(options.capture);
        let handle;
        const wrapped = (...args) => {
            if (options?.once) handle.cancel();
            return listener(...args);
        };
        target.addEventListener(type, wrapped, options);
        handle = this.track('listener', () => target.removeEventListener(type, wrapped, capture));
        return handle;
    }

    observe(target, options, callback) {
        this.check();
        const observer = new this.root.MutationObserver(callback);
        try { observer.observe(target, options); }
        catch (error) { observer.disconnect(); throw error; }
        return this.track('observer', () => observer.disconnect());
    }

    // Keep the deadline and abort wiring until response BODY consumption ends.
    async fetch(input, init = {}, read = response => response.text(), milliseconds = 15000) {
        this.check();
        const controller = new this.root.AbortController();
        const forward = () => controller.abort(this.signal.reason);
        const listener = this.listen(this.signal, 'abort', forward, { once: true });
        const abort = this.track('request', () => controller.abort());
        const timer = this.timeout(() => controller.abort(new DOMException('Request timed out', 'TimeoutError')), milliseconds);
        try {
            return await this.race(this.root.fetch(input, { ...init, signal: controller.signal })
                .then(response => read(response)), milliseconds, 'Request timed out');
        } finally {
            timer.cancel();
            listener.cancel();
            abort.cancel();
        }
    }

    async race(promise, milliseconds, message) {
        this.check();
        let timer, listener;
        const cancelled = new Promise((_, reject) => {
            listener = this.listen(this.signal, 'abort', () => reject(this.signal.reason), { once: true });
            timer = this.timeout(() => reject(new Error(message)), milliseconds);
        });
        try { return await Promise.race([promise, cancelled]); }
        finally { timer.cancel(); listener.cancel(); }
    }

    recordFailure(kind, error) {
        this.failureCount++;
        if (this.failures.length < 5) this.failures.push(`${kind}: ${String(error?.message ?? error).slice(0, 160)}`);
    }

    close(reason = 'Operation finished') {
        if (this.closed) return;
        this.closed = true;
        const supervisor = this.supervisor;
        supervisor.state = 'CLEANUP';
        this.controller.abort(new DOMException(reason, 'AbortError'));
        for (const entry of this.resources) {
            this.resources.delete(entry);
            const cleanup = entry.cleanup;
            entry.cleanup = null;
            try { cleanup(); } catch (error) { this.recordFailure(entry.kind, error); }
        }
        supervisor.tasks.delete(this);
        const record = { label: this.label, failures: this.failureCount };
        if (this.failures.length) record.reasons = [...this.failures];
        supervisor.history.push(record);
        if (supervisor.history.length > 50) supervisor.history.shift();
        supervisor.state = supervisor.tasks.size ? 'ACTIVE' : 'IDLE';
        this.supervisor = null;
        if (this.failures.length) console.warn('[Extension Hot Reload]', 'Task cleanup incomplete:', [...this.failures]);
        this.failures.length = 0;
        this.failureCount = 0;
    }
}

// Module instances own their supervisor. No immortal global singleton or stack
// attribution; unloading the plugin cancels only resources it explicitly owns.
export function createRuntimeSupervisor(root = globalThis) { return new RuntimeSupervisor(root); }
