const HELPER_ROOT = '#tavern_helper';
const HELPER_ACTIVATE = 'activateTauriTavernChatSurface';

export function isTavernHelperManifest(manifest) {
    const homepage = String(manifest?.homePage ?? '');
    return manifest?.js === 'dist/index.js'
        && /^https:\/\/(?:github\.com\/n0vi028|gitlab\.com\/novi028)\/js-slash-runner(?:\.git)?\/?$/i.test(homepage);
}

export function usesStartupOnlyChatSurface(host, ...manifests) {
    if (!manifests.some((manifest) => isTavernHelperManifest(manifest) && manifest.hooks?.activate === HELPER_ACTIVATE)) {
        return false;
    }
    const api = host?.api?.chatSurface;
    if (!api) return false;
    try {
        // ChatSurface ownership is frozen for the document; v1 has no unregister.
        return api.isManagedOwnershipRequired?.() !== false;
    } catch {
        return true;
    }
}

export function readTavernHelperVersion(root) {
    try {
        const version = root.TavernHelper?.getTavernHelperVersion?.();
        return typeof version === 'string' && version ? version : null;
    } catch {
        return null;
    }
}

/** Prepare a targeted, best-effort handoff for the legacy Vue runtime. */
export function prepareTavernHelperHandoff({ root, supervisor, owner }) {
    const panels = root.document.querySelectorAll(HELPER_ROOT);
    const panel = panels[0];
    const app = panel?.__vue_app__;
    const oldApi = root.TavernHelper;
    if (panels.length !== 1 || typeof app?.unmount !== 'function' || !readTavernHelperVersion(root)
        || !supervisor.ownsNode?.(owner, panel) || supervisor.getSnapshot(owner).patchFailures.length) {
        throw new Error('无法确认酒馆助手的旧面板和资源已被追踪，请手动刷新后再使用热更新。');
    }
    return {
        unload() {
            if (!panel.isConnected || panel.__vue_app__ !== app || root.TavernHelper !== oldApi) {
                throw new Error('酒馆助手运行实例已变化，请手动刷新恢复。');
            }
            app.unmount();
            panel.remove();
        },
        isReady(expectedVersion) {
            const next = root.document.querySelectorAll(HELPER_ROOT);
            const nextApp = next[0]?.__vue_app__;
            return next.length === 1 && next[0] !== panel && Boolean(nextApp) && nextApp !== app
                && root.TavernHelper !== oldApi && readTavernHelperVersion(root) === expectedVersion;
        },
    };
}
