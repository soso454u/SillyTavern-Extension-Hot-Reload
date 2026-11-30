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
} from './lib/core.js?v=1.8.3';
import { getRuntimeSupervisor } from './lib/runtime-supervisor.js?v=1.8.3';
import { prepareModuleGraph } from './lib/module-graph.js?v=1.8.3';
import { isTavernHelperManifest, prepareTavernHelperHandoff, readTavernHelperVersion, usesStartupOnlyChatSurface } from './lib/tavern-helper.js?v=1.8.3';

const PLUGIN_VERSION = '1.8.3';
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
const ASSET_WARMUP_BUDGET = 1250;
const MANAGER_UI_SELECTOR = '.extensions_info, .extensions_toolbar, #extensions_settings2, #extensions_settings, #extensions_settings_block';

const DEFAULT_SETTINGS = Object.freeze({
    interceptUpdateButtons: true,
    interceptDeleteButtons: true,
    showBulkButton: true,
    reloadStyles: true,
    seamlessFallback: true,
    managedReload: true,
    mode: HOT_RELOAD_MODE.FORCE,
    modePreferenceVersion: 1,
    verboseLogging: false,
});

const { extension_settings, loadExtensionSettings } = extensionsApi;

// Preserve live namespaces and lazy-import URLs when this updater updates itself.
const RUNTIME_STATE_SYMBOL = Symbol.for('sillytavern.extension-hot-reload.live-modules');
const runtimeState = globalThis[RUNTIME_STATE_SYMBOL] ??= {
    manifests: new Map(), modules: new Map(), graphs: new Map(), pending: new Map(),
};
const runtimeManifests = runtimeState.manifests;
const runtimeModules = runtimeState.modules;
const runtimeGraphs = runtimeState.graphs;
const pendingApplications = runtimeState.pending;
/** @type {Set<string>} */
const updating = new Set();
/** @type {Set<string>} */
const deleting = new Set();

let initialized = false;
const runtimeSupervisor = getRuntimeSupervisor({ eventSource, selfUrl: import.meta.url });
let managerObserver = null;
let managerUiFrame = null;
let managerMountObserver = null;
let managerDiscoveryObserver = null;
let managerDiscoveryTimer = null;
let managerSettingsHost = null;
let managerScopes = new Set();
let managerAnchors = new Set();
const managerHostAnchors = new Set();
let managerFullRefresh = false;
const managerDirtyBlocks = new Set();
const managerDirtyScopes = new Set();
let settings = null;
let compatibilityReadyListener = null;
let restoreReadyHandler = null;
let restoreFallbackTimer = null;
let lateRestoreObserver = null;
let lateRestoreFrame = null;
let lateRestoreTimer = null;
let restoreInteractionHandler = null;
let generationResumeHandler = null;
let restartPending = false;
let bulkUpdating = false;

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
    if (saved?.modePreferenceVersion !== DEFAULT_SETTINGS.modePreferenceVersion || !Object.values(HOT_RELOAD_MODE).includes(settings.mode)) {
        settings.mode = DEFAULT_SETTINGS.mode;
    }
    settings.modePreferenceVersion = DEFAULT_SETTINGS.modePreferenceVersion;
    extension_settings[MODULE_ID] = settings;
}

function persistSettings() {
    extension_settings[MODULE_ID] = settings;
    saveSettingsDebounced();
}

