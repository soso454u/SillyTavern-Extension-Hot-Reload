import test from 'node:test';
import assert from 'node:assert/strict';
import vm from 'node:vm';
import { readFile } from 'node:fs/promises';
import * as core from '../lib/core.js';
import * as helper from '../lib/tavern-helper.js';

// Exercise the actual orchestrator with host/network boundaries replaced.
const source = await readFile(new URL('../index.js', import.meta.url), 'utf8');
const updateSource = source.slice(source.indexOf('async function updateOne('), source.indexOf('\nasync function updateAllInstalled('));

function fixture(overrides = {}) {
    const calls = [];
    const oldManifest = { js: 'index.js', version: '1' };
    const nextManifest = { ...oldManifest, version: '2' };
    const context = {
        ...core, ...helper, structuredClone, LOG_PREFIX: '[test]', console: { error() {}, warn() {} },
        settings: { mode: 'force', seamlessFallback: true, reloadStyles: false },
        runtimeManifests: new Map(), runtimeModules: new Map(), runtimeGraphs: new Map(), pendingApplications: new Map(),
        updating: new Set(), deleting: new Set(), extensionsApi: { extensionTypes: {} }, extension_settings: {},
        notify: (...args) => calls.push(['notify', ...args]), log() {},
        getManifest: async () => context.runtimeManifests.get('third-party/Demo') ?? oldManifest,
        importExtensionModule: async (_id, _manifest, token) => {
            calls.push(['import', token]);
            return { version: token ? 2 : 1 };
        },
        assessManagedRuntime: async () => ({ eligible: false }),
        isGenerating: () => false,
        updateRepository: async () => ({ isUpToDate: false, shortCommitHash: 'abc' }),
        evictExtensionAssetCaches: async () => {}, fetchFreshManifest: async () => nextManifest,
        inspectExtensionEntry: async () => ({ risks: [], localDependencies: ['./child.js'] }),
        prepareFreshGraph: async () => { calls.push(['prepare']); return null; },
        warmExtensionAssets: async () => { calls.push(['warm']); },
        promiseWithTimeout: async (promise) => promise,
        invokeManifestHook: async (module, _manifest, hook) => { calls.push(['hook', module.version, hook]); },
        runtimeSupervisor: {
            getSnapshot: () => ({ activeResources: 3 }),
            dispose: async () => { calls.push(['dispose']); return { complete: true }; }, discard() {},
        },
        updateManagerRow: () => {},
        ...overrides,
    };
    const update = vm.runInNewContext(`(${updateSource})`, context);
    return { context, calls, update, oldManifest, nextManifest };
}

const runnerManifest = {
    version: '4.11.3', display_name: '酒馆助手', js: 'dist/index.js',
    homePage: 'https://github.com/N0VI028/JS-Slash-Runner',
    hooks: { activate: 'activateTauriTavernChatSurface' },
};
const runnerNext = { ...runnerManifest, version: '4.12.0' };

test('managed ChatSurface leaves the helper untouched even when force mode is requested', async () => {
    const f = fixture({
        getManifest: async () => runnerManifest, fetchFreshManifest: async () => runnerNext,
        __TAURITAVERN__: { api: { chatSurface: { isManagedOwnershipRequired: () => true } } },
    });
    const result = await f.update('JS-Slash-Runner');
    assert.equal(result.status, 'needs-page-reload');
    assert.equal(core.shouldAutoRestartUpdate(result), false);
    assert.match(result.message, /托管聊天渲染/);
    assert.equal(f.calls.some(([name]) => ['import', 'prepare', 'dispose', 'hook'].includes(name)), false);
});

