import * as extensionsApi from '../../../extensions.js';
import {
    eventSource,
    event_types,
    getRequestHeaders,
    isGenerating,
    saveSettings,
    saveSettingsDebounced,
} from '../../../../script.js';
import { POPUP_RESULT, POPUP_TYPE, Popup } from '../../../popup.js';
import { escapeHtml } from '../../../utils.js';
import {
    HOT_RELOAD_MODE,
    buildRestartNavigationUrl,
    buildAssetUrl,
    classifyScriptReload,
    findCleanupHook,
    findDeletionHook,
    findLocalModuleDependencies,
    findManagedRuntimeRisks,
    findManifestStructureChanges,
    hasSelfManagedModules,
    isSameAsset,
    isUpdateAllLabel,
    isUpdateEnabledLabel,
    listThirdPartyIds,
    normalizeRepositoryUpdateResult,
    normalizeDrawerTitle,
    normalizeExternalId,
    normalizeRestartPath,
    resolveExtensionType,
    shouldAutoRestartUpdate,
    stripRestartNavigationToken,
    toInternalId,
    withCacheBuster,
} from './lib/core.js?v=2.0.4';
import { createRuntimeSupervisor } from './lib/runtime-supervisor.js?v=2.0.4';
import { parse } from './vendor/es-module-lexer.js';
import { prepareModuleGraph } from './lib/module-graph.js?v=2.0.4';
import { isTavernHelperManifest, readTavernHelperVersion, usesStartupOnlyChatSurface } from './lib/core.js?v=2.0.4';

const PLUGIN_VERSION = '2.0.4';
const MODULE_ID = 'extension_hot_reload';
const LOG_PREFIX = '[Extension Hot Reload]';
const ROOT_ID = 'extension-hot-reload-settings';
const BULK_BUTTON_CLASS = 'extension-hot-reload-all';
const SINGLE_TARGET_ID = 'extension-hot-reload-target';
const RESTART_OVERLAY_ID = 'extension-hot-reload-restart-overlay';
const RESTART_STATE_KEY = 'extension-hot-reload:restart-state';
const RESTART_STATE_MAX_AGE = 2 * 60 * 1000;
const RESTART_STATE_VERSION = 3;
const RESTART_READY_FALLBACK_TIMEOUT = 6000;
const LATE_RESTORE_TIMEOUT = 4000;
const REPOSITORY_REQUEST_TIMEOUT = 120000;
const ASSET_REQUEST_TIMEOUT = 15000;

const DEFAULT_SETTINGS = Object.freeze({
    interceptUpdateButtons: true,
    interceptDeleteButtons: true,
    showBulkButton: true,
    reloadStyles: true,
    seamlessFallback: true,
    mode: HOT_RELOAD_MODE.FORCE,
    modePreferenceVersion: 1,
    verboseLogging: false,
});

const { extension_settings, loadExtensionSettings } = extensionsApi;