async function getManifest(internalId) {
    const cached = runtimeManifests.get(internalId);
    if (cached) return cached;

    if (typeof extensionsApi.getExtensionManifest === 'function') {
        const manifest = extensionsApi.getExtensionManifest(internalId);
        if (manifest) return manifest;
    }

    // `getExtensionManifest` was added after lifecycle hooks. SillyTavern
    // versions without that export must still be able to load this module;
    // fetch the same manifest directly instead of making the whole static
    // import fail before the settings drawer can render.
    try {
        const manifest = await fetchFreshManifest(internalId, `compat-${Date.now()}`);
        runtimeManifests.set(internalId, manifest);
        return manifest;
    } catch (error) {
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
    return listThirdPartyIds(extensionsApi.extensionTypes, extensionsApi.extensionNames).map((id) => {
        const manifest = runtimeManifests.get(id) ?? extensionsApi.getExtensionManifest?.(id);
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
    controls.append(select, button);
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
    intro.textContent = '更新默认不刷新。能直接生效的插件会立即换新，其他插件会提示稍后手动刷新。';

    body.append(
        intro,
        checkboxRow('接管单个扩展的更新按钮', 'interceptUpdateButtons', '点击原下载图标时执行智能热更新。'),
        checkboxRow('接管扩展删除按钮', 'interceptDeleteButtons', '删除后立即卸载；不兼容脚本自动无感重启。'),
        checkboxRow('显示“更新全部（不刷新）”', 'showBulkButton', '在扩展管理器里一次检查所有第三方插件。'),
        checkboxRow('立即替换样式文件', 'reloadStyles', 'CSS 可安全热替换，通常无需刷新页面。'),
        checkboxRow('自动托管式热载入', 'managedReload', '追踪可逆的事件、计时器、Observer 和 DOM；发现不可逆风险时不会强行热载入。'),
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
        if (button) button.title = pending.runtimeTouched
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
    if (event.target instanceof Element && event.target.closest('#extensions_details')) {
        watchForManagerMount(true);
        managerFullRefresh = true;
        scheduleEnsureUi();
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

    event.preventDefault();
    event.stopPropagation();
    event.stopImmediatePropagation();
    if (updateAllButton) {
        void updateAllInstalled(button, { enabledOnly: bulkUpdateScope(button) === 'enabled' });
        return;
    }
    if (updateButton) {
        void updateOne(button.dataset.name, button).then((result) => {
            if (shouldAutoRestartUpdate(result) && settings.seamlessFallback) {
                return requestSeamlessRestart([result.displayName ?? button.dataset.name]);
            }
        });
        return;
    }
    void confirmAndDelete(button.dataset.name, button);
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
        sessionStorage.removeItem(RESTART_STATE_KEY);
        const names = Array.isArray(state.updatedExtensions) ? state.updatedExtensions.join('、') : '';
        const actionText = state.action === 'delete' ? '已删除' : '已更新';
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
        requestAnimationFrame(() => beginRestartStateRestore(state));
    };

    // TauriTavern deliberately activates third-party extensions after
    // APP_READY. Waiting for the event again would always hit the fallback.
    if (globalThis.__TAURITAVERN__) {
        requestAnimationFrame(start);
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
    card.append(spinner, title, detail);
    overlay.append(card);
    document.body.append(overlay);
}

async function performSeamlessRestart(updatedExtensions, action = 'update') {
    if (restartPending) return;
    restartPending = true;
    try {
        const state = captureRestartState(updatedExtensions, action);
        sessionStorage.setItem(RESTART_STATE_KEY, JSON.stringify(state));
    } catch (error) {
        console.warn(LOG_PREFIX, 'Could not save seamless restart state:', error);
        notify('warning', '无法保存完整界面状态，但仍会自动重新载入扩展。');
    }
    showRestartOverlay(updatedExtensions, action);
    await new Promise((resolve) => setTimeout(resolve, 40));
    const token = `${Date.now()}-${Math.random().toString(36).slice(2)}`;
    location.replace(buildRestartNavigationUrl(location.href, token));
}

async function requestSeamlessRestart(updatedExtensions, action = 'update') {
    if (action === 'update' && settings.mode === HOT_RELOAD_MODE.FORCE) return;
    if (!settings.seamlessFallback || restartPending) return;
    if (!isGenerating()) {
        await performSeamlessRestart(updatedExtensions, action);
        return;
    }

    restartPending = true;
    notify('info', `检测到正在生成消息；扩展已${action === 'delete' ? '删除' : '更新'}，将在生成结束后自动无感重启。`);
    const resume = () => {
        eventSource.removeListener(event_types.GENERATION_ENDED, resume);
        eventSource.removeListener(event_types.GENERATION_STOPPED, resume);
        generationResumeHandler = null;
        restartPending = false;
        if (action !== 'update' || settings.mode !== HOT_RELOAD_MODE.FORCE) {
            void performSeamlessRestart(updatedExtensions, action);
        }
    };
    generationResumeHandler = resume;
    eventSource.once(event_types.GENERATION_ENDED, resume);
    eventSource.once(event_types.GENERATION_STOPPED, resume);
}

async function importExtensionModule(internalId, manifest, token = '') {
    if (!token && runtimeModules.has(internalId)) return runtimeModules.get(internalId);
    if (!manifest?.js) {
        return null;
    }
    const baseUrl = buildAssetUrl(internalId, manifest.js);
    const url = token ? withCacheBuster(baseUrl, token) : baseUrl;
    return promiseWithTimeout(import(url), ASSET_REQUEST_TIMEOUT, 'Extension module import timed out.');
}

async function prepareFreshGraph(internalId, manifest, token) {
    // Check blob-module CSP support before touching the running extension.
    const probeUrl = URL.createObjectURL(new Blob(['export {};'], { type: 'text/javascript' }));
    try {
        await promiseWithTimeout(import(probeUrl), ASSET_REQUEST_TIMEOUT, 'Blob 模块能力检测超时。');
    } finally {
        URL.revokeObjectURL(probeUrl);
    }
    const rootUrl = new URL('./', new URL(buildAssetUrl(internalId, 'manifest.json'), location.origin));
    return prepareModuleGraph({
        entryUrl: new URL(buildAssetUrl(internalId, manifest.js), location.origin),
        rootUrl,
        token,
        onModule: (url) => runtimeSupervisor.registerModuleUrl?.(internalId, url),
        revokeUrl: (url) => {
            runtimeSupervisor.unregisterModuleUrl?.(url);
            URL.revokeObjectURL(url);
        },
        fetchSource: async (url) => {
            const response = await fetch(url, {
                cache: 'no-store', credentials: 'same-origin', signal: timeoutSignal(ASSET_REQUEST_TIMEOUT),
            });
            if (!response.ok) throw new Error(`无法加载新版模块 (${response.status})：${url}`);
            return response.text();
        },
    });
}

async function waitForTavernHelper(handoff, expectedVersion) {
    const deadline = Date.now() + 5000;
    do {
        if (handoff.isReady(expectedVersion)) return;
        await new Promise((resolve) => setTimeout(resolve, 50));
    } while (Date.now() < deadline);
    throw new Error('未确认新版酒馆助手面板及 API 已启动。');
}

function promiseWithTimeout(promise, milliseconds, message) {
    let timer;
    const timeout = new Promise((_, reject) => {
        timer = setTimeout(() => reject(new Error(message)), milliseconds);
    });
    return Promise.race([promise, timeout]).finally(() => clearTimeout(timer));
}

async function invokeManifestHook(moduleNamespace, manifest, hookName, context) {
    const exportName = manifest?.hooks?.[hookName];
    const fn = typeof exportName === 'string' ? moduleNamespace?.[exportName] : undefined;
    if (typeof fn !== 'function') {
        return false;
    }
    await promiseWithTimeout(Promise.resolve(fn(context)), 5000, `${hookName} hook timed out.`);
    return true;
}

function timeoutSignal(milliseconds) {
    if (typeof AbortSignal.timeout === 'function') {
        return AbortSignal.timeout(milliseconds);
    }
    const controller = new AbortController();
    setTimeout(() => controller.abort(), milliseconds);
    return controller.signal;
}

async function fetchFreshManifest(internalId, token) {
    const url = withCacheBuster(buildAssetUrl(internalId, 'manifest.json'), token);
    const response = await fetch(url, {
        cache: 'no-store',
        signal: timeoutSignal(ASSET_REQUEST_TIMEOUT),
    });
    if (!response.ok) {
        throw new Error(`Could not load the updated manifest (${response.status}).`);
    }
    const manifest = await response.json();
    if (!manifest || typeof manifest !== 'object' || Array.isArray(manifest)) {
        throw new Error('The updated manifest is invalid.');
    }
    return manifest;
}

async function evictExtensionAssetCaches(internalId) {
    if (!('caches' in globalThis)) return 0;
    const manifestPath = new URL(buildAssetUrl(internalId, 'manifest.json'), location.origin).pathname;
    const extensionPrefix = manifestPath.slice(0, -'manifest.json'.length);
    let deleted = 0;

    try {
        const cacheResults = await Promise.all((await caches.keys()).map(async (cacheName) => {
            const cache = await caches.open(cacheName);
            const matches = (await cache.keys()).filter((request) => {
                const url = new URL(request.url);
                return url.origin === location.origin && url.pathname.startsWith(extensionPrefix);
            });
            const results = await Promise.allSettled(matches.map((request) => cache.delete(request)));
            return results.filter((result) => result.status === 'fulfilled' && result.value).length;
        }));
        deleted = cacheResults.reduce((total, count) => total + count, 0);
    } catch (error) {
        console.warn(LOG_PREFIX, `Could not clear cached assets for ${internalId}:`, error);
    }
    log('Evicted cached extension assets', { internalId, deleted });
    return deleted;
}

async function fetchExtensionEntrySource(internalId, manifest, token = '') {
    if (!manifest?.js) return { entryUrl: null, source: '' };
    const baseUrl = buildAssetUrl(internalId, manifest.js);
    const entryUrl = new URL(token ? withCacheBuster(baseUrl, token) : baseUrl, location.origin);
    const manifestUrl = new URL(buildAssetUrl(internalId, 'manifest.json'), location.origin);
    const response = await fetch(entryUrl, {
        cache: 'no-store',
        credentials: 'same-origin',
        signal: timeoutSignal(ASSET_REQUEST_TIMEOUT),
    });
    if (!response.ok) {
        throw new Error(`Could not inspect extension entry (${response.status}).`);
    }
    return { entryUrl, manifestUrl, source: await response.text() };
}

async function inspectExtensionEntry(internalId, manifest, token = '') {
    const inspection = await fetchExtensionEntrySource(internalId, manifest, token);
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

async function assessManagedRuntime(internalId, manifest, isDisabled, cleanupHook) {
    const snapshot = runtimeSupervisor?.getSnapshot(internalId) ?? null;
    const assessment = {
        eligible: false,
        snapshot,
        risks: [],
        reason: 'not-requested',
    };
    if (!settings.managedReload || isDisabled || !manifest?.js || cleanupHook) return assessment;
    if (!snapshot?.eligible) {
        assessment.reason = !snapshot?.coverageComplete
            ? 'tracker-started-too-late'
            : snapshot?.opaqueReasons?.length ? 'opaque-runtime-effects' : 'runtime-ledger-incomplete';
        return assessment;
    }
    try {
        const inspection = await inspectExtensionEntry(internalId, manifest, `managed-audit-${Date.now()}`);
        assessment.risks = inspection.risks;
        assessment.eligible = inspection.risks.length === 0;
        assessment.reason = assessment.eligible ? 'managed-runtime' : 'source-risk-detected';
    } catch (error) {
        assessment.reason = 'source-audit-failed';
        assessment.error = error;
    }
    return assessment;
}

async function warmExtensionAssets(internalId, manifest) {
    const files = [manifest?.js, manifest?.css].filter((file, index, list) => file && list.indexOf(file) === index);
    if (files.length === 0) return;
    const controller = new AbortController();
    let budgetTimer;
    const warmup = Promise.allSettled(files.map(async (file) => {
        const response = await fetch(buildAssetUrl(internalId, file), {
            cache: 'reload',
            credentials: 'same-origin',
            signal: controller.signal,
        });
        if (!response.ok) throw new Error(`Could not warm ${file} (${response.status}).`);
        await response.arrayBuffer();
    }));
    const budget = new Promise((resolve) => {
        budgetTimer = setTimeout(() => {
            controller.abort();
            resolve('budget-exhausted');
        }, ASSET_WARMUP_BUDGET);
    });
    const outcome = await Promise.race([warmup.then(() => 'complete'), budget]);
    if (outcome === 'complete') clearTimeout(budgetTimer);
    log('Extension asset warmup finished', { internalId, outcome });
}

async function updateRepository(externalId, isGlobal) {
    const response = await fetch('/api/extensions/update', {
        method: 'POST',
        headers: getRequestHeaders(),
        body: JSON.stringify({ extensionName: externalId, global: isGlobal }),
        signal: timeoutSignal(REPOSITORY_REQUEST_TIMEOUT),
    });
    if (!response.ok) {
        const message = await response.text();
        throw new Error(message || `Extension update failed (${response.status}).`);
    }
    return normalizeRepositoryUpdateResult(await response.json());
}

async function deleteRepository(externalId, isGlobal) {
    const response = await fetch('/api/extensions/delete', {
        method: 'POST',
        headers: getRequestHeaders(),
        body: JSON.stringify({ extensionName: externalId, global: isGlobal }),
        signal: timeoutSignal(REPOSITORY_REQUEST_TIMEOUT),
    });
    if (!response.ok) {
        const message = await response.text();
        throw new Error(message || `Extension deletion failed (${response.status}).`);
    }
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

async function confirmAndDelete(rawId, button) {
    let externalId;
    try {
        externalId = normalizeExternalId(rawId);
    } catch (error) {
        notify('error', error.message);
        return;
    }
    if (deleting.has(externalId) || updating.has(externalId)) return;

    const internalId = toInternalId(externalId);
    const manifest = await getManifest(internalId);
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
    const confirmation = await popup.show();
    if (confirmation !== POPUP_RESULT.AFFIRMATIVE) return;

    const shouldClean = hasCleanHook && Boolean(popup.inputResults?.get('extension_delete_cleanup'));
    const isDisabled = extension_settings.disabledExtensions?.includes(internalId) ?? false;
    const isGlobal = resolveExtensionType(extensionsApi.extensionTypes, externalId) === 'global';
    let oldModule = null;
    const hasDeleteHook = typeof manifest?.hooks?.delete === 'string' && manifest.hooks.delete.length > 0;
    const needsHookModule = !isDisabled || hasDeleteHook || (shouldClean && hasCleanHook);
    if (needsHookModule && manifest.js) {
        try {
            oldModule = await importExtensionModule(internalId, manifest);
        } catch (error) {
            console.warn(LOG_PREFIX, `Could not import ${externalId} before deletion:`, error);
        }
    }
    const deletionHook = oldModule ? findDeletionHook(manifest, oldModule) : null;
    const cleanupHook = oldModule ? findCleanupHook(manifest, oldModule) : null;
    const managedAssessment = await assessManagedRuntime(internalId, manifest, isDisabled, null);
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
                await invokeManifestHook(oldModule, manifest, 'clean', hookContext);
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
                    `${deletionHook.name} hook timed out.`,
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
                    await promiseWithTimeout(
                        Promise.resolve(cleanupHook.fn(hookContext)),
                        5000,
                        `${cleanupHook.name} hook timed out.`,
                    );
                    runtimeDisposed = true;
                } catch (hookError) {
                    console.error(LOG_PREFIX, `Runtime cleanup hook failed for ${externalId}:`, hookError);
                }
            }
        }
        if (!runtimeDisposed && managedAssessment.eligible) {
            disposalAttempted = true;
            const disposal = await runtimeSupervisor.dispose(internalId);
            log('Managed runtime disposed for deletion', { externalId, disposal });
            runtimeDisposed = disposal.complete;
            if (!disposal.complete) {
                console.warn(LOG_PREFIX, `Managed deletion cleanup was incomplete for ${externalId}:`, disposal.failures);
            }
        }

        await deleteRepository(externalId, isGlobal);
        repositoryDeleted = true;
        removeExtensionStyles(internalId, manifest);
        removeManagerRows(externalId);
        runtimeManifests.delete(internalId);
        runtimeModules.delete(internalId);
        runtimeGraphs.get(internalId)?.dispose();
        runtimeGraphs.delete(internalId);
        pendingApplications.delete(internalId);
        runtimeSupervisor.discard(internalId);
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
        if (!repositoryDeleted && disposalAttempted && !isDisabled && oldModule) {
            try {
                await invokeManifestHook(oldModule, manifest, 'activate', { ...hookContext, reason: 'extension-delete-rollback' });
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
            notify('error', `${displayName} 删除失败：${error.message}`, '扩展删除失败');
        }
    } finally {
        deleting.delete(externalId);
        button?.removeAttribute('disabled');
        button?.querySelector('i')?.classList.remove('fa-spin');
    }
}

async function replaceStyles(internalId, oldManifest, newManifest, token) {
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
    try {
        await promiseWithTimeout(new Promise((resolve, reject) => {
            link.addEventListener('load', resolve, { once: true });
            link.addEventListener('error', () => reject(new Error('Updated stylesheet failed to load.')), { once: true });
            document.head.append(link);
        }), ASSET_REQUEST_TIMEOUT, 'Updated stylesheet load timed out.');
    } catch (error) {
        link.remove();
        throw error;
    }
    oldLinks.forEach((oldLink) => oldLink.remove());
    return true;
}

function updateManagerRow(externalId, newManifest, shortHash) {
    const pending = pendingApplications.has(toInternalId(externalId));
    for (const block of document.querySelectorAll('.extension_block')) {
        if (block.dataset.name !== externalId) {
            continue;
        }
        block.querySelector('.extension_name')?.classList.remove('update_available');
        const version = block.querySelector('.extension_version');
        if (version) {
            version.textContent = `${newManifest.version ?? ''}${shortHash ? ` (${shortHash})` : ''}`;
        }
        const updateButton = block.querySelector('.btn_update');
        updateButton?.classList.toggle('displayNone', !pending);
        if (updateButton) updateButton.title = pendingApplications.get(toInternalId(externalId))?.runtimeTouched
            ? '运行时已部分变更，请手动刷新恢复'
            : pending ? '文件已更新，点击重试应用到当前页面' : '扩展已更新';
    }
}

async function updateOne(rawId, button = null, options = {}) {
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
    let helperHandoff = null;

    try {
        oldManifest = await getManifest(internalId);
        if (!oldManifest) throw new Error(`找不到 ${externalId} 的 manifest。`);
        runtimeManifests.set(internalId, oldManifest);
        const isGlobal = resolveExtensionType(extensionsApi.extensionTypes, externalId) === 'global';
        const isDisabled = extension_settings.disabledExtensions?.includes(internalId) ?? false;
        const isHelper = isTavernHelperManifest(oldManifest);
        // No need to import the old entry when there is no hook to call.
        const hasOldRuntimeHook = ['hot_reload', 'unload', 'disable', 'update'].some((key) => typeof oldManifest.hooks?.[key] === 'string');
        const oldModule = !isDisabled && oldManifest.js && hasOldRuntimeHook
            ? await importExtensionModule(internalId, oldManifest)
            : null;
        const cleanupHook = oldModule ? findCleanupHook(oldManifest, oldModule) : null;
        const managedAssessment = isHelper || forceReload ? { eligible: false, reason: 'managed-audit-not-needed' }
            : await assessManagedRuntime(internalId, oldManifest, isDisabled, cleanupHook);
        let policy = classifyScriptReload({
            hasScript: Boolean(oldManifest.js),
            isDisabled,
            hasCleanupHook: Boolean(cleanupHook),
            hasManagedRuntime: managedAssessment.eligible,
            mode: forceReload ? HOT_RELOAD_MODE.FORCE : HOT_RELOAD_MODE.SAFE,
        });

        log('Updating', {
            externalId,
            isGlobal,
            policy,
            cleanupHook: cleanupHook?.name,
            managedAssessment,
        });
        result = await updateRepository(externalId, isGlobal);
        const token = `${result.shortCommitHash ?? 'updated'}-${Date.now()}`;
        if (result.isUpToDate && !pendingApplications.has(internalId)) {
            const runningVersion = forceReload && isHelper && !isDisabled ? readTavernHelperVersion(globalThis) : null;
            if (runningVersion) newManifest = await fetchFreshManifest(internalId, token);
            if (!newManifest || !isTavernHelperManifest(newManifest) || runningVersion === newManifest.version) {
                const current = newManifest ?? oldManifest;
                if (!options.quiet) notify('success', `${current.display_name ?? externalId} 已经是最新版本。`);
                updateManagerRow(externalId, current, result.shortCommitHash);
                return { status: 'up-to-date', result, displayName: current.display_name ?? externalId };
            }
        }
        repositoryUpdated = true;
        pendingApplications.set(internalId, { runtimeTouched: false });

        await evictExtensionAssetCaches(internalId);
        newManifest ??= await fetchFreshManifest(internalId, token);
        updateVerified = true;
        const manifestStructureChanges = findManifestStructureChanges(oldManifest, newManifest);
        if (!isDisabled && usesStartupOnlyChatSurface(globalThis.__TAURITAVERN__, oldManifest, newManifest)) {
            policy = { reloadScript: false, needsPageReload: true, reason: 'startup-only-chat-surface' };
        } else if (!isDisabled && (manifestStructureChanges.length > 0 || (isHelper && !isTavernHelperManifest(newManifest)))) {
            policy = { reloadScript: false, needsPageReload: true, reason: 'manifest-structure-changed' };
            log('Manifest structure changes require a seamless restart', { externalId, manifestStructureChanges });
        }
        if (!isDisabled && policy.reloadScript && !forceReload) {
            try {
                const inspection = await inspectExtensionEntry(internalId, newManifest, token);
                const localDependencies = inspection.localDependencies;
                if (policy.reason === 'managed' && inspection.risks.length > 0) {
                    policy = { reloadScript: false, needsPageReload: true, reason: 'managed-source-risk' };
                    log('Updated source is not eligible for managed reload', { externalId, risks: inspection.risks });
                } else if (localDependencies.length > 0) {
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
        if (forceReload && policy.reloadScript && isHelper && !cleanupHook) {
            if (isGenerating()) throw new Error('酒馆助手正在参与当前生成，请等生成结束后再重试。');
            helperHandoff = prepareTavernHelperHandoff({ root: globalThis, supervisor: runtimeSupervisor, owner: internalId });
        }
        // Fetch and parse the entire supported graph before stopping old code.
        // This also covers single-file entries with computed dynamic imports.
        if (forceReload && policy.reloadScript && !hasSelfManagedModules(newManifest)) {
            freshGraph = await prepareFreshGraph(internalId, newManifest, token);
        }
        const hookContext = Object.freeze({
            reason: 'hot-update',
            extensionName: internalId,
            previousManifest: structuredClone(oldManifest),
            manifest: structuredClone(newManifest),
        });
        const assetWarmup = !isDisabled && policy.needsPageReload && allowAutoRestart
            ? warmExtensionAssets(internalId, newManifest)
            : Promise.resolve();

        let scriptReloaded = false;
        let styleReloaded = false;
        if (policy.reloadScript) {
            if (helperHandoff) {
                if (isGenerating()) throw new Error('当前正在生成消息，请等生成结束后重试热更新酒馆助手。');
                runtimeTouched = true;
                helperHandoff.unload();
                const disposal = await runtimeSupervisor.dispose(internalId);
                if (!disposal.complete) throw new Error(`酒馆助手资源清理失败：${disposal.failures.join('; ')}`);
            } else if (policy.reason === 'managed') {
                runtimeTouched = true;
                const disposal = await runtimeSupervisor.dispose(internalId);
                log('Managed runtime disposed', { externalId, disposal });
                if (!disposal.complete) {
                    throw new Error(`Managed runtime cleanup was incomplete: ${disposal.failures.join('; ')}`);
                }
            } else if (cleanupHook) {
                runtimeTouched = true;
                await promiseWithTimeout(
                    Promise.resolve(cleanupHook.fn(hookContext)),
                    5000,
                    `${cleanupHook.name} hook timed out.`,
                );
                runtimeSupervisor?.discard(internalId);
            } else if (forceReload && runtimeSupervisor.getSnapshot(internalId).activeResources > 0) {
                runtimeTouched = true;
                const disposal = await runtimeSupervisor.dispose(internalId);
                log('Best-effort forced runtime cleanup', { externalId, disposal });
                if (!disposal.complete) {
                    throw new Error(`已追踪资源清理失败：${disposal.failures.join('; ')}`);
                }
            }
            try {
                runtimeTouched = true;
                const newModule = freshGraph
                    ? await promiseWithTimeout(import(freshGraph.entryUrl), ASSET_REQUEST_TIMEOUT, '新版模块加载超时。')
                    : await importExtensionModule(internalId, newManifest, token);
                await invokeManifestHook(newModule, newManifest, 'update', hookContext);
                await invokeManifestHook(newModule, newManifest, 'activate', hookContext);
                if (helperHandoff) await waitForTavernHelper(helperHandoff, newManifest.version);
                runtimeModules.set(internalId, newModule);
                runtimeGraphs.get(internalId)?.dispose();
                runtimeGraphs.delete(internalId);
                if (freshGraph) {
                    runtimeGraphs.set(internalId, freshGraph);
                    graphActivated = true;
                }
                scriptReloaded = true;
            } catch (error) {
                // A failed import/activation may already have registered new
                // resources. Release that partial runtime before rollback.
                if (runtimeSupervisor.getSnapshot(internalId).activeResources > 0) {
                    const disposal = await runtimeSupervisor.dispose(internalId);
                    if (!disposal.complete) console.warn(LOG_PREFIX, 'Partial runtime cleanup failed:', disposal.failures);
                }
                if (cleanupHook && oldModule) {
                    try {
                        await invokeManifestHook(oldModule, oldManifest, 'activate', { ...hookContext, reason: 'hot-update-rollback' });
                    } catch (rollbackError) {
                        console.error(LOG_PREFIX, 'Rollback failed:', rollbackError);
                    }
                }
                throw error;
            }
        } else if (oldModule && !policy.needsPageReload) {
            runtimeTouched = true;
            await invokeManifestHook(oldModule, oldManifest, 'update', hookContext);
        }

        if (!isDisabled && policy.reason !== 'startup-only-chat-surface' && settings.reloadStyles && (oldManifest.css || newManifest.css)) {
            try {
                styleReloaded = await replaceStyles(internalId, oldManifest, newManifest, token);
            } catch (styleError) {
                console.error(LOG_PREFIX, 'Stylesheet hot replacement failed:', styleError);
            }
        }

        await assetWarmup;

        if (!policy.needsPageReload) {
            runtimeManifests.set(internalId, newManifest);
            pendingApplications.delete(internalId);
        }
        updateManagerRow(externalId, newManifest, result.shortCommitHash);

        let status = 'files-updated';
        let message;
        if (policy.needsPageReload) {
            status = 'needs-page-reload';
            const reloadReason = {
                'startup-only-chat-surface': 'TauriTavern 托管聊天渲染只允许在页面启动时注册，不能在当前页面替换',
                'multi-file-module': '检测到本地子模块，为避免浏览器复用旧模块缓存',
                'module-inspection-failed': '无法确认本地子模块是否全部换新',
                'manifest-structure-changed': 'manifest 运行结构已变化，需要让 SillyTavern 重建扩展状态',
                'managed-source-risk': '新版脚本包含无法可靠回收的运行时操作',
            }[policy.reason] ?? '脚本没有清理钩子';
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
            const method = forceReload ? `并强制热载入${freshGraph ? `（${freshGraph.moduleCount} 个模块）` : ''}`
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
        console.error(LOG_PREFIX, `Failed to update ${externalId}:`, error);
        if (repositoryUpdated && updateVerified) {
            const displayName = newManifest?.display_name ?? oldManifest.display_name ?? externalId;
            pendingApplications.set(internalId, { runtimeTouched });
            if (newManifest) {
                updateManagerRow(externalId, newManifest, result?.shortCommitHash);
            }
            const recovery = settings.seamlessFallback && allowAutoRestart
                ? '热载入未能安全完成，已自动切换无感重启恢复干净运行环境。'
                : `热载入未完成，未自动刷新页面。${error.message} ${runtimeTouched ? '运行时可能已部分变更，请手动刷新恢复。' : '旧运行时尚未卸载；可重试热载入或手动刷新。'}`;
            const message = `${displayName} 的 Git 更新已完成；${recovery}`;
            log('Post-update failure requires a clean runtime', { externalId, runtimeTouched, error });
            if (!options.quiet) notify('warning', message);
            return {
                status: 'needs-page-reload',
                result,
                error,
                message,
                displayName,
                updateVerified,
                allowAutoRestart,
                recoveryReason: runtimeTouched ? 'runtime-touched' : 'post-update-failure',
            };
        }
        if (repositoryUpdated) {
            const displayName = oldManifest.display_name ?? externalId;
            const message = `${displayName} 的更新接口已返回成功，但无法验证新版 manifest；为避免失败后误重启，本次不会自动重启。请重新打开扩展管理器确认版本，必要时手动刷新。`;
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
        if (!options.quiet) notify('error', `${externalId} 更新失败：${error.message}`);
        return { status: 'failed', error, updateVerified: false };
    } finally {
        if (freshGraph && !graphActivated) freshGraph.dispose();
        updating.delete(externalId);
        button?.removeAttribute('disabled');
        button?.querySelector('i')?.classList.remove('fa-spin');
    }
}

async function updateAllInstalled(button, options = {}) {
    if (button.disabled || bulkUpdating) return;
    const mode = options.mode ?? settings.mode;
    const targets = getInstalledUpdateTargets().filter(({ id }) => !options.enabledOnly || !extension_settings.disabledExtensions?.includes(id));
    if (!targets.length) {
        notify('info', '没有已安装的第三方插件。');
        return;
    }

    bulkUpdating = true;
    button.disabled = true;
    button.querySelector('i')?.classList.add('fa-spin');
    const label = button.classList.contains(BULK_BUTTON_CLASS) ? button.querySelector('span') : null;
    const originalLabel = label?.textContent;
    const results = [];
    try {
        for (const { id } of targets) {
            if (label) label.textContent = `更新中 ${results.length + 1}/${targets.length}`;
            const result = await updateOne(id, null, { mode, quiet: true }).catch((error) => {
                console.error(LOG_PREFIX, `Could not update ${id}:`, error);
                return { status: 'failed' };
            });
            results.push(result);
        }
    } finally {
        bulkUpdating = false;
        button.disabled = false;
        button.querySelector('i')?.classList.remove('fa-spin');
        if (label) label.textContent = originalLabel;
    }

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
    notify(failed || pending ? 'warning' : 'success', `${summary}。`, '检查更新完成');
    if (restart.length) {
        await requestSeamlessRestart(restart.map((item) => item.displayName));
    }
}

function scheduleEnsureUi() {
    if (managerUiFrame !== null) return;
    managerUiFrame = requestAnimationFrame(() => {
        managerUiFrame = null;
        if (managerFullRefresh) {
            managerFullRefresh = false;
            ensureUi();
        } else {
            ensureUi(managerDirtyBlocks, managerDirtyScopes);
        }
        managerDirtyBlocks.clear();
        managerDirtyScopes.clear();
    });
}

function mutationContainsManagerUi(mutation) {
    if (mutation.type !== 'childList' || !(mutation.target instanceof Element)) return false;
    const target = mutation.target;
    if (target.closest(`#${ROOT_ID}, .${BULK_BUTTON_CLASS}`)) return false;
    // Ignore our own bulk-button insertion, which otherwise schedules a second frame.
    if (!mutation.removedNodes.length && mutation.addedNodes.length
        && Array.from(mutation.addedNodes).every((node) => node instanceof Element && node.matches(`.${BULK_BUTTON_CLASS}`))) return false;
    const manager = target.closest('.extensions_info');
    if (manager) {
        const block = target.closest('.extension_block');
        if (block) managerDirtyBlocks.add(block);
        else {
            managerDirtyScopes.add(manager);
            for (const node of mutation.addedNodes) {
                if (!(node instanceof Element)) continue;
                if (node.matches('.extension_block')) managerDirtyBlocks.add(node);
                for (const block of node.querySelectorAll('.extension_block')) managerDirtyBlocks.add(block);
            }
        }
        return true;
    }
    const popup = target.closest('.popup, dialog, .dialogue_popup, #dialogue_popup');
    if (popup?.querySelector('.extensions_info')) {
        managerDirtyScopes.add(popup);
        return true;
    }
    return Boolean(managerSettingsHost?.contains(target) && !document.getElementById(ROOT_ID));
}

function stopManagerDiscovery() {
    managerDiscoveryObserver?.disconnect();
    managerDiscoveryObserver = null;
    if (managerDiscoveryTimer !== null) clearTimeout(managerDiscoveryTimer);
    managerDiscoveryTimer = null;
}

function refreshManagerObservation() {
    const host = getSettingsHost();
    const managers = document.querySelectorAll('.extensions_info');
    const scopes = new Set();
    if (host) scopes.add(host);
    for (const manager of managers) {
        scopes.add(manager);
        const popup = manager.closest('.popup, dialog, .dialogue_popup, #dialogue_popup');
        if (popup) scopes.add(popup);
    }
    const anchors = new Set([document.body]);
    if (document.documentElement) anchors.add(document.documentElement);
    if (host) {
        managerHostAnchors.clear();
        for (let parent = host.parentElement; parent; parent = parent.parentElement) managerHostAnchors.add(parent);
    }
    // Keep the last connected host parents while a dynamic host is temporarily
    // absent, so a later replacement is detected without a whole-page subtree.
    for (const parent of managerHostAnchors) {
        if (parent.isConnected) anchors.add(parent);
        else managerHostAnchors.delete(parent);
    }
    // Unknown/reused popup shells need only shallow mount detection. Do not
    // subscribe to world-info or other unrelated dialogs' whole subtrees.
    for (const popup of document.querySelectorAll('.popup, dialog, .dialogue_popup, #dialogue_popup')) {
        anchors.add(popup);
        for (const child of popup.children) anchors.add(child);
        for (const content of popup.querySelectorAll('.popup-body, .popup-content')) anchors.add(content);
    }
    for (const scope of scopes) {
        for (let parent = scope.parentElement; parent; parent = parent.parentElement) anchors.add(parent);
    }
    const changed = host !== managerSettingsHost || scopes.size !== managerScopes.size || anchors.size !== managerAnchors.size
        || [...scopes].some((scope) => !managerScopes.has(scope)) || [...anchors].some((anchor) => !managerAnchors.has(anchor));
    if (changed) {
        managerObserver.disconnect();
        managerMountObserver.disconnect();
        for (const scope of scopes) managerObserver.observe(scope, { childList: true, subtree: true });
        for (const anchor of anchors) managerMountObserver.observe(anchor, { childList: true });
        managerScopes = scopes;
        managerAnchors = anchors;
        managerSettingsHost = host;
        managerFullRefresh = true;
        scheduleEnsureUi();
    }
    return { hasHost: Boolean(host), hasManager: managers.length > 0 };
}

function mutationChangesManagerMount(mutation) {
    for (const scope of managerScopes) if (!scope.isConnected) return true;
    for (const anchor of managerAnchors) if (!anchor.isConnected) return true;
    for (const node of mutation.addedNodes) {
        if (!(node instanceof Element)) continue;
        const selector = `${MANAGER_UI_SELECTOR}, .popup, dialog, .dialogue_popup, #dialogue_popup`;
        if (node.matches(selector) || node.querySelector(selector)) return true;
    }
    return false;
}

function watchForManagerMount(needsManager = false) {
    if (managerDiscoveryObserver) return;
    managerDiscoveryObserver = new MutationObserver((mutations) => {
        if (!mutations.some(mutationChangesManagerMount)) return;
        const state = refreshManagerObservation();
        if (state.hasHost && (!needsManager || state.hasManager)) stopManagerDiscovery();
    });
    managerDiscoveryObserver.observe(document.body, { childList: true, subtree: true });
    // Startup/opening discovery is bounded. Steady-state mounting uses shallow
    // shell/ancestor anchors and local subtree observation, never chat subtree.
    managerDiscoveryTimer = setTimeout(stopManagerDiscovery, 4000);
}

function startObserver() {
    managerObserver?.disconnect();
    managerMountObserver?.disconnect();
    stopManagerDiscovery();
    managerSettingsHost = null;
    managerScopes.clear();
    managerAnchors.clear();
    managerHostAnchors.clear();
    managerObserver = new MutationObserver((mutations) => {
        let relevant = false;
        for (const mutation of mutations) {
            if (mutationContainsManagerUi(mutation)) relevant = true;
        }
        if (mutations.some(mutationChangesManagerMount)) refreshManagerObservation();
        if (relevant) scheduleEnsureUi();
    });
    managerMountObserver = new MutationObserver((mutations) => {
        if (mutations.some(mutationChangesManagerMount)) refreshManagerObservation();
    });
    const state = refreshManagerObservation();
    if (!state.hasHost) watchForManagerMount();
    ensureUi();
}

function teardown() {
    document.removeEventListener('click', captureUpdateClick, true);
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
    managerObserver?.disconnect();
    managerObserver = null;
    managerMountObserver?.disconnect();
    managerMountObserver = null;
    stopManagerDiscovery();
    managerSettingsHost = null;
    managerScopes.clear();
    managerAnchors.clear();
    managerHostAnchors.clear();
    managerDirtyBlocks.clear();
    managerDirtyScopes.clear();
    managerFullRefresh = false;
    if (managerUiFrame !== null) {
        cancelAnimationFrame(managerUiFrame);
        managerUiFrame = null;
    }
    document.getElementById(ROOT_ID)?.remove();
    document.getElementById(RESTART_OVERLAY_ID)?.remove();
    document.querySelectorAll(`.${BULK_BUTTON_CLASS}`).forEach((button) => button.remove());
    initialized = false;
}

function initialize() {
    if (initialized) return;
    runtimeSupervisor.setEnabled?.(true);
    initialized = true;
    loadSettings();
    log('Runtime Supervisor status', runtimeSupervisor.getStatus());
    scheduleRestartStateRestore();
    renderSettings();
    document.addEventListener('click', captureUpdateClick, true);
    startObserver();
    console.info(LOG_PREFIX, 'Loaded.');
}

export function onActivate() {
    initialize();
}

export function onInstall() {
    initialize();
    ensureUi();
}

export function onUpdate() {
    loadSettings();
    renderSettings();
}

export function onDisable() {
    teardown();
    runtimeSupervisor.setEnabled?.(false);
}

export function onHotUnload(context) {
    teardown();
    if (context?.reason === 'extension-delete') runtimeSupervisor.setEnabled?.(false);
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