test('stale helper runtime can apply an already downloaded version and verifies the new mount', async () => {
    const steps = [];
    const handoff = { unload: () => steps.push('unmount') };
    const f = fixture({
        getManifest: async () => runnerManifest, fetchFreshManifest: async () => runnerNext,
        TavernHelper: { getTavernHelperVersion: () => runnerManifest.version },
        updateRepository: async () => ({ isUpToDate: true }),
        prepareTavernHelperHandoff: () => handoff,
        prepareFreshGraph: async () => { steps.push('prepare'); return null; },
        waitForTavernHelper: async (instance, expectedVersion) => {
            assert.equal(instance, handoff);
            assert.equal(expectedVersion, runnerNext.version);
            steps.push('verify');
        },
        runtimeSupervisor: { dispose: async () => { steps.push('dispose'); return { complete: true }; } },
        importExtensionModule: async (_id, _manifest, token) => {
            assert.ok(token, 'never reimport the old helper');
            steps.push('import');
            return {};
        },
    });
    const result = await f.update('JS-Slash-Runner');
    assert.equal(result.status, 'force-reloaded');
    assert.deepEqual(steps, ['prepare', 'unmount', 'dispose', 'import', 'verify']);
});

test('helper generation guard downloads the update without unloading the running panel', async () => {
    const f = fixture({
        getManifest: async () => runnerManifest, fetchFreshManifest: async () => runnerNext,
        isGenerating: () => true,
    });
    const result = await f.update('JS-Slash-Runner');
    assert.equal(core.shouldAutoRestartUpdate(result), false);
    assert.match(result.message, /生成结束/);
    assert.equal(f.context.pendingApplications.has('third-party/JS-Slash-Runner'), true);
    assert.equal(f.calls.some(([name]) => ['prepare', 'dispose'].includes(name)), false);
});

test('force mode bypasses multi-file fallback, prepares first and cleans tracked resources', async () => {
    const f = fixture();
    const result = await f.update('Demo');
    assert.equal(result.status, 'force-reloaded');
    assert.equal(result.allowAutoRestart, false);
    const prepare = f.calls.findIndex(([name]) => name === 'prepare');
    const dispose = f.calls.findIndex(([name]) => name === 'dispose');
    const freshImport = f.calls.findIndex(([name, token]) => name === 'import' && token);
    assert.ok(prepare < dispose && dispose < freshImport);
    assert.equal(f.context.runtimeModules.get('third-party/Demo').version, 2);
    assert.equal(f.context.pendingApplications.size, 0);
    assert.equal(f.calls.some(([name, token]) => name === 'import' && !token), false);
});

test('graph preparation failure preserves old runtime and can retry an already updated repository', async () => {
    const f = fixture({ prepareFreshGraph: async () => { throw new Error('unsupported cycle'); } });
    let result = await f.update('Demo');
    assert.equal(result.status, 'needs-page-reload');
    assert.equal(core.shouldAutoRestartUpdate(result), false);
    assert.equal(f.calls.some(([name]) => name === 'dispose'), false);
    assert.equal(f.context.runtimeManifests.get('third-party/Demo').version, '1');
    assert.equal(f.context.pendingApplications.size, 1);
    f.context.prepareFreshGraph = async () => null;
    f.context.updateRepository = async () => ({ isUpToDate: true });
    result = await f.update('Demo');
    assert.equal(result.status, 'force-reloaded');
    assert.equal(f.context.pendingApplications.size, 0);
});

test('manifest structure changes in force mode never qualify for automatic navigation', async () => {
    const f = fixture({ fetchFreshManifest: async () => ({ js: 'other.js', version: '2' }) });
    const result = await f.update('Demo');
    assert.equal(result.status, 'needs-page-reload');
    assert.equal(core.shouldAutoRestartUpdate(result), false);
    assert.equal(f.calls.some(([name]) => ['dispose', 'warm', 'prepare'].includes(name)), false);
});

test('failed activation in force mode reports partial runtime changes without automatic refresh', async () => {
    const f = fixture({ invokeManifestHook: async () => { throw new Error('activation failed'); } });
    const result = await f.update('Demo');
    assert.equal(result.recoveryReason, 'runtime-touched');
    assert.equal(core.shouldAutoRestartUpdate(result), false);
    assert.equal(f.context.runtimeManifests.get('third-party/Demo').version, '1');
    const count = f.calls.length;
    const retry = await f.update('Demo', null, { quiet: true });
    assert.equal(core.shouldAutoRestartUpdate(retry), false);
    assert.equal(f.calls.length, count);
});