// These are CURRENT running extensions, not completed tasks. Their namespace
// and lazy Blob URLs must survive disabling/re-enabling the updater itself.
// Replacing/deleting a target drops its previous namespace and graph.
const LIVE_STATE_SYMBOL = Symbol.for('sillytavern.extension-hot-reload.active-modules-v2');
const liveState = globalThis[LIVE_STATE_SYMBOL] ??= {
    manifests: new Map(), modules: new Map(), graphs: new Map(), pending: new Map(), counts: new Map(),
};
const runtimeManifests = liveState.manifests;
const runtimeModules = liveState.modules;
const runtimeGraphs = liveState.graphs;
const pendingApplications = liveState.pending;
const reloadCounts = liveState.counts;
const MAX_HOT_RELOADS = 3; // ESM registry entries cannot be freed without navigation.
const SELF_ID = decodeURIComponent(new URL('.', import.meta.url).pathname).match(/extensions\/(third-party\/[^/]+)\//)?.[1];
const INSTANCE_SYMBOL = Symbol.for('sillytavern.extension-hot-reload.instance-v2');
/** @type {Set<string>} */
const updating = new Set();
/** @type {Set<string>} */
const deleting = new Set();

let initialized = false;
let disposed = false;
const runtimeSupervisor = createRuntimeSupervisor();
let managerTask = null;
let managerUiFrame = null;
let managerFrameResource = null;
let managerUiState = null;
let managerMutations = [];
const batchRowIndexes = new Set();
let lastCacheClear = { durationMs: null, cacheCount: 0, scannedEntries: 0, deleted: 0, status: '未执行' };
let settings = null;
let compatibilityReadyListener = null;
let restoreReadyHandler = null;
let restoreFallbackTimer = null;
let lateRestoreObserver = null;
let lateRestoreFrame = null;
let lateRestoreTimer = null;
let restoreInteractionHandler = null;
let generationResumeHandler = null;
let restoreTask = null;
let restoreStartupFrame = null;
let restartPending = false;
let bulkUpdating = false;

async function runAction(label, callback) {
    try { return await runtimeSupervisor.run(label, callback); }
    catch (error) {
        const cancelled = error?.name === 'AbortError';
        notify(cancelled ? 'info' : 'error', cancelled
            ? '操作已停止。已发送到服务器的更新可能仍在完成，请重新检查版本。'
            : `操作失败：${error?.message ?? error}`);
        return { status: cancelled ? 'cancelled' : 'failed', updateVerified: false };
    }
}

function log(...args) {
    if (settings?.verboseLogging) {
        console.debug(LOG_PREFIX, ...args);
    }
}

function notify(type, message, title = '扩展热更新') {
    const toaster = globalThis.toastr;
    if (toaster && typeof toaster[type] === 'function') {
        toaster[type](message, title, { timeOut: type === 'error' ? 7000 : 5000, escapeHtml: true });
        return;
    }
    console[type === 'error' ? 'error' : 'info'](LOG_PREFIX, title, message);
}

function loadSettings() {
    const saved = extension_settings[MODULE_ID];
    settings = Object.assign({}, DEFAULT_SETTINGS, saved && typeof saved === 'object' ? saved : {});
    if (!Object.values(HOT_RELOAD_MODE).includes(settings.mode)) {
        settings.mode = DEFAULT_SETTINGS.mode;
    }
    settings.modePreferenceVersion = DEFAULT_SETTINGS.modePreferenceVersion;
    extension_settings[MODULE_ID] = settings;
}

function persistSettings() {
    extension_settings[MODULE_ID] = settings;
    saveSettingsDebounced();
}

async function getManifest(internalId, task) {
    if (typeof extensionsApi.findExtension === 'function' && !extensionsApi.findExtension(internalId)) return null;
    const cached = runtimeManifests.get(internalId);
    if (typeof extensionsApi.getExtensionManifest === 'function') {
        const hostManifest = extensionsApi.getExtensionManifest(internalId);
        return hostManifest ? cached ?? hostManifest : null;
    }
    if (cached) return cached;

    // `getExtensionManifest` was added after lifecycle hooks. SillyTavern
    // versions without that export must still be able to load this module;
    // fetch the same manifest directly instead of making the whole static
    // import fail before the settings drawer can render.
    try {
        const manifest = await fetchFreshManifest(internalId, `compat-${Date.now()}`, task);
        runtimeManifests.set(internalId, manifest);
        return manifest;
    } catch (error) {
        if (error?.name === 'AbortError') throw error;
        console.warn(LOG_PREFIX, `Could not resolve manifest for ${internalId}:`, error);
        return null;
    }
}

function getSettingsHost() {
    return document.querySelector('#extensions_settings2')
        ?? document.querySelector('#extensions_settings')
        ?? document.querySelector('#extensions_settings_block');
}

function checkboxRow(label, key, help) {
    const row = document.createElement('label');
    row.className = 'checkbox_label ehr-setting-row';

    const input = document.createElement('input');
    input.type = 'checkbox';
    input.checked = Boolean(settings[key]);
    input.addEventListener('change', () => {
        settings[key] = input.checked;
        persistSettings();
        decorateManager();
    });

    const text = document.createElement('span');
    const title = document.createElement('strong');
    title.textContent = label;
    const description = document.createElement('small');
    description.textContent = help;
    text.append(title, description);
    row.append(input, text);
    return row;
}

function getInstalledUpdateTargets() {
    return listThirdPartyIds(extensionsApi.extensionTypes, extensionsApi.extensionNames).flatMap((id) => {
        const hostManifest = extensionsApi.getExtensionManifest?.(id);
        if (!hostManifest && extensionsApi.getExtensionManifest) return [];
        const manifest = runtimeManifests.get(id) ?? hostManifest;
        return { id, label: manifest?.display_name || id.slice('third-party/'.length) };
    }).sort((a, b) => a.label.localeCompare(b.label) || a.id.localeCompare(b.id));
}

function refreshSingleUpdateTargets() {
    const select = document.getElementById(SINGLE_TARGET_ID);
    if (!select || select.disabled) return;
    const targets = getInstalledUpdateTargets();
    const options = [{ id: '', label: targets.length ? '选择插件' : '暂无第三方插件' }, ...targets];
    const current = select.value;
    if (select.options.length !== options.length || options.some(({ id, label }, i) => select.options[i]?.value !== id || select.options[i]?.text !== label)) {
        select.replaceChildren(...options.map(({ id, label }) => new Option(label, id)));
        select.value = targets.some(({ id }) => id === current) ? current : '';
    }
    select.nextElementSibling.disabled = !select.value;
}

function makeSingleUpdateRow() {
    const row = document.createElement('div');
    row.className = 'ehr-mode-row';
    const label = document.createElement('label');
    label.htmlFor = SINGLE_TARGET_ID;
    label.textContent = '单独更新';
    const controls = document.createElement('div');
    controls.className = 'ehr-single-update-controls';
    const select = document.createElement('select');
    select.id = SINGLE_TARGET_ID;
    select.className = 'text_pole';
    const button = document.createElement('button');
    button.type = 'button';
    button.className = 'menu_button';
    button.textContent = '不刷新更新';
    button.disabled = true;
    select.addEventListener('focus', refreshSingleUpdateTargets);
    select.addEventListener('change', () => { button.disabled = !select.value; });
    button.addEventListener('click', async () => {
        const id = select.value;
        if (!id || select.disabled) return;
        select.disabled = true;
        button.disabled = true;
        button.textContent = '更新中…';
        try {
            const result = await updateOne(id, button, { mode: HOT_RELOAD_MODE.FORCE });
            if (result.status === 'busy') notify('info', '这个插件正在处理中。');
        } finally {
            select.disabled = false;
            button.textContent = '不刷新更新';
            refreshSingleUpdateTargets();
        }
    });
    const clear = document.createElement('button');
    clear.type = 'button';
    clear.className = 'menu_button';
    clear.textContent = '清理所选插件文件缓存';
    clear.addEventListener('click', async () => {
        const id = select.value;
        if (!id) return notify('info', '请先选择插件。');
        if (select.disabled || clear.disabled) return;
        clear.disabled = true;
        select.disabled = true;
        try {
            await runAction('clear-cache', async task => {
                const count = await evictExtensionAssetCaches(id, task);
                task.check();
                notify(lastCacheClear.status === '完成' ? 'success' : 'warning',
                    `${id} 文件缓存清理${lastCacheClear.status}，删除 ${count} 项。达到模块上限时请保存现场并刷新。`);
            });
        } finally {
            clear.disabled = false;
            select.disabled = false;
        }
    });
    const refresh = document.createElement('button');
    refresh.type = 'button';
    refresh.className = 'menu_button';
    refresh.textContent = '保存现场并刷新（释放模块缓存）';
    refresh.addEventListener('click', () => {
        if (updating.size || deleting.size || bulkUpdating || clear.disabled) return notify('info', '请等待当前操作完成。');
        void requestSeamlessRestart([], 'refresh');
    });
    controls.append(select, button, clear, refresh);
    row.append(label, controls);
    return row;
}

function renderSettings() {
    const host = getSettingsHost();
    if (!host) {
        log('Extension settings host was not found.');
        return false;
    }

    document.getElementById(ROOT_ID)?.remove();

    const root = document.createElement('div');
    root.id = ROOT_ID;
    root.className = 'inline-drawer ehr-container';

    const header = document.createElement('div');
    header.className = 'inline-drawer-toggle inline-drawer-header';
    const heading = document.createElement('b');
    heading.className = 'ehr-drawer-title';
    const headingText = document.createElement('span');
    headingText.textContent = '扩展热更新';
    heading.append(headingText);
    const drawerIcon = document.createElement('div');
    drawerIcon.className = 'inline-drawer-icon fa-solid fa-circle-chevron-down down';
    header.append(heading, drawerIcon);

    const body = document.createElement('div');
    body.className = 'inline-drawer-content ehr-body';

    const intro = document.createElement('div');
    intro.className = 'ehr-notice';
    intro.textContent = '默认空闲，点击才运行。扩展提供清理钩子时安全热载入，其余更新文件后手动刷新。';

    body.append(
        intro,
        checkboxRow('接管单个扩展的更新按钮', 'interceptUpdateButtons', '点击原下载图标时执行智能热更新。'),
        checkboxRow('接管扩展删除按钮', 'interceptDeleteButtons', '删除后立即卸载；不兼容脚本自动无感重启。'),
        checkboxRow('显示“更新全部（不刷新）”', 'showBulkButton', '在扩展管理器里一次检查所有第三方插件。'),
        checkboxRow('立即替换样式文件', 'reloadStyles', 'CSS 可安全热替换，通常无需刷新页面。'),
        checkboxRow('兼容模式允许自动重启', 'seamlessFallback', '需要重启时保存输入和聊天位置，回来后恢复。'),
    );

    const modeRow = document.createElement('label');
    modeRow.className = 'ehr-mode-row';
    const modeText = document.createElement('span');
    modeText.innerHTML = '<strong>脚本策略</strong><small>普通更新按钮使用这个设置。</small>';
    const select = document.createElement('select');
    select.className = 'text_pole';
    select.append(new Option('不刷新（默认）', HOT_RELOAD_MODE.FORCE), new Option('兼容模式（必要时重启）', HOT_RELOAD_MODE.SAFE));
    select.value = settings.mode;
    select.addEventListener('change', () => {
        settings.mode = select.value;
        persistSettings();
    });
    modeRow.append(modeText, select);
    const policy = document.createElement('div');
    policy.className = 'ehr-script-policy';
    policy.append(modeRow, makeSingleUpdateRow());
    body.append(policy, checkboxRow('输出详细日志', 'verboseLogging', '在浏览器控制台记录热更新的每个阶段。'));

    const protocol = document.createElement('p');
    protocol.className = 'ehr-protocol';
    protocol.textContent = '扩展作者可在 manifest hooks 中声明 hot_reload、unload 或 disable，使脚本进入安全热更新路径。';

    const footer = document.createElement('div');
    footer.className = 'ehr-footer';
    const version = document.createElement('span');
    version.className = 'ehr-version';
    version.textContent = `v${PLUGIN_VERSION}`;
    footer.append(version);
    const cancel = document.createElement('button');
    cancel.type = 'button';
    cancel.className = 'menu_button';
    cancel.textContent = '取消当前任务';
    cancel.addEventListener('click', () => runtimeSupervisor.cancelAll('用户取消操作；服务器已接收的更新可能仍会完成'));
    const diagnose = document.createElement('button');
    diagnose.type = 'button';
    diagnose.className = 'menu_button';
    diagnose.textContent = '查看任务诊断';
    diagnose.addEventListener('click', () => {
        const status = getDiagnostics();
        notify('info', `${status.state}；运行扩展 ${status.runningNamespaces}，保留模块图 ${status.retainedGraphs}（${status.graphModules} 个模块），临时任务 ${status.temporaryTasks} / 资源 ${status.temporaryResources}，待刷新 ${status.pending}；缓存清理 ${status.cacheClear.status}${status.cacheClear.durationMs === null ? '' : `，${status.cacheClear.durationMs}ms / ${status.cacheClear.cacheCount} 个缓存 / 扫描 ${status.cacheClear.scannedEntries} 项 / 删除 ${status.cacheClear.deleted} 项`}。`);
    });
    footer.prepend(diagnose, cancel);
    body.append(protocol, footer);

    root.append(header, body);
    host.append(root);
    refreshSingleUpdateTargets();
    return true;
}

function makeBulkButton() {
    const button = document.createElement('button');
    button.type = 'button';
    button.className = `menu_button menu_button_icon ${BULK_BUTTON_CLASS}`;
    button.title = '检查所有已安装的第三方插件，更新时保持当前页面';
    const icon = document.createElement('i');
    icon.className = 'fa-solid fa-fire-flame-curved fa-fw';
    const label = document.createElement('span');
    label.textContent = '更新全部（不刷新）';
    button.append(icon, label);
    button.addEventListener('click', (event) => {
        event.preventDefault();
        event.stopPropagation();
        void updateAllInstalled(button, { mode: HOT_RELOAD_MODE.FORCE });
    });
    return button;
}

function bulkUpdateScope(control) {
    const labels = [
        control.dataset?.i18n,
        control.getAttribute?.('aria-label'),
        control.getAttribute?.('title'),
        control.textContent,
    ];
    if (labels.some(isUpdateAllLabel)) return 'all';
    if (labels.some(isUpdateEnabledLabel)) return 'enabled';
    return '';
}

function findManagerToolbars(root = document) {
    const toolbars = new Set();
    const managers = root.matches?.('.extensions_info') ? [root] : root.querySelectorAll('.extensions_info');
    for (const manager of managers) {
        for (const toolbar of manager.querySelectorAll('.extensions_toolbar')) toolbars.add(toolbar);
        const popup = manager.closest('.popup, dialog, .dialogue_popup, #dialogue_popup');
        const scope = popup ?? manager;
        const controls = scope.querySelectorAll('button, .menu_button, [role="button"]');
        const updateAllControl = [...controls].find((control) => bulkUpdateScope(control) === 'all');
        if (!updateAllControl) continue;

        const toolbar = updateAllControl.closest(
            '.extensions_toolbar, .popup-controls, #dialogue_popup_controls, .dialogue_popup_controls',
        ) ?? updateAllControl.parentElement;
        if (toolbar && scope.contains(toolbar)) {
            toolbars.add(toolbar);
        }
    }

    return [...toolbars];
}

function decorateManager(blocks = null, scopes = null) {
    for (const block of blocks ?? document.querySelectorAll('.extensions_info .extension_block')) {
        if (!block.isConnected) continue;
        if (!block.dataset.name) continue;
        const pending = pendingApplications.get(toInternalId(block.dataset.name));
        if (!pending) continue;
        const button = block.querySelector('.btn_update');
        button?.classList.remove('displayNone');
        if (button && pending.installedForUser) button.title = '已安装当前用户版，请刷新页面';
        else if (button) button.title = pending.runtimeTouched
            ? '运行时已部分变更，请手动刷新恢复'
            : '文件已更新，点击重试应用到当前页面';
    }
    for (const scope of scopes ?? [document]) {
        if (scope !== document && !scope.isConnected) continue;
        scope.querySelectorAll(`.${BULK_BUTTON_CLASS}`).forEach((button) => {
            button.classList.toggle('displayNone', !settings?.showBulkButton);
        });
        if (!settings?.showBulkButton) continue;
        for (const toolbar of findManagerToolbars(scope)) {
            if (!toolbar.querySelector(`.${BULK_BUTTON_CLASS}`)) toolbar.prepend(makeBulkButton());
        }
    }
}

function ensureUi(blocks = null, scopes = null) {
    if (!document.getElementById(ROOT_ID)) renderSettings();
    else if (blocks === null) refreshSingleUpdateTargets();
    decorateManager(blocks, scopes);
}

function addIndexedBlock(index, block) {
    if (!block?.isConnected || !block.matches('.extension_block') || !block.dataset.name) return;
    let id;
    try { id = normalizeExternalId(block.dataset.name); } catch { return; }
    let rows = index.get(id);
    if (!rows) index.set(id, rows = new Set());
    rows.add(block);
}

function removeIndexedBlock(index, block, name = block.dataset.name) {
    let id;
    try { id = normalizeExternalId(name); } catch { return; }
    const rows = index.get(id);
    rows?.delete(block);
    if (rows?.size === 0) index.delete(id);
}

function indexManagerSubtree(index, root) {
    if (!root?.isConnected && root !== document) return;
    if (root.matches?.('.extensions_info .extension_block')) addIndexedBlock(index, root);
    root.querySelectorAll('.extensions_info .extension_block').forEach((block) => addIndexedBlock(index, block));
}

function indexManagerToolbar(toolbar, state) {
    if (!toolbar?.isConnected || !state.popup.contains(toolbar)) return;
    state.toolbars.add(toolbar);
    if (!toolbar.querySelector(`.${BULK_BUTTON_CLASS}`) && settings?.showBulkButton) toolbar.prepend(makeBulkButton());
}

function initializeManagerIndex(manager, state) {
    if (!manager?.isConnected) return;
    indexManagerSubtree(state.rows, manager);
    for (const index of batchRowIndexes) indexManagerSubtree(index, manager);
    for (const toolbar of findManagerToolbars(state.popup)) indexManagerToolbar(toolbar, state);
    for (const rows of state.rows.values()) decorateManager(rows, []);
}

function processManagerMutations(records) {
    const state = managerUiState;
    if (!state || !managerTask || managerTask.closed) return;
    const added = new Set(), changedRows = new Set(), controls = new Set(), changedToolbars = new Set();
    const eachIndex = (callback) => { callback(state.rows); for (const index of batchRowIndexes) callback(index); };
    // Remove first, then inspect the final mounted DOM. Moved/replaced nodes
    // are indexed once, and removed subtrees cannot retain detached rows.
    for (const record of records) {
        if (record.type === 'attributes') eachIndex((index) => removeIndexedBlock(index, record.target, record.oldValue));
        for (const node of record.removedNodes ?? []) {
            if (node.nodeType !== 1) continue;
            if (node.matches('.extension_block')) eachIndex((index) => removeIndexedBlock(index, node));
            node.querySelectorAll('.extension_block').forEach((block) => eachIndex((index) => removeIndexedBlock(index, block)));
        }
        const target = record.target?.nodeType === 1 ? record.target : record.target?.parentElement;
        for (const toolbar of state.toolbars) if (target && toolbar.contains(target)) changedToolbars.add(toolbar);
        const row = target?.closest('.extension_block');
        if (row) changedRows.add(row);
        const control = target?.closest('button, .menu_button, [role="button"]');
        if (control) controls.add(control);
        for (const node of record.addedNodes ?? []) if (node.nodeType === 1 && node.isConnected && state.popup.contains(node)) added.add(node);
    }
    // Collapse overlapping mutation subtrees before querying their descendants.
    for (const node of added) {
        let parent = node.parentElement;
        while (parent && !added.has(parent)) parent = parent.parentElement;
        if (parent) continue;
        if (node.matches('.extension_block')) changedRows.add(node);
        node.querySelectorAll('.extension_block').forEach((row) => changedRows.add(row));
        if (node.matches('.extensions_toolbar')) indexManagerToolbar(node, state);
        node.querySelectorAll('.extensions_toolbar').forEach((toolbar) => indexManagerToolbar(toolbar, state));
        if (node.matches('button, .menu_button, [role="button"]')) controls.add(node);
        node.querySelectorAll('button, .menu_button, [role="button"]').forEach((control) => controls.add(control));
    }
    for (const row of changedRows) {
        if (!row.isConnected || !state.popup.contains(row) || !row.closest('.extensions_info')) continue;
        eachIndex((index) => addIndexedBlock(index, row));
        decorateManager([row], []);
    }
    for (const control of controls) {
        if (!control.isConnected || !state.popup.contains(control) || control.closest(`.${BULK_BUTTON_CLASS}`) || bulkUpdateScope(control) !== 'all') continue;
        indexManagerToolbar(control.closest('.extensions_toolbar, .popup-controls, #dialogue_popup_controls, .dialogue_popup_controls') ?? control.parentElement, state);
    }
    for (const toolbar of state.toolbars) {
        if (!toolbar.isConnected || !state.popup.contains(toolbar)) state.toolbars.delete(toolbar);
    }
    for (const toolbar of changedToolbars) indexManagerToolbar(toolbar, state);
}

function findActionButton(event, selector) {
    if (!(event.target instanceof Element)) {
        return null;
    }
    const button = event.target.closest(selector);
    return button instanceof HTMLElement ? button : null;
}

function findNativeUpdateAllControl(event) {
    if (!(event.target instanceof Element)) return null;
    const control = event.target.closest('button, .menu_button, [role="button"]');
    if (!(control instanceof HTMLElement)
        || control.classList.contains(BULK_BUTTON_CLASS)
        || !bulkUpdateScope(control)) {
        return null;
    }
    return findManagerToolbars().some((toolbar) => toolbar.contains(control)) ? control : null;
}

function captureUpdateClick(event) {
    if (event.target instanceof Element) {
        if (event.target.closest('#extensions_details')) startObserver();
        if (event.target.closest(`#${ROOT_ID} > .inline-drawer-header`)) {
            if (event.target.closest('.inline-drawer-header').querySelector('.up')) {
                runtimeSupervisor.cancelAll('功能界面已关闭');
            } else refreshSingleUpdateTargets();
        }
        if (event.target.closest('#extensions_settings, #extensions_settings2, #extensions_settings_block')) {
            if (!document.getElementById(ROOT_ID)) renderSettings();
        }
    }
    const updateButton = settings?.interceptUpdateButtons
        ? findActionButton(event, '.extensions_info .extension_block .btn_update')
        : null;
    const updateAllButton = settings?.interceptUpdateButtons
        ? findNativeUpdateAllControl(event)
        : null;
    const deleteButton = settings?.interceptDeleteButtons
        ? findActionButton(event, '.extensions_info .extension_block .btn_delete')
        : null;
    const button = updateButton ?? updateAllButton ?? deleteButton;
    if (!button || button.classList.contains('displayNone')) return;
    // Let the host delete this updater. Calling our own cleanup inside the
    // deletion task would cancel the task that is about to delete the files.
    if (deleteButton) {
        const id = button.dataset.name ?? button.closest('.extension_block')?.dataset.name;
        if (id && toInternalId(id) === SELF_ID) return;
    }

    event.preventDefault();
    event.stopPropagation();
    event.stopImmediatePropagation();
    // A tap on the icon inside a disabled button can still reach delegated handlers.
    if (button.disabled) return;
    if (updateAllButton) {
        void updateAllInstalled(button, { enabledOnly: bulkUpdateScope(button) === 'enabled' });
        return;
    }
    if (updateButton) {
        void updateOne(button.dataset.name ?? button.closest('.extension_block')?.dataset.name, button).then((result) => {
            if (shouldAutoRestartUpdate(result) && settings.seamlessFallback) {
                return requestSeamlessRestart([result.displayName ?? button.dataset.name]);
            }
        });
        return;
    }
    void confirmAndDelete(button.dataset.name ?? button.closest('.extension_block')?.dataset.name, button);
}

function findVisibleChatAnchor(chat) {
    const chatRect = chat.getBoundingClientRect();
    const messages = [...chat.querySelectorAll('.mes[mesid]')];
    const anchor = messages.find((message) => {
        const rect = message.getBoundingClientRect();
        return rect.bottom > chatRect.top && rect.top < chatRect.bottom;
    });
    if (!anchor) return null;
    const rect = anchor.getBoundingClientRect();
    return {
        messageId: anchor.getAttribute('mesid'),
        offset: rect.top - chatRect.top,
    };
}

function getDrawerTitle(drawer) {
    const header = drawer.querySelector(':scope > .inline-drawer-header');
    const title = header?.querySelector('b')?.textContent ?? header?.textContent ?? '';
    return normalizeDrawerTitle(title);
}

function captureOpenDrawerReferences(excludedTitles = new Set()) {
    const occurrences = new Map();
    const references = [];
    for (const drawer of document.querySelectorAll('.inline-drawer')) {
        const title = getDrawerTitle(drawer);
        const occurrence = occurrences.get(title) ?? 0;
        occurrences.set(title, occurrence + 1);
        const content = drawer.querySelector(':scope > .inline-drawer-content');
        if (!(content instanceof HTMLElement) || getComputedStyle(content).display === 'none') continue;
        if (!drawer.id && !title) continue;
        if (excludedTitles.has(title)) continue;
        references.push({ id: drawer.id || '', title, occurrence });
    }
    return references;
}

function captureScrollPositions(excludedTitles = new Set()) {
    return [...document.querySelectorAll('[id]')]
        .filter((element) => element instanceof HTMLElement
            && element.id !== 'chat'
            && !excludedTitles.has(getDrawerTitle(element.closest('.inline-drawer') ?? element))
            && (element.scrollTop !== 0 || element.scrollLeft !== 0)
            && (element.scrollHeight > element.clientHeight || element.scrollWidth > element.clientWidth))
        .slice(0, 50)
        .map((element) => ({ id: element.id, top: element.scrollTop, left: element.scrollLeft }));
}

function captureRestartState(updatedExtensions, action = 'update') {
    const textarea = document.querySelector('#send_textarea');
    const chat = document.querySelector('#chat');
    const distanceFromBottom = chat ? chat.scrollHeight - chat.clientHeight - chat.scrollTop : 0;
    const activeElement = document.activeElement;
    const excludedTitles = action === 'delete'
        ? new Set(updatedExtensions.map(normalizeDrawerTitle))
        : new Set();
    return {
        version: RESTART_STATE_VERSION,
        createdAt: Date.now(),
        path: normalizeRestartPath(location.href),
        updatedExtensions: updatedExtensions.filter(Boolean).map(String),
        action,
        draft: textarea instanceof HTMLTextAreaElement ? textarea.value : '',
        selectionStart: textarea instanceof HTMLTextAreaElement ? textarea.selectionStart : null,
        selectionEnd: textarea instanceof HTMLTextAreaElement ? textarea.selectionEnd : null,
        chatScrollTop: chat instanceof HTMLElement ? chat.scrollTop : null,
        chatAtBottom: Math.abs(distanceFromBottom) < 8,
        chatAnchor: chat instanceof HTMLElement ? findVisibleChatAnchor(chat) : null,
        documentScrollX: window.scrollX,
        documentScrollY: window.scrollY,
        openDetails: [...document.querySelectorAll('details[open][id]')].map((item) => item.id),
        openInlineDrawers: captureOpenDrawerReferences(excludedTitles),
        scrollPositions: captureScrollPositions(excludedTitles),
        focusedElementId: activeElement instanceof HTMLElement ? activeElement.id : '',
    };
}

function readRestartState() {
    try {
        const raw = sessionStorage.getItem(RESTART_STATE_KEY);
        if (!raw) return null;
        const state = JSON.parse(raw);
        const currentPath = normalizeRestartPath(location.href);
        if (!state || state.version !== RESTART_STATE_VERSION || state.path !== currentPath || Date.now() - state.createdAt > RESTART_STATE_MAX_AGE) {
            sessionStorage.removeItem(RESTART_STATE_KEY);
            return null;
        }
        return state;
    } catch (error) {
        console.warn(LOG_PREFIX, 'Could not read seamless restart state:', error);
        return null;
    }
}

function resolveDrawer(reference) {
    if (reference.id) {
        const byId = document.getElementById(reference.id);
        if (byId?.classList.contains('inline-drawer')) return byId;
    }
    if (!reference.title) return null;
    const matches = [...document.querySelectorAll('.inline-drawer')]
        .filter((drawer) => getDrawerTitle(drawer) === reference.title);
    return matches[reference.occurrence ?? 0] ?? null;
}

function openInlineDrawer(drawer) {
    const content = drawer.querySelector(':scope > .inline-drawer-content');
    const icon = drawer.querySelector(':scope > .inline-drawer-header .inline-drawer-icon');
    if (!(content instanceof HTMLElement)) return false;
    content.style.display = 'block';
    if (icon instanceof HTMLElement) {
        icon.classList.remove('down', 'fa-circle-chevron-down');
        icon.classList.add('up', 'fa-circle-chevron-up');
    }
    return true;
}

function restorePrimaryState(state) {
    const textarea = document.querySelector('#send_textarea');
    if (textarea instanceof HTMLTextAreaElement) {
        textarea.value = typeof state.draft === 'string' ? state.draft : '';
        textarea.dispatchEvent(new Event('input', { bubbles: true }));
        if (Number.isInteger(state.selectionStart) && Number.isInteger(state.selectionEnd)) {
            textarea.setSelectionRange(state.selectionStart, state.selectionEnd);
        }
    }

    const chat = document.querySelector('#chat');
    if (chat instanceof HTMLElement) {
        if (state.chatAtBottom) {
            chat.scrollTop = chat.scrollHeight;
        } else if (state.chatAnchor?.messageId != null) {
            const selector = `.mes[mesid="${CSS.escape(String(state.chatAnchor.messageId))}"]`;
            const anchor = chat.querySelector(selector);
            if (anchor instanceof HTMLElement) {
                const currentOffset = anchor.getBoundingClientRect().top - chat.getBoundingClientRect().top;
                chat.scrollTop += currentOffset - Number(state.chatAnchor.offset ?? 0);
            } else if (Number.isFinite(state.chatScrollTop)) {
                chat.scrollTop = state.chatScrollTop;
            }
        } else if (Number.isFinite(state.chatScrollTop)) {
            chat.scrollTop = state.chatScrollTop;
        }
    }

    window.scrollTo(Number(state.documentScrollX ?? 0), Number(state.documentScrollY ?? 0));
    if (state.focusedElementId === 'send_textarea' && textarea instanceof HTMLTextAreaElement && !matchMedia('(pointer: coarse)').matches) {
        textarea.focus({ preventScroll: true });
    }
}

function clearLateRestoreWatchers() {
    lateRestoreObserver?.disconnect();
    lateRestoreObserver = null;
    if (lateRestoreFrame !== null) {
        cancelAnimationFrame(lateRestoreFrame);
        lateRestoreFrame = null;
    }
    if (lateRestoreTimer) {
        clearTimeout(lateRestoreTimer);
        lateRestoreTimer = null;
    }
    if (restoreInteractionHandler) {
        for (const eventName of ['pointerdown', 'wheel', 'touchstart', 'keydown']) {
            document.removeEventListener(eventName, restoreInteractionHandler, true);
        }
        restoreInteractionHandler = null;
    }
}

function restoreLateMountedUi(state) {
    const pendingDetails = new Set(state.openDetails ?? []);
    const pendingDrawers = [...(state.openInlineDrawers ?? [])];
    const pendingScrolls = [...(state.scrollPositions ?? [])];
    let completed = false;

    const finish = () => {
        if (completed) return;
        completed = true;
        const fullyRestored = pendingDetails.size === 0 && pendingDrawers.length === 0 && pendingScrolls.length === 0;
        clearLateRestoreWatchers();
        restoreTask?.close();
        restoreTask = null;
        sessionStorage.removeItem(RESTART_STATE_KEY);
        const names = Array.isArray(state.updatedExtensions) ? state.updatedExtensions.join('、') : '';
        const actionText = state.action === 'refresh' ? '已重新载入' : state.action === 'delete' ? '已删除' : '已更新';
        const message = fullyRestored
            ? `${names || '扩展'} ${actionText}，输入内容和界面位置已恢复。`
            : `${names || '扩展'} ${actionText}，输入内容已恢复；为避免打断操作，已停止继续调整迟到的界面位置。`;
        notify('success', message, '无感重启完成');
    };

    const tryRestore = () => {
        for (const id of [...pendingDetails]) {
            const details = document.getElementById(id);
            if (details instanceof HTMLDetailsElement) {
                details.open = true;
                pendingDetails.delete(id);
            }
        }
        for (let index = pendingDrawers.length - 1; index >= 0; index--) {
            const drawer = resolveDrawer(pendingDrawers[index]);
            if (drawer && openInlineDrawer(drawer)) pendingDrawers.splice(index, 1);
        }
        for (let index = pendingScrolls.length - 1; index >= 0; index--) {
            const position = pendingScrolls[index];
            const element = document.getElementById(position.id);
            if (!(element instanceof HTMLElement)) continue;
            const canRestoreTop = element.scrollHeight - element.clientHeight + 2 >= position.top;
            const canRestoreLeft = element.scrollWidth - element.clientWidth + 2 >= position.left;
            if (!canRestoreTop || !canRestoreLeft) continue;
            element.scrollTop = position.top;
            element.scrollLeft = position.left;
            pendingScrolls.splice(index, 1);
        }
        if (pendingDetails.size === 0 && pendingDrawers.length === 0 && pendingScrolls.length === 0) finish();
    };

    const mutationMayHelp = (mutation) => {
        if (mutation.type !== 'childList' || mutation.addedNodes.length === 0) return false;
        const target = mutation.target instanceof Element ? mutation.target : null;
        if (target && pendingScrolls.some(({ id }) => target.id === id || target.closest(`#${CSS.escape(id)}`))) {
            return true;
        }
        if (target?.closest('.inline-drawer') && pendingDrawers.length > 0) return true;
        return [...mutation.addedNodes].some((node) => {
            if (!(node instanceof Element)) return false;
            if (pendingDetails.has(node.id) || pendingScrolls.some(({ id }) => node.id === id)) return true;
            if (pendingDrawers.length > 0 && (node.matches('.inline-drawer') || node.querySelector('.inline-drawer'))) return true;
            return [...pendingDetails].some((id) => node.querySelector(`#${CSS.escape(id)}`))
                || pendingScrolls.some(({ id }) => node.querySelector(`#${CSS.escape(id)}`));
        });
    };

    const scheduleRestore = (mutations) => {
        if (lateRestoreFrame !== null || !mutations.some(mutationMayHelp)) return;
        lateRestoreFrame = requestAnimationFrame(() => {
            lateRestoreFrame = null;
            tryRestore();
        });
    };

    tryRestore();
    if (completed) return;
    lateRestoreObserver = new MutationObserver(scheduleRestore);
    lateRestoreObserver.observe(document.body, { childList: true, subtree: true });
    restoreInteractionHandler = finish;
    for (const eventName of ['pointerdown', 'wheel', 'touchstart', 'keydown']) {
        document.addEventListener(eventName, restoreInteractionHandler, true);
    }
    lateRestoreTimer = setTimeout(() => {
        tryRestore();
        finish();
    }, LATE_RESTORE_TIMEOUT);
}

function beginRestartStateRestore(state) {
    restorePrimaryState(state);
    restoreLateMountedUi(state);
}

function clearRestartNavigationToken() {
    const cleanUrl = stripRestartNavigationToken(location.href);
    if (cleanUrl !== location.href) {
        history.replaceState(history.state, '', cleanUrl);
    }
}

function scheduleRestartStateRestore() {
    const state = readRestartState();
    clearRestartNavigationToken();
    if (!state) return;

    restoreTask = runtimeSupervisor.start('restart-restore');
    restoreTask.track('restore-resources', () => {
        clearLateRestoreWatchers();
        if (restoreReadyHandler) eventSource.removeListener(event_types.APP_READY, restoreReadyHandler);
        restoreReadyHandler = null;
        if (restoreFallbackTimer !== null) clearTimeout(restoreFallbackTimer);
        restoreFallbackTimer = null;
        if (restoreStartupFrame !== null) cancelAnimationFrame(restoreStartupFrame);
        restoreStartupFrame = null;
    });
    let started = false;
    const start = () => {
        if (started) return;
        started = true;
        if (restoreReadyHandler) {
            eventSource.removeListener(event_types.APP_READY, restoreReadyHandler);
            restoreReadyHandler = null;
        }
        if (restoreFallbackTimer) {
            clearTimeout(restoreFallbackTimer);
            restoreFallbackTimer = null;
        }
        restoreStartupFrame = requestAnimationFrame(() => { restoreStartupFrame = null; beginRestartStateRestore(state); });
    };

    // TauriTavern deliberately activates third-party extensions after
    // APP_READY. Waiting for the event again would always hit the fallback.
    if (globalThis.__TAURITAVERN__) {
        restoreStartupFrame = requestAnimationFrame(start);
        return;
    }

    restoreReadyHandler = start;
    eventSource.once(event_types.APP_READY, restoreReadyHandler);
    restoreFallbackTimer = setTimeout(start, RESTART_READY_FALLBACK_TIMEOUT);
}

function showRestartOverlay(updatedExtensions, action = 'update') {
    document.getElementById(RESTART_OVERLAY_ID)?.remove();
    const overlay = document.createElement('div');
    overlay.id = RESTART_OVERLAY_ID;
    const card = document.createElement('div');
    card.className = 'ehr-restart-card';
    const spinner = document.createElement('i');
    spinner.className = 'fa-solid fa-arrows-rotate fa-spin';
    const title = document.createElement('strong');
    const actionText = action === 'delete' ? '删除' : '更新';
    title.textContent = `扩展已${actionText}，正在无感重启…`;
    const detail = document.createElement('span');
    detail.textContent = `${updatedExtensions.filter(Boolean).join('、') || '目标扩展'} 的运行环境即将重新载入，输入内容和聊天位置会自动恢复。`;
    if (action === 'refresh') {
        title.textContent = '正在刷新页面并释放模块缓存…';
        detail.textContent = '刷新后将恢复输入内容和聊天位置。';
    }
    card.append(spinner, title, detail);
    overlay.append(card);
    document.body.append(overlay);
}

async function requestSeamlessRestart(updatedExtensions, action = 'update') {
    if (action === 'update' && settings.mode === HOT_RELOAD_MODE.FORCE) return;
    if ((action !== 'refresh' && !settings.seamlessFallback) || restartPending) return;
    restartPending = true;
    const task = runtimeSupervisor.start('restart');
    let resume;
    task.track('restart-resources', () => {
        if (resume) {
            eventSource.removeListener(event_types.GENERATION_ENDED, resume);
            eventSource.removeListener(event_types.GENERATION_STOPPED, resume);
        }
        generationResumeHandler = null;
        restartPending = false;
        document.getElementById(RESTART_OVERLAY_ID)?.remove();
    });
    const perform = async () => {
        try {
            task.check();
            const state = captureRestartState(updatedExtensions, action);
            sessionStorage.setItem(RESTART_STATE_KEY, JSON.stringify(state));
            showRestartOverlay(updatedExtensions, action);
            await task.race(new Promise(resolve => task.timeout(resolve, 40)), 5000, 'Restart timed out.');
            task.check();
            location.replace(buildRestartNavigationUrl(location.href, `${Date.now()}-${Math.random().toString(36).slice(2)}`));
        } catch (error) {
            if (error?.name !== 'AbortError') notify('error', `无法安全重启，请手动刷新：${error.message}`);
        } finally { task.close(); }
    };
    if (!isGenerating()) { await perform(); return; }
    notify('info', '文件操作已完成；生成结束后将恢复现场并重启。可在扩展热更新中取消。');
    resume = () => {
        eventSource.removeListener(event_types.GENERATION_ENDED, resume);
        eventSource.removeListener(event_types.GENERATION_STOPPED, resume);
        generationResumeHandler = null;
        void perform();
    };
    generationResumeHandler = resume;
    eventSource.once(event_types.GENERATION_ENDED, resume);
    eventSource.once(event_types.GENERATION_STOPPED, resume);
}

async function importExtensionModule(internalId, manifest, token = '', task) {
    task.check();
    if (!token && runtimeModules.has(internalId)) return runtimeModules.get(internalId);
    if (!manifest?.js) {
        return null;
    }
    const baseUrl = buildAssetUrl(internalId, manifest.js);
    // The host can skip enabled extensions when dependencies are missing.
    // Reuse the exact module URL, including any host query, or skip the probe.
    let url = token ? withCacheBuster(baseUrl, token) : baseUrl;
    if (!token) {
        const matches = [...document.scripts].filter(script => script.type === 'module' && script.src
            && new URL(script.src).origin === location.origin && isSameAsset(script.src, baseUrl));
        if (matches.length !== 1) return null;
        url = matches[0].src;
    }
    return task.race(import(url), ASSET_REQUEST_TIMEOUT, 'Extension module import timed out.');
}

function validateEntryHooks(manifest, exports) {
    const names = new Set(exports.map(item => item.n));
    const hooks = manifest.hooks;
    const cleanup = ['hot_reload', 'unload', 'disable'].some(key =>
        names.has(hooks[key]) && ![hooks.clean, hooks.delete].includes(hooks[key]));
    if (!cleanup || ['activate', 'update'].some(key => hooks[key] && !names.has(hooks[key]))) {
        throw new Error('无法确认新版入口导出了所需的生命周期钩子，请刷新。');
    }
}

let blobSupported = false;
async function prepareFreshGraph(internalId, manifest, token, task) {
    if (!blobSupported) {
        const probeUrl = URL.createObjectURL(new Blob(['export {};'], { type: 'text/javascript' }));
        try {
            await task.race(import(probeUrl), ASSET_REQUEST_TIMEOUT, 'Blob 模块能力检测超时。');
            blobSupported = true;
        } finally {
            URL.revokeObjectURL(probeUrl);
        }
    }
    const rootUrl = new URL('./', new URL(buildAssetUrl(internalId, 'manifest.json'), location.origin));
    return prepareModuleGraph({
        validateEntry: exports => validateEntryHooks(manifest, exports),
        entryUrl: new URL(buildAssetUrl(internalId, manifest.js), location.origin),
        rootUrl,
        token,
        fetchSource: async (url) => task.fetch(url, { cache: 'no-store', credentials: 'same-origin' }, async response => {
            if (!response.ok) throw new Error(`无法加载新版模块 (${response.status})：${url}`);
            return response.text();
        }),
    });
}

function promiseWithTimeout(promise, milliseconds, message, task) {
    return task.race(promise, milliseconds, message);
}

async function invokeManifestHook(moduleNamespace, manifest, hookName, context, task) {
    task.check();
    const exportName = manifest?.hooks?.[hookName];
    const fn = typeof exportName === 'string' && Object.hasOwn(moduleNamespace ?? {}, exportName) ? moduleNamespace[exportName] : undefined;
    if (typeof fn !== 'function') {
        return false;
    }
    const result = await promiseWithTimeout(Promise.resolve(fn(context)), 5000, `${hookName} hook timed out.`, task);
    return result !== false;
}

async function fetchFreshManifest(internalId, token, task) {
    return task.fetch(withCacheBuster(buildAssetUrl(internalId, 'manifest.json'), token), { cache: 'no-store' }, async response => {
        if (!response.ok) throw new Error(`Could not load the updated manifest (${response.status}).`);
        const manifest = await response.json();
        if (!manifest || typeof manifest !== 'object' || Array.isArray(manifest)) throw new Error('The updated manifest is invalid.');
        return manifest;
    });
}

async function evictExtensionAssetCaches(internalId, task) {
    const started = performance.now();
    if (!('caches' in globalThis)) {
        lastCacheClear = { durationMs: Math.round(performance.now() - started), cacheCount: 0, scannedEntries: 0, deleted: 0, status: 'Cache Storage 不可用' };
        return 0;
    }
    const manifestPath = new URL(buildAssetUrl(internalId, 'manifest.json'), location.origin).pathname;
    const extensionPrefix = manifestPath.slice(0, -'manifest.json'.length);
    const urlPrefix = `${location.origin}${extensionPrefix}`;
    let deleted = 0;
    let scannedEntries = 0;
    let cacheCount = 0;
    let status = '完成';

    try {
        const cacheNames = await caches.keys();
        cacheCount = cacheNames.length;
        // Cache Storage has no prefix lookup. Scan one cache at a time and
        // delete serially to bound retained request arrays and promise work.
        for (const cacheName of cacheNames) {
            if (task?.signal.aborted) break;
            try {
                const cache = await caches.open(cacheName);
                const requests = await cache.keys();
                scannedEntries += requests.length;
                for (const request of requests) {
                    if (task?.signal.aborted) break;
                    if (!request.url.startsWith(urlPrefix)) continue;
                    try { if (await cache.delete(request)) deleted++; }
                    catch (error) {
                        status = '部分失败';
                        console.warn(LOG_PREFIX, `Could not delete a cached asset for ${internalId}:`, error);
                    }
                }
            } catch (error) {
                status = '部分失败';
                console.warn(LOG_PREFIX, `Could not scan cache ${cacheName} for ${internalId}:`, error);
            }
        }
    } catch (error) {
        status = '扫描失败';
        console.warn(LOG_PREFIX, `Could not clear cached assets for ${internalId}:`, error);
    } finally {
        lastCacheClear = { durationMs: Math.round(performance.now() - started), cacheCount, scannedEntries, deleted, status };
    }
    log('Evicted cached extension assets', { internalId, ...lastCacheClear });
    return deleted;
}

async function fetchExtensionEntrySource(internalId, manifest, token = '', task) {
    if (!manifest?.js) return { entryUrl: null, source: '' };
    const baseUrl = buildAssetUrl(internalId, manifest.js);
    const entryUrl = new URL(token ? withCacheBuster(baseUrl, token) : baseUrl, location.origin);
    const manifestUrl = new URL(buildAssetUrl(internalId, 'manifest.json'), location.origin);
    return task.fetch(entryUrl, { cache: 'no-store', credentials: 'same-origin' }, async response => {
        if (!response.ok) throw new Error(`Could not inspect extension entry (${response.status}).`);
        return { entryUrl, manifestUrl, source: await response.text() };
    });
}

async function inspectExtensionEntry(internalId, manifest, token = '', task) {
    const inspection = await fetchExtensionEntrySource(internalId, manifest, token, task);
    if (inspection.entryUrl) validateEntryHooks(manifest, parse(inspection.source)[1]);
    if (!inspection.entryUrl) return { source: '', localDependencies: [], risks: [] };
    return {
        source: inspection.source,
        localDependencies: findLocalModuleDependencies(
            inspection.source,
            inspection.entryUrl,
            new URL('./', inspection.manifestUrl),
        ),
        risks: findManagedRuntimeRisks(inspection.source),
    };
}

// TT shares one non-blocking mutation permit across all extension directories.
let tauriWriteTail = Promise.resolve();

function tauriWriteFailure(action, message) {
    if (/Another local mutation is already running/i.test(message)) {
        return { delays: [500, 1000, 2000, 4000], hint: 'TauriTavern 正在写入其他数据，请等更新或同步结束后重试。' };
    }
    if (action !== 'update') return null;
    if (/['"]?shallow['"]? file could not be locked|\bshallow\.lock\b.*(?:exists|locked)/i.test(message)) {
        return { code: 'TT_SHALLOW_LOCK', delays: [1500], hint: 'TT 无法锁定此扩展的 Git shallow 文件。若重启后仍失败，请先备份数据，再检查仓库锁文件和写入权限。' };
    }
    if (/Failed to prepare Git fetch:.*IO error occurred when talking to the server/i.test(message)) {
        return { delays: [1500], hint: 'TT 拉取更新时无法连接 Git 服务器，请检查网络或代理后重试。' };
    }
    return null;
}

function queueRepositoryWrite(send) {
    if (!globalThis.__TAURITAVERN__) return send();
    const result = tauriWriteTail.then(send);
    tauriWriteTail = result.then(() => {}, () => {});
    return result;
}

async function writeRepository(action, body, task) {
    const tauri = Boolean(globalThis.__TAURITAVERN__);
    const deadline = Date.now() + REPOSITORY_REQUEST_TIMEOUT;
    for (let attempt = 0; ; attempt++) {
        task.check();
        const remaining = deadline - Date.now();
        if (remaining <= 0) throw new Error('Request timed out');
        const { value, message } = await task.fetch(`/api/extensions/${action}`, {
            method: 'POST', headers: getRequestHeaders(),
            body: JSON.stringify(body),
        }, async response => {
            if (!response.ok) return { message: await response.text() || `Extension ${action} failed (${response.status}).` };
            if (action === 'delete') return {};
            const data = await response.json();
            return { value: action === 'update' ? normalizeRepositoryUpdateResult(data) : data };
        }, remaining);
        if (!message) return value;

        // Only retry explicit rejections before files were applied. A lost
        // response or a timeout leaves the outcome unknown.
        const failure = tauri && tauriWriteFailure(action, message);
        if (failure) {
            const delay = failure.delays[attempt];
            if (!delay || Date.now() + delay >= deadline) {
                throw Object.assign(new Error(failure.hint, { cause: message }), { code: failure.code });
            }
            await new Promise((resolve, reject) => {
                const wait = task.track('repository-retry', () => reject(task.signal.reason));
                task.timeout(() => { wait.release(); resolve(); }, delay);
            });
            continue;
        }
        if (tauri || action === 'delete') throw new Error(message);
        const hint = toInternalId(body.extensionName) === SELF_ID
            ? '如果终端报告无有效 Git HEAD 或 ZIP 安装，请使用本插件 tools/install.mjs 同目录覆盖安装。'
            : '如果目标扩展无有效 Git HEAD，请使用该扩展自己的安装/恢复方式；本插件覆盖工具仅适用于更新器自身。';
        throw new Error(`${message} ${hint} 网络失败请单独检查连接。`);
    }
}

async function confirmRepositoryAction(popup, task, timeoutMessage) {
    const resource = task.track('confirmation-popup', () => {
        const closing = popup.complete?.(POPUP_RESULT.CANCELLED ?? 0);
        closing?.catch?.(error => console.warn(LOG_PREFIX, 'Could not close confirmation popup:', String(error?.message ?? error)));
    });
    const confirmation = await task.race(popup.show(), 300000, timeoutMessage);
    resource.release();
    task.check();
    return confirmation === POPUP_RESULT.AFFIRMATIVE;
}

// TT checks remote refs without fetching into .git. Unmanaged directories
// also report "up to date" but have no deployed commit or source.
async function readTauriVersion(externalId, isGlobal, task) {
    try {
        const data = await task.fetch('/api/extensions/version', {
            method: 'POST', headers: getRequestHeaders(),
            body: JSON.stringify({ extensionName: externalId, global: isGlobal }),
        }, response => response.ok ? response.json() : null);
        if (typeof data?.isUpToDate === 'boolean' && typeof data.currentCommitHash === 'string' && /^[a-f0-9]{40}$/i.test(data.currentCommitHash)
            && typeof data.remoteUrl === 'string' && data.remoteUrl && typeof data.currentBranchName === 'string'
            && data.currentBranchName.trim()) return data;
    } catch (error) {
        task.check();
        log('TT version check failed', error);
    }
    return null;
}

async function updateRepository(externalId, isGlobal, task, { quiet, displayName } = {}) {
    let version;
    try {
        return await queueRepositoryWrite(async () => {
            task.check();
            if (globalThis.__TAURITAVERN__) {
                version = await readTauriVersion(externalId, isGlobal, task);
                task.check();
                if (version?.isUpToDate) return { isUpToDate: true, shortCommitHash: version.currentCommitHash.slice(0, 7) };
            }
            return writeRepository('update', { extensionName: externalId, global: isGlobal }, task);
        });
    } catch (error) {
        if (error?.code !== 'TT_SHALLOW_LOCK' || !isGlobal || quiet || !version) throw error;
        task.check();
        // Never take the install source from the manifest or a guessed repository.
        const { remoteUrl: url, currentBranchName: branch } = version;
        const repo = /^https:\/\/github\.com\/[\w-]+\/([\w.-]+)\/?$/i.exec(url);
        if (!repo || '/' + repo[1].replace(/\.git$/, '') !== externalId || !/^[\w./-]+$/.test(branch)) throw error;
        const popup = new Popup(
            `<b>${escapeHtml(displayName || externalId)} 的全局仓库被锁定</b>`
            + `<p>是否从原仓库安装当前用户版？刷新后 TT 将优先使用它，后续更新只影响当前用户。全局版保留，扩展目录内的自定义文件不会复制。</p>`
            + `<p>${escapeHtml(url)}<br>分支或标签：${escapeHtml(branch)}</p>请仅安装你信任的代码。`,
            POPUP_TYPE.CONFIRM, '', { okButton: '安装当前用户版', cancelButton: '取消', defaultResult: POPUP_RESULT.NEGATIVE },
        );
        if (!await confirmRepositoryAction(popup, task, '安装确认已超时。')) return { cancelled: true };
        const installed = await queueRepositoryWrite(() => writeRepository('install', { url, branch, global: false }, task));
        if (installed?.folderName !== externalId.slice(1)) throw new Error('TT 未确认安装目录，请刷新后检查扩展，避免重复安装。');
        return { installedForUser: true, version: installed.version };
    }
}

function deleteRepository(externalId, isGlobal, task) {
    return queueRepositoryWrite(() => writeRepository('delete', { extensionName: externalId, global: isGlobal }, task));
}

function removeExtensionStyles(internalId, manifest) {
    if (!manifest?.css) return;
    const assetUrl = buildAssetUrl(internalId, manifest.css);
    document.querySelectorAll('link[rel="stylesheet"][href]').forEach((link) => {
        if (isSameAsset(link.href, assetUrl)) link.remove();
    });
}

function removeManagerRows(externalId) {
    document.querySelectorAll('.extension_block').forEach((block) => {
        if (block.dataset.name === externalId) block.remove();
    });
}

async function confirmAndDelete(rawId, button, task) {
    if (!task) return runAction('delete', async scope => {
        const id = normalizeExternalId(rawId);
        if (deleting.has(id) || updating.has(id)) return { status: 'busy' };
        deleting.add(id);
        button?.setAttribute('disabled', 'disabled');
        try { return await confirmAndDelete(rawId, button, scope); }
        finally { deleting.delete(id); button?.removeAttribute('disabled'); }
    });
    let externalId;
    try {
        externalId = normalizeExternalId(rawId);
    } catch (error) {
        notify('error', error.message);
        return;
    }
    if (updating.has(externalId)) return;

    const internalId = toInternalId(externalId);
    if (pendingApplications.get(internalId)?.installedForUser) {
        notify('warning', '扩展安装位置已变化，请刷新后再删除。');
        return;
    }
    const manifest = await getManifest(internalId, task);
    if (!manifest) {
        notify('error', `找不到 ${externalId} 的 manifest。`);
        return;
    }

    const displayName = manifest.display_name ?? externalId;
    const hasCleanHook = typeof manifest?.hooks?.clean === 'string' && manifest.hooks.clean.length > 0;
    const customInputs = hasCleanHook
        ? [{ id: 'extension_delete_cleanup', label: '同时清理扩展保存的数据', defaultState: false }]
        : null;
    const popup = new Popup(`确定要删除 ${escapeHtml(displayName)} 吗？`, POPUP_TYPE.CONFIRM, '', { customInputs });
    if (!await confirmRepositoryAction(popup, task, '删除确认已超时。')) return;

    const shouldClean = hasCleanHook && Boolean(popup.inputResults?.get('extension_delete_cleanup'));
    const isDisabled = extension_settings.disabledExtensions?.includes(internalId) ?? false;
    const isGlobal = resolveExtensionType(extensionsApi.extensionTypes, externalId) === 'global';
    let oldModule = null;
    const hasDeleteHook = typeof manifest?.hooks?.delete === 'string' && manifest.hooks.delete.length > 0;
    const needsHookModule = !pendingApplications.get(internalId)?.runtimeTouched && !isDisabled && (hasDeleteHook || shouldClean || Boolean(manifest.hooks));
    if (needsHookModule && manifest.js) {
        try {
            oldModule = await importExtensionModule(internalId, manifest, '', task);
        } catch (error) {
            console.warn(LOG_PREFIX, `Could not import ${externalId} before deletion:`, error);
        }
    }
    const deletionHook = oldModule ? findDeletionHook(manifest, oldModule) : null;
    const cleanupHook = oldModule ? findCleanupHook(manifest, oldModule) : null;
    let runtimeDisposed = isDisabled || !manifest.js;
    let disposalAttempted = false;
    const hookContext = Object.freeze({
        reason: 'extension-delete',
        extensionName: internalId,
        manifest: structuredClone(manifest),
    });

    let repositoryDeleted = false;
    deleting.add(externalId);
    button?.setAttribute('disabled', 'disabled');
    button?.querySelector('i')?.classList.add('fa-spin');
    try {
        if (shouldClean && oldModule) {
            try {
                await invokeManifestHook(oldModule, manifest, 'clean', hookContext, task);
            } catch (hookError) {
                console.error(LOG_PREFIX, `Clean hook failed for ${externalId}:`, hookError);
            }
        }
        let deletionHookSucceeded = false;
        if (deletionHook) {
            try {
                await promiseWithTimeout(
                    Promise.resolve(deletionHook.fn(hookContext)),
                    5000,
                    `${deletionHook.name} hook timed out.`, task,
                );
                deletionHookSucceeded = true;
            } catch (hookError) {
                console.error(LOG_PREFIX, `Deletion hook failed for ${externalId}:`, hookError);
            }
        }
        if (!runtimeDisposed && cleanupHook) {
            disposalAttempted = true;
            if (cleanupHook.fn === deletionHook?.fn && deletionHookSucceeded) {
                runtimeDisposed = true;
            } else {
                try {
                    const stopped = await promiseWithTimeout(
                        Promise.resolve(cleanupHook.fn(hookContext)),
                        5000,
                        `${cleanupHook.name} hook timed out.`, task,
                    );
                    runtimeDisposed = stopped !== false;
                } catch (hookError) {
                    console.error(LOG_PREFIX, `Runtime cleanup hook failed for ${externalId}:`, hookError);
                }
            }
        }

        task.check();
        await deleteRepository(externalId, isGlobal, task);
        repositoryDeleted = true;
        removeExtensionStyles(internalId, manifest);
        removeManagerRows(externalId);
        runtimeManifests.delete(internalId);
        runtimeModules.delete(internalId);
        runtimeGraphs.get(internalId)?.dispose();
        runtimeGraphs.delete(internalId);
        pendingApplications.delete(internalId);
        reloadCounts.delete(internalId);
        extension_settings.disabledExtensions = (extension_settings.disabledExtensions ?? []).filter((name) => name !== internalId);
        await saveSettings();
        await loadExtensionSettings({}, false, false);

        if (runtimeDisposed) {
            notify('success', `${displayName} 已删除，并已从当前页面卸载。`, '扩展删除完成');
        } else if (settings.seamlessFallback) {
            notify('warning', `${displayName} 已删除；旧脚本无法安全卸载，将自动无感重启。`, '扩展删除完成');
            await requestSeamlessRestart([displayName], 'delete');
        } else {
            notify('warning', `${displayName} 已删除，但旧脚本会保留到下次刷新页面。`, '扩展删除完成');
        }
    } catch (error) {
        console.error(LOG_PREFIX, `Failed to delete ${externalId}:`, error);
        if (!repositoryDeleted && disposalAttempted && runtimeDisposed && !isDisabled && oldModule && !task.signal.aborted) {
            try {
                await invokeManifestHook(oldModule, manifest, 'activate', { ...hookContext, reason: 'extension-delete-rollback' }, task);
            } catch (rollbackError) {
                console.error(LOG_PREFIX, 'Deletion rollback failed:', rollbackError);
            }
        }
        if (repositoryDeleted) {
            const message = settings.seamlessFallback
                ? `${displayName} 已删除，但页面状态同步失败，将通过无感重启完成清理。`
                : `${displayName} 已删除，但页面状态同步失败；请稍后手动刷新一次。`;
            notify('warning', message, '扩展删除完成');
            if (settings.seamlessFallback) {
                await requestSeamlessRestart([displayName], 'delete');
            }
        } else {
            notify('error', `${displayName} 删除未确认：${error.message}${disposalAttempted ? ' 页面运行时可能已经卸载，请刷新恢复并重新检查文件状态。' : ''}`, '扩展删除失败');
        }
    } finally {
        deleting.delete(externalId);
        button?.removeAttribute('disabled');
        button?.querySelector('i')?.classList.remove('fa-spin');
    }
}

async function replaceStyles(internalId, oldManifest, newManifest, token, task) {
    const oldUrl = oldManifest?.css ? buildAssetUrl(internalId, oldManifest.css) : null;
    const newUrl = newManifest?.css ? buildAssetUrl(internalId, newManifest.css) : null;
    const oldLinks = [...document.querySelectorAll('link[rel="stylesheet"][href]')]
        .filter((link) => oldUrl && isSameAsset(link.href, oldUrl));

    if (!newUrl) {
        oldLinks.forEach((link) => link.remove());
        return false;
    }

    const link = document.createElement('link');
    link.rel = 'stylesheet';
    link.type = 'text/css';
    link.dataset.extensionHotReload = internalId;
    link.href = withCacheBuster(newUrl, token);
    let loadListener, errorListener;
    try {
        await promiseWithTimeout(new Promise((resolve, reject) => {
            loadListener = task.listen(link, 'load', resolve, { once: true });
            errorListener = task.listen(link, 'error', () => reject(new Error('Updated stylesheet failed to load.')), { once: true });
            document.head.append(link);
        }), ASSET_REQUEST_TIMEOUT, 'Updated stylesheet load timed out.', task);
    } catch (error) {
        loadListener?.cancel();
        errorListener?.cancel();
        link.remove();
        throw error;
    }
    loadListener?.cancel();
    errorListener?.cancel();
    oldLinks.forEach((oldLink) => oldLink.remove());
    return true;
}

function updateManagerRow(externalId, newManifest, shortHash, rowIndex = null) {
    const internalId = toInternalId(externalId);
    const pendingState = pendingApplications.get(internalId);
    const pending = Boolean(pendingState);
    if (managerMutations.length) {
        const records = managerMutations;
        managerMutations = [];
        processManagerMutations(records);
    }
    const index = rowIndex ?? managerUiState?.rows;
    let rows = index?.get(externalId);
    if (rows) {
        for (const block of rows) if (!block.isConnected) rows.delete(block);
        if (!rows.size) index.delete(externalId);
    }
    if (!rows?.size) {
        // Only this ID is queried when a host rerender beats observer delivery.
        // CSS.escape also keeps unusual (valid) extension names safe.
        const scope = managerUiState?.popup ?? document;
        rows = scope.querySelectorAll(`.extensions_info .extension_block[data-name="${CSS.escape(externalId)}"]`);
        if (index) for (const block of rows) addIndexedBlock(index, block);
    }
    for (const block of rows) {
        block.querySelector('.extension_name')?.classList.remove('update_available');
        const version = block.querySelector('.extension_version');
        if (version) {
            version.textContent = `${newManifest.version ?? ''}${shortHash ? ` (${shortHash})` : ''}`;
        }
        const updateButton = block.querySelector('.btn_update');
        updateButton?.classList.toggle('displayNone', !pending);
        if (updateButton) updateButton.title = pendingState?.runtimeTouched
            ? '运行时已部分变更，请手动刷新恢复'
            : pending ? '文件已更新，点击重试应用到当前页面' : '扩展已更新';
    }
}

async function updateOne(rawId, button = null, options = {}) {
    if (!options.task) return runAction('update', task => updateOne(rawId, button, { ...options, task }));
    const task = options.task;
    task.check();
    // Freeze this operation's policy, including when settings change mid-request.
    const forceReload = (options.mode ?? settings.mode) === HOT_RELOAD_MODE.FORCE;
    const allowAutoRestart = !forceReload;
    let externalId;
    try {
        externalId = normalizeExternalId(rawId);
    } catch (error) {
        notify('error', error.message);
        return { status: 'failed', error };
    }
    if (updating.has(externalId) || deleting.has(externalId)) {
        return { status: 'busy' };
    }

    const internalId = toInternalId(externalId);
    if (pendingApplications.get(internalId)?.installedForUser) {
        const message = '已安装当前用户版，请刷新后再更新。';
        if (!options.quiet) notify('warning', message);
        return { status: 'needs-page-reload', message, allowAutoRestart: false, displayName: externalId };
    }
    if (pendingApplications.get(internalId)?.runtimeTouched) {
        const message = `${externalId} 上次热载入后运行时已部分变更，请手动刷新恢复后再更新。`;
        if (!options.quiet) notify('warning', message);
        return { status: 'needs-page-reload', message, updateVerified: true, allowAutoRestart, displayName: externalId };
    }
    updating.add(externalId);
    button?.setAttribute('disabled', 'disabled');
    button?.querySelector('i')?.classList.add('fa-spin');

    let repositoryUpdated = false;
    let updateVerified = false;
    let runtimeTouched = false;
    let result = null;
    let oldManifest = null;
    let newManifest = null;
    let freshGraph = null;
    let graphActivated = false;

    try {
        oldManifest = await getManifest(internalId, task);
        if (!oldManifest) throw new Error(`找不到 ${externalId} 的 manifest。`);
        runtimeManifests.set(internalId, oldManifest);
        const isGlobal = resolveExtensionType(extensionsApi.extensionTypes, externalId) === 'global';
        const isDisabled = extension_settings.disabledExtensions?.includes(internalId) || extensionsApi.findExtension?.(internalId)?.enabled === false;
        const isHelper = isTavernHelperManifest(oldManifest);
        // No need to import the old entry when there is no hook to call.
        const hasOldRuntimeHook = ['hot_reload', 'unload', 'disable'].some(key =>
            typeof oldManifest.hooks?.[key] === 'string' && oldManifest.hooks[key].trim());
        let oldModule = null;
        if (internalId !== SELF_ID && !isDisabled && oldManifest.js && hasOldRuntimeHook
            && (reloadCounts.get(internalId) ?? 0) < MAX_HOT_RELOADS) {
            try {
                oldModule = await importExtensionModule(internalId, oldManifest, '', task);
            } catch (error) {
                task.check();
                console.warn(LOG_PREFIX, '无法确认当前实例，保留至刷新', error);
            }
        }
        const cleanupHook = oldModule ? findCleanupHook(oldManifest, oldModule) : null;
        let policy = classifyScriptReload({
            hasScript: Boolean(oldManifest.js),
            isDisabled,
            hasCleanupHook: Boolean(cleanupHook),
            mode: forceReload ? HOT_RELOAD_MODE.FORCE : HOT_RELOAD_MODE.SAFE,
        });

        log('Updating', {
            externalId,
            isGlobal,
            policy,
            cleanupHook: cleanupHook?.name,
        });
        task.check();
        result = await updateRepository(externalId, isGlobal, task, { quiet: options.quiet, displayName: oldManifest.display_name });
        if (result.cancelled) return { status: 'cancelled', updateVerified: false };
        const token = `${result.shortCommitHash ?? 'updated'}-${Date.now()}`;
        if (result.isUpToDate && !pendingApplications.has(internalId)) {
            const runningVersion = forceReload && isHelper && !isDisabled ? readTavernHelperVersion(globalThis) : null;
            if (runningVersion) newManifest = await fetchFreshManifest(internalId, token, task);
            if (!newManifest || !isTavernHelperManifest(newManifest) || runningVersion === newManifest.version) {
                const current = newManifest ?? oldManifest;
                if (!options.quiet) notify('success', `${current.display_name ?? externalId} 已经是最新版本。`);
                updateManagerRow(externalId, current, result.shortCommitHash, options.rowIndex);
                return { status: 'up-to-date', result, displayName: current.display_name ?? externalId };
            }
        }
        repositoryUpdated = true;
        pendingApplications.set(internalId, { runtimeTouched: false, installedForUser: result.installedForUser });

        await evictExtensionAssetCaches(internalId, task);
        newManifest ??= await fetchFreshManifest(internalId, token, task);
        if (result.installedForUser) {
            // The host still points at the global installation until discovery
            // runs again. Never run the new entry against the old instance.
            const inventory = await task.fetch('/api/extensions/discover', { cache: 'no-store' }, response => response.ok ? response.json() : null);
            const active = Array.isArray(inventory) && inventory.find(item => item.name === internalId);
            if (active?.type !== 'local' || !result.version || newManifest.version !== result.version) {
                throw new Error('当前用户版的安装位置或版本未验证。');
            }
            const displayName = newManifest.display_name || externalId;
            const message = `${displayName} 已安装当前用户版 v${result.version}，全局版保留。请完整刷新页面后使用。`;
            notify('warning', message);
            return { status: 'needs-page-reload', result, message, displayName, updateVerified: true, allowAutoRestart: false };
        }
        updateVerified = true;
        const manifestStructureChanges = findManifestStructureChanges(oldManifest, newManifest);
        if (internalId === SELF_ID || (!isDisabled && (reloadCounts.get(internalId) ?? 0) >= MAX_HOT_RELOADS)) {
            policy = { reloadScript: false, needsPageReload: true, reason: internalId === SELF_ID ? 'self-update' : 'module-budget' };
        } else if (!isDisabled && usesStartupOnlyChatSurface(globalThis.__TAURITAVERN__, oldManifest, newManifest)) {
            policy = { reloadScript: false, needsPageReload: true, reason: 'startup-only-chat-surface' };
        } else if (!isDisabled && (manifestStructureChanges.length > 0 || (isHelper && !isTavernHelperManifest(newManifest)))) {
            policy = { reloadScript: false, needsPageReload: true, reason: 'manifest-structure-changed' };
            log('Manifest structure changes require a seamless restart', { externalId, manifestStructureChanges });
        }
        if (policy.reloadScript && (!forceReload || hasSelfManagedModules(newManifest))) {
            try {
                const inspection = await inspectExtensionEntry(internalId, newManifest, token, task);
                const localDependencies = inspection.localDependencies;
                if (localDependencies.length > 0) {
                    if (hasSelfManagedModules(newManifest)) {
                        log('Extension manages its own local modules', { externalId, localDependencies });
                    } else {
                        policy = { reloadScript: false, needsPageReload: true, reason: 'multi-file-module' };
                        log('Local module dependencies require a seamless restart', { externalId, localDependencies });
                    }
                }
            } catch (inspectionError) {
                console.warn(LOG_PREFIX, `Could not inspect module dependencies for ${externalId}:`, inspectionError);
                policy = { reloadScript: false, needsPageReload: true, reason: 'module-inspection-failed' };
            }
        }
        // Fetch and parse the entire supported graph before stopping old code.
        // This also covers single-file entries with computed dynamic imports.
        if (forceReload && policy.reloadScript && !hasSelfManagedModules(newManifest)) {
            freshGraph = await prepareFreshGraph(internalId, newManifest, token, task);
        }
        const hookContext = Object.freeze({
            reason: 'hot-update',
            extensionName: internalId,
            previousManifest: structuredClone(oldManifest),
            manifest: structuredClone(newManifest),
        });

        let scriptReloaded = false;
        let styleReloaded = false;
        if (policy.reloadScript) {
            // The native manager can disable an extension during any awaited hook.
            const checkEnabled = () => {
                task.check();
                if (extension_settings.disabledExtensions?.includes(internalId)
                    || (extensionsApi.findExtension && !extensionsApi.findExtension(internalId)?.enabled)) {
                    throw new Error('扩展启用状态已变化，已停止热激活。');
                }
            };
            checkEnabled();
            if (cleanupHook) {
                runtimeTouched = true;
                const stopped = await promiseWithTimeout(
                    Promise.resolve(cleanupHook.fn(hookContext)),
                    5000,
                    `${cleanupHook.name} hook timed out.`, task,
                );
                if (stopped === false) throw new Error('扩展拒绝卸载。');
            }
            checkEnabled();
            try {
                runtimeTouched = true;
                const newModule = freshGraph
                    ? await promiseWithTimeout(import(freshGraph.entryUrl), ASSET_REQUEST_TIMEOUT, '新版模块加载超时。', task)
                    : await importExtensionModule(internalId, newManifest, token, task);
                if (!findCleanupHook(newManifest, newModule)) throw new Error('新版缺少可用的清理钩子。');
                for (const hook of ['update', 'activate']) {
                    if (!newManifest.hooks?.[hook]) continue;
                    checkEnabled();
                    if (!await invokeManifestHook(newModule, newManifest, hook, hookContext, task)) {
                        throw new Error(`新版 ${hook} 钩子不可用或拒绝执行。`);
                    }
                }
                checkEnabled();
                reloadCounts.set(internalId, (reloadCounts.get(internalId) ?? 0) + 1);
                runtimeModules.set(internalId, newModule);
                runtimeGraphs.get(internalId)?.dispose();
                runtimeGraphs.delete(internalId);
                if (freshGraph) {
                    runtimeGraphs.set(internalId, freshGraph);
                    graphActivated = true;
                }
                scriptReloaded = true;
            } catch (error) {
                // An arbitrary import/hook cannot be forcibly stopped. Keep the
                // partial-runtime marker and require navigation; never reactivate
                // an old runtime while timed-out code may still be executing.
                throw error;
            }
        }

        if (!isDisabled && !policy.needsPageReload && settings.reloadStyles && (oldManifest.css || newManifest.css)) {
            try {
                styleReloaded = await replaceStyles(internalId, oldManifest, newManifest, token, task);
            } catch (styleError) {
                console.error(LOG_PREFIX, 'Stylesheet hot replacement failed:', styleError);
                throw styleError;
            }
        }

        task.check();

        if (!policy.needsPageReload) {
            runtimeManifests.set(internalId, newManifest);
            pendingApplications.delete(internalId);
        }
        updateManagerRow(externalId, newManifest, result.shortCommitHash, options.rowIndex);

        let status = 'files-updated';
        let message;
        if (policy.needsPageReload) {
            status = 'needs-page-reload';
            const reloadReason = {
                'self-update': '更新器自身升级需要刷新以释放旧版运行环境',
                'module-budget': '当前页面已达到模块换新上限，请在扩展热更新设置中点“保存现场并刷新”释放模块缓存',
                'startup-only-chat-surface': 'TauriTavern 托管聊天渲染只允许在页面启动时注册，不能在当前页面替换',
                'multi-file-module': '检测到本地子模块，为避免浏览器复用旧模块缓存',
                'module-inspection-failed': '无法确认本地子模块是否全部换新',
                'manifest-structure-changed': 'manifest 运行结构已变化，需要让 SillyTavern 重建扩展状态',
                'managed-source-risk': '新版脚本包含无法可靠回收的运行时操作',
            }[policy.reason] ?? '无法确认运行中的脚本有可用的清理钩子';
            message = settings.seamlessFallback && allowAutoRestart
                ? `${newManifest.display_name ?? externalId} 的文件${styleReloaded ? '和样式' : ''}已更新；${reloadReason}，将自动无感重启以安全应用。`
                : `${newManifest.display_name ?? externalId} 的文件${styleReloaded ? '和样式' : ''}已更新；${reloadReason}。当前页面保持不变，需手动刷新后完整应用。`;
        } else if (isDisabled) {
            status = 'updated-disabled';
            message = `${newManifest.display_name ?? externalId} 已更新；它当前未启用，不需要重载运行中的脚本。`;
        } else if (scriptReloaded) {
            status = forceReload
                ? 'force-reloaded'
                : policy.reason === 'managed' ? 'managed-reloaded' : 'hot-reloaded';
            const method = forceReload ? `并安全热载入${freshGraph ? `（${freshGraph.moduleCount} 个模块）` : ''}`
                : policy.reason === 'managed' ? '并由 Runtime Supervisor 完成托管换新' : '并热载入';
            message = `${newManifest.display_name ?? externalId} 已更新${method}${styleReloaded ? '（含样式）' : ''}。`;
        } else if (!oldManifest.js) {
            status = 'style-reloaded';
            message = `${newManifest.display_name ?? externalId} 已更新${styleReloaded ? '，样式已立即生效' : ''}。`;
        } else {
            message = `${newManifest.display_name ?? externalId} 的文件已更新。`;
        }
        if (!options.quiet) {
            notify(status === 'needs-page-reload' ? 'warning' : 'success', message);
        }
        return {
            status,
            result,
            message,
            displayName: newManifest.display_name ?? externalId,
            updateVerified,
            allowAutoRestart,
        };
    } catch (error) {
        if (!repositoryUpdated && task.signal.aborted) throw error;
        console.error(LOG_PREFIX, `Failed to update ${externalId}:`, error);
        if (repositoryUpdated && updateVerified) {
            const displayName = newManifest?.display_name ?? oldManifest?.display_name ?? externalId;
            pendingApplications.set(internalId, { runtimeTouched });
            if (newManifest) {
                updateManagerRow(externalId, newManifest, result?.shortCommitHash, options.rowIndex);
            }
            const recovery = settings.seamlessFallback && allowAutoRestart && error?.name !== 'AbortError'
                ? '热载入未能安全完成，已自动切换无感重启恢复干净运行环境。'
                : `热载入未完成，未自动刷新页面。${error.message} ${runtimeTouched ? '运行时可能已部分变更，请手动刷新恢复。' : '旧运行时尚未卸载；可重试热载入或手动刷新。'}`;
            const message = `${displayName} 的文件更新已完成；${recovery}`;
            log('Post-update failure requires a clean runtime', { externalId, runtimeTouched, error });
            if (!options.quiet) notify('warning', message);
            return {
                status: 'needs-page-reload',
                result,
                error,
                message,
                displayName,
                updateVerified,
                allowAutoRestart: allowAutoRestart && error?.name !== 'AbortError',
                recoveryReason: runtimeTouched ? 'runtime-touched' : 'post-update-failure',
            };
        }
        if (repositoryUpdated) {
            const displayName = oldManifest?.display_name ?? externalId;
            const message = result?.installedForUser
                ? `TT 已返回安装成功，但未能核实 ${displayName} 的当前用户版。请刷新并核对安装位置和版本，避免重复安装。`
                : `${displayName} 的更新接口已返回成功，但无法验证新版 manifest；为避免失败后误重启，本次不会自动重启。请重新打开扩展管理器确认版本，必要时手动刷新。`;
            if (!options.quiet) notify('warning', message);
            return {
                status: 'updated-unverified',
                result,
                error,
                message,
                displayName,
                updateVerified: false,
            };
        }
        if (!options.quiet) notify('error', `${oldManifest?.display_name || externalId} 更新失败：${error.message}`);
        return { status: 'failed', error, displayName: oldManifest?.display_name || externalId, updateVerified: false };
    } finally {
        if (freshGraph && !graphActivated) freshGraph.dispose();
        updating.delete(externalId);
        button?.removeAttribute('disabled');
        button?.querySelector('i')?.classList.remove('fa-spin');
    }
}

async function updateAllInstalled(button, options = {}) {
    if (!options.task) return runAction('batch', task => updateAllInstalled(button, { ...options, task }));
    if (button.disabled || bulkUpdating) return;
    const mode = options.mode ?? settings.mode;
    const targets = getInstalledUpdateTargets().filter(({ id }) => !options.enabledOnly || !extension_settings.disabledExtensions?.includes(id));
    if (!targets.length) {
        notify('info', '没有已安装的第三方插件。');
        return;
    }

    // The index belongs to this task and is cleared immediately on cancellation.
    const rowIndex = new Map();
    if (managerUiState?.initialized) {
        if (managerMutations.length) {
            const records = managerMutations;
            managerMutations = [];
            processManagerMutations(records);
        }
        for (const rows of managerUiState.rows.values()) for (const block of rows) addIndexedBlock(rowIndex, block);
    } else indexManagerSubtree(rowIndex, document);
    batchRowIndexes.add(rowIndex);
    const rowResource = options.task.track('batch-row-index', () => {
        batchRowIndexes.delete(rowIndex);
        rowIndex.clear();
    });

    bulkUpdating = true;
    button.disabled = true;
    button.querySelector('i')?.classList.add('fa-spin');
    const label = button.classList.contains(BULK_BUTTON_CLASS) ? button.querySelector('span') : null;
    const originalLabel = label?.textContent;
    const results = [];
    try {
        for (const { id } of targets) {
            options.task.check();
            if (label) label.textContent = `更新中 ${results.length + 1}/${targets.length}`;
            const result = await updateOne(id, null, { mode, quiet: true, task: options.task, rowIndex }).catch((error) => {
                console.error(LOG_PREFIX, `Could not update ${id}:`, error);
                return { status: 'failed' };
            });
            results.push(result);
        }
    } finally {
        rowResource.cancel();
        rowIndex.clear();
        bulkUpdating = false;
        button.disabled = false;
        button.querySelector('i')?.classList.remove('fa-spin');
        if (label) label.textContent = originalLabel;
    }

    options.task.check();
    const count = (...statuses) => results.filter(({ status }) => statuses.includes(status)).length;
    const restart = mode !== HOT_RELOAD_MODE.FORCE && settings.mode !== HOT_RELOAD_MODE.FORCE && settings.seamlessFallback
        ? results.filter(shouldAutoRestartUpdate) : [];
    const pending = count('needs-page-reload');
    const failed = count('failed', 'updated-unverified');
    const summary = [
        [count('hot-reloaded', 'managed-reloaded', 'force-reloaded', 'style-reloaded'), '已生效'],
        [count('files-updated', 'updated-disabled'), '已更新文件'],
        [count('up-to-date'), '已是最新'],
        [pending - restart.length, '待手动刷新'],
        [restart.length, '将在重启后生效'],
        [failed, '失败或未确认'],
        [count('busy'), '正在处理中'],
    ].filter(([total]) => total > 0).map(([total, label]) => `${total} 个${label}`).join('，');
    const locked = results.filter(item => item.error?.code === 'TT_SHALLOW_LOCK');
    const hint = locked.length ? ` ${locked[0].displayName}${locked.length > 1 ? ' 等扩展' : ''} 的 Git 仓库被锁定，请单独更新以检查恢复选项。` : '';
    notify(failed || pending ? 'warning' : 'success', `${summary}。${hint}`, '检查更新完成');
    if (restart.length) {
        await requestSeamlessRestart(restart.map((item) => item.displayName));
    }
}

function scheduleEnsureUi(records = []) {
    if (!managerTask || managerTask.closed) return;
    for (const record of records) {
        const target = record.target?.nodeType === 1 ? record.target : record.target?.parentElement;
        if (target?.closest(`.${BULK_BUTTON_CLASS}`)) continue;
        // Ignore our own insertion; native removals still repair the toolbar.
        if (!record.removedNodes?.length && record.addedNodes?.length
            && [...record.addedNodes].every((node) => node.nodeType === 1 && node.classList.contains(BULK_BUTTON_CLASS))) continue;
        managerMutations.push(record);
    }
    if (records.length && !managerMutations.length) return;
    if (managerUiFrame !== null) return;
    managerUiFrame = requestAnimationFrame(() => {
        managerFrameResource?.release();
        managerFrameResource = null;
        managerUiFrame = null;
        const mutations = managerMutations;
        managerMutations = [];
        if (!initialized || !managerUiState) return;
        if (!managerUiState.initialized) {
            managerUiState.initialized = true;
            ensureUi([], []);
            for (const index of batchRowIndexes) index.clear();
            initializeManagerIndex(managerUiState.popup, managerUiState);
        } else {
            processManagerMutations(mutations);
        }
    });
    managerFrameResource = managerTask.track('animation-frame', () => {
        if (managerUiFrame !== null) cancelAnimationFrame(managerUiFrame);
        managerUiFrame = null;
        managerFrameResource = null;
    });
}

function stopManagerSession() {
    managerTask?.close('扩展管理器已关闭');
    managerTask = null;
    runtimeSupervisor.cancelAll('功能界面已关闭；已发送的服务器更新可能仍会完成');
    if (managerUiFrame !== null) cancelAnimationFrame(managerUiFrame);
    managerUiFrame = null;
    managerFrameResource = null;
    managerMutations = [];
    managerUiState = null;
}

// Discovery runs only after an explicit manager-open click, for at most 4s.
// After mounting, observe only that popup and its immediate parent until close.
function startObserver() {
    if (managerTask && !managerTask.closed) return;
    const task = managerTask = runtimeSupervisor.start('manager-ui');
    let discovery, deadline;
    const mount = () => {
        if (task.closed) return false;
        const manager = document.querySelector('.extensions_info');
        if (!manager) return false;
        discovery?.cancel();
        deadline?.cancel();
        const popup = manager.closest('.popup, dialog, .dialogue_popup, #dialogue_popup') ?? manager;
        const state = managerUiState = { popup, rows: new Map(), toolbars: new Set(), initialized: false };
        task.track('manager-index', () => {
            state.rows.clear();
            state.toolbars.clear();
            state.popup = null;
            if (managerTask === task) managerTask = null;
            for (const index of batchRowIndexes) index.clear();
            managerMutations = [];
            if (managerUiState === state) managerUiState = null;
        });
        task.listen(popup, 'close', stopManagerSession, { once: true });
        task.listen(popup, 'click', event => {
            if (event.target.closest?.('.popup-button-close, .popup-button-ok, #dialogue_popup_ok, #dialogue_popup_cancel')) stopManagerSession();
        });
        task.observe(popup, { childList: true, subtree: true, attributes: true, attributeFilter: ['data-name'], attributeOldValue: true }, (records) => scheduleEnsureUi(records));
        const parent = popup.parentElement;
        if (parent) task.observe(parent, { childList: true }, () => {
            if (popup.isConnected) return;
            if (parent.querySelector('.extensions_info')) {
                // A replacement dialog gets its own bounded observer session.
                task.close();
                startObserver();
            } else stopManagerSession();
        });
        scheduleEnsureUi();
        return true;
    };
    if (mount()) return;
    discovery = task.observe(document.body, { childList: true, subtree: true }, mount);
    deadline = task.timeout(() => { task.close(); if (managerTask === task) managerTask = null; }, 4000);
}

function teardown() {
    document.removeEventListener('click', captureUpdateClick, true);
    if (event_types.EXTENSION_SETTINGS_LOADED) eventSource.removeListener(event_types.EXTENSION_SETTINGS_LOADED, handleSettingsLoaded);
    if (compatibilityReadyListener) {
        document.removeEventListener('DOMContentLoaded', compatibilityReadyListener);
        compatibilityReadyListener = null;
    }
    if (restoreReadyHandler) {
        eventSource.removeListener(event_types.APP_READY, restoreReadyHandler);
        restoreReadyHandler = null;
    }
    if (restoreFallbackTimer) {
        clearTimeout(restoreFallbackTimer);
        restoreFallbackTimer = null;
    }
    clearLateRestoreWatchers();
    if (generationResumeHandler) {
        eventSource.removeListener(event_types.GENERATION_ENDED, generationResumeHandler);
        eventSource.removeListener(event_types.GENERATION_STOPPED, generationResumeHandler);
        generationResumeHandler = null;
    }
    stopManagerSession();
    restoreTask = null;
    // Do not revoke URLs belonging to other extensions that are still running.
    // Their current namespace is necessary for the next explicit cleanup hook.
    if (globalThis[INSTANCE_SYMBOL] === teardown) delete globalThis[INSTANCE_SYMBOL];
    document.getElementById(ROOT_ID)?.remove();
    document.getElementById(RESTART_OVERLAY_ID)?.remove();
    document.querySelectorAll(`.${BULK_BUTTON_CLASS}`).forEach((button) => button.remove());
    initialized = false;
    disposed = true;
}

function initialize() {
    if (initialized || disposed) return;
    globalThis[INSTANCE_SYMBOL]?.();
    globalThis[INSTANCE_SYMBOL] = teardown;
    initialized = true;
    loadSettings();
    log('Runtime Supervisor status', runtimeSupervisor.getStatus());
    scheduleRestartStateRestore();
    renderSettings();
    document.addEventListener('click', captureUpdateClick, true);
    if (event_types.EXTENSION_SETTINGS_LOADED) eventSource.on(event_types.EXTENSION_SETTINGS_LOADED, handleSettingsLoaded);
    console.info(LOG_PREFIX, 'Loaded; idle until requested.');
}

function handleSettingsLoaded() { if (initialized) ensureUi(); }

export function getDiagnostics() {
    const temporary = runtimeSupervisor.getStatus();
    const graphModules = [...runtimeGraphs.values()].reduce((total, graph) => total + (graph?.moduleCount ?? 0), 0);
    return { ...temporary,
        liveModules: runtimeModules.size,
        runningNamespaces: runtimeModules.size,
        liveGraphs: runtimeGraphs.size,
        retainedGraphs: runtimeGraphs.size,
        graphModules,
        temporaryTasks: temporary.tasks,
        temporaryResources: temporary.resources,
        cacheClear: { ...lastCacheClear },
        pending: pendingApplications.size };
}

export function onActivate() {
    disposed = false;
    initialize();
}

export function onInstall() {
    disposed = false;
    initialize();
    ensureUi();
}

export function onUpdate() {
    if (initialized) { loadSettings(); renderSettings(); }
}

export function onDisable() {
    teardown();
}

export function onHotUnload() {
    teardown();
}

// Compatibility with SillyTavern versions that load extension modules but do
// not invoke manifest activation hooks yet. Install/activate and this fallback
// can run in either order because the initializer is idempotent.
if (document.readyState === 'loading') {
    compatibilityReadyListener = initialize;
    document.addEventListener('DOMContentLoaded', compatibilityReadyListener, { once: true });
} else {
    queueMicrotask(initialize);
}
