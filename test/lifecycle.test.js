import test from 'node:test';
import assert from 'node:assert/strict';
import vm from 'node:vm';
import { readFile } from 'node:fs/promises';
import { createRuntimeSupervisor } from '../lib/runtime-supervisor.js';
const source = await readFile(new URL('../index.js', import.meta.url), 'utf8');
const code = source.slice(source.indexOf('function teardown()'), source.indexOf('// Compatibility with SillyTavern')).replaceAll('export function ', 'function ');

test('duplicate activation, disable and reactivation own only minimal listeners and preserve another running extension', () => {
    const eventHandlers = new Set(), documentHandlers = new Set();
    const supervisor = createRuntimeSupervisor();
    const currentModule = {}, currentGraph = { dispose() { throw new Error('must not revoke another running extension'); } };
    const runtimeModules = new Map([['third-party/Demo', currentModule]]);
    const runtimeGraphs = new Map([['third-party/Demo', currentGraph]]);
    const context = vm.createContext({
        runtimeSupervisor: supervisor, runtimeModules, runtimeGraphs, pendingApplications: new Map(),
        event_types: { EXTENSION_SETTINGS_LOADED: 'settings' },
        eventSource: { on: (_e, fn) => eventHandlers.add(fn), removeListener: (_e, fn) => eventHandlers.delete(fn) },
        document: { addEventListener: (_e, fn) => documentHandlers.add(fn), removeEventListener: (_e, fn) => documentHandlers.delete(fn), getElementById: () => null, querySelectorAll: () => [] },
        LOG_PREFIX: '[test]', ROOT_ID: 'root', RESTART_OVERLAY_ID: 'overlay', BULK_BUTTON_CLASS: 'bulk', INSTANCE_SYMBOL: Symbol('instance'),
        console: { info() {} }, loadSettings() {}, log() {}, scheduleRestartStateRestore() {}, renderSettings() {}, ensureUi() {}, captureUpdateClick() {},
        clearLateRestoreWatchers() {}, stopManagerSession() { supervisor.cancelAll(); },
    });
    vm.runInContext(`let initialized=false, disposed=false, compatibilityReadyListener=null, restoreReadyHandler=null, restoreFallbackTimer=null, generationResumeHandler=null;\n${code}`, context);
    const run = code => vm.runInContext(code, context);
    for (let i = 0; i < 20; i++) {
        run('onActivate(); onActivate(); onInstall()');
        assert.equal(eventHandlers.size, 1);
        assert.equal(documentHandlers.size, 1);
        const task = supervisor.start('pending');
        task.timeout(() => {}, 50000);
        run('onDisable(); onDisable()');
        assert.equal(supervisor.state, 'IDLE');
        assert.equal(eventHandlers.size, 0);
        assert.equal(documentHandlers.size, 0);
        assert.equal(runtimeModules.get('third-party/Demo'), currentModule);
        assert.equal(runtimeGraphs.get('third-party/Demo'), currentGraph);
    }
});