test('uses the currently activated namespace when updating or deleting a hot-reloaded extension', async () => {
    const start = source.indexOf('async function importExtensionModule(');
    const fn = source.slice(start, source.indexOf('\nasync function prepareFreshGraph(', start));
    const live = { dispose() {} };
    const runtimeModules = new Map([['third-party/Demo', live]]);
    const getModule = vm.runInNewContext(`(${fn})`, { runtimeModules });
    assert.equal(await getModule('third-party/Demo', { js: 'index.js' }), live);
});

test('safe mode retains its verified restart fallback and force bulk override is isolated', async () => {
    const f = fixture({ settings: { mode: 'safe', seamlessFallback: true } });
    const safe = await f.update('Demo');
    assert.equal(core.shouldAutoRestartUpdate(safe), true);
    const forced = await f.update('Demo', null, { mode: 'force' });
    assert.equal(forced.status, 'force-reloaded');
    assert.equal(f.context.settings.mode, 'safe');
});

test('disabled extensions update files without importing scripts or preparing graphs', async () => {
    const f = fixture({
        extension_settings: { disabledExtensions: ['third-party/Demo'] },
        fetchFreshManifest: async () => ({ js: 'changed-entry.js', version: '2' }),
    });
    const result = await f.update('Demo');
    assert.equal(result.status, 'updated-disabled');
    assert.equal(f.calls.some(([name]) => ['import', 'prepare', 'dispose'].includes(name)), false);
});

test('the no-refresh batch checks every installed third-party extension and never schedules restart', async () => {
    const start = source.indexOf('async function updateAllInstalled(');
    const fn = source.slice(start, source.indexOf('\nfunction scheduleEnsureUi(', start));
    const calls = [];
    const button = { disabled: false, classList: { contains: () => false }, querySelector: () => null };
    const context = {
        ...core, BULK_BUTTON_CLASS: 'bulk', bulkUpdating: false,
        settings: { mode: 'safe', seamlessFallback: true },
        getInstalledUpdateTargets: () => [{ id: 'third-party/one' }, { id: 'third-party/two' }],
        updateOne: async (id, _button, options) => {
            calls.push([id, options.mode]);
            return id.endsWith('/one') ? { status: 'up-to-date' }
                : { status: 'needs-page-reload', updateVerified: true, allowAutoRestart: false };
        },
        notify: (_type, message) => calls.push(message),
        requestSeamlessRestart: async () => { throw new Error('Unexpected navigation'); },
    };
    const updateAll = vm.runInNewContext(`(${fn})`, context);
    await updateAll(button, { mode: 'force' });
    assert.deepEqual(calls.slice(0, 2), [['third-party/one', 'force'], ['third-party/two', 'force']]);
    assert.match(calls[2], /1 个已是最新，1 个待手动刷新/);
    assert.equal(button.disabled, false);
});

test('defaults existing installs to no-refresh once, then respects the chosen mode', () => {
    const defaultsStart = source.indexOf('const DEFAULT_SETTINGS = ');
    const defaults = source.slice(defaultsStart, source.indexOf('\nconst { extension_settings', defaultsStart));
    const start = source.indexOf('function loadSettings(');
    const fn = source.slice(start, source.indexOf('\nfunction persistSettings(', start));
    const extension_settings = { test: { mode: 'safe', interceptUpdateButtons: false } };
    const context = { extension_settings, MODULE_ID: 'test', HOT_RELOAD_MODE: core.HOT_RELOAD_MODE };
    const load = vm.runInNewContext(`${defaults}\nlet settings;\n(${fn})`, context);
    load();
    assert.equal(extension_settings.test.mode, 'force');
    assert.equal(extension_settings.test.interceptUpdateButtons, false);
    extension_settings.test.mode = 'safe';
    load();
    assert.equal(extension_settings.test.mode, 'safe');
});

test('failed activation disposes newly registered resources before attempting old-hook rollback', async () => {
    const steps = [];
    let live = 2;
    const f = fixture({
        getManifest: async () => ({ js: 'index.js', version: '1', hooks: { hot_reload: 'cleanup' } }),
        fetchFreshManifest: async () => ({ js: 'index.js', version: '2', hooks: { hot_reload: 'cleanup' } }),
        importExtensionModule: async () => ({ cleanup: () => { steps.push('old-cleanup'); live = 0; } }),
        runtimeSupervisor: {
            getSnapshot: () => ({ activeResources: live }),
            discard() { steps.push('discard'); },
            async dispose() { steps.push('partial-dispose'); live = 0; return { complete: true }; },
        },
        invokeManifestHook: async (_module, _manifest, _hook, context) => {
            if (context.reason === 'hot-update-rollback') { steps.push('rollback'); return; }
            live = 3;
            steps.push('failed-activation');
            throw new Error('new activation failed');
        },
    });
    const result = await f.update('Demo');
    assert.equal(result.status, 'needs-page-reload');
    assert.deepEqual(steps, ['old-cleanup', 'discard', 'failed-activation', 'partial-dispose', 'rollback']);
    assert.equal(live, 0);
});

for (const succeeds of [true, false]) test(`deletion ${succeeds ? 'releases owner caches' : 'retains graph for rollback'} without affecting another owner`, async () => {
    const steps = [];
    const owner = 'third-party/Demo';
    const manifest = { js: 'index.js', hooks: { hot_reload: 'cleanup' } };
    const module = { cleanup() { steps.push('cleanup'); } };
    const graph = { dispose() { steps.push('revoke'); } };
    const other = {};
    const context = {
        ...core, structuredClone, LOG_PREFIX: '[test]', console: { error() {}, warn() {} },
        Popup: class { show() { return 1; } }, POPUP_TYPE: { CONFIRM: 1 }, POPUP_RESULT: { AFFIRMATIVE: 1 }, escapeHtml: value => value,
        deleting: new Set(), updating: new Set(), extension_settings: {}, extensionsApi: { extensionTypes: {} }, settings: { seamlessFallback: false },
        getManifest: async () => manifest, importExtensionModule: async () => module, assessManagedRuntime: async () => ({ eligible: false }),
        promiseWithTimeout: async promise => promise,
        invokeManifestHook: async (_module, _manifest, hook) => { steps.push(hook); },
        deleteRepository: async () => { if (!succeeds) throw new Error('offline'); },
        runtimeManifests: new Map([[owner, manifest], ['third-party/Other', other]]),
        runtimeModules: new Map([[owner, module], ['third-party/Other', other]]),
        runtimeGraphs: new Map([[owner, graph], ['third-party/Other', other]]),
        pendingApplications: new Map([[owner, {}], ['third-party/Other', other]]),
        runtimeSupervisor: { discard: id => steps.push(`discard:${id}`) },
        removeExtensionStyles() {}, removeManagerRows() {}, saveSettings: async () => {}, loadExtensionSettings: async () => {}, notify() {},
    };
    const start = source.indexOf('async function confirmAndDelete(');
    const fn = vm.runInNewContext(`(${source.slice(start, source.indexOf('\nasync function replaceStyles(', start))})`, context);
    await fn('Demo');
    for (const map of [context.runtimeManifests, context.runtimeModules, context.runtimeGraphs, context.pendingApplications]) {
        assert.equal(map.has(owner), !succeeds);
        assert.equal(map.get('third-party/Other'), other);
    }
    assert.equal(context.deleting.size, 0);
    assert.deepEqual(steps, succeeds ? ['cleanup', 'revoke', `discard:${owner}`] : ['cleanup', 'activate']);
});
