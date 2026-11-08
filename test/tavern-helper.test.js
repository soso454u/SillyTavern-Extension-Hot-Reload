import test from 'node:test';
import assert from 'node:assert/strict';
import { isTavernHelperManifest, prepareTavernHelperHandoff, usesStartupOnlyChatSurface } from '../lib/tavern-helper.js';

const manifest = {
    homePage: 'https://github.com/N0VI028/JS-Slash-Runner', js: 'dist/index.js',
    hooks: { activate: 'activateTauriTavernChatSurface' },
};

test('matches the upstream helper and refuses managed or indeterminate ChatSurface ownership', () => {
    assert.equal(isTavernHelperManifest(manifest), true);
    assert.equal(isTavernHelperManifest({ ...manifest, homePage: `${manifest.homePage}/other` }), false);
    const host = (chatSurface) => ({ api: { chatSurface } });
    assert.equal(usesStartupOnlyChatSurface(undefined, manifest), false);
    assert.equal(usesStartupOnlyChatSurface(host({ isManagedOwnershipRequired: () => false }), manifest), false);
    assert.equal(usesStartupOnlyChatSurface(host({ isManagedOwnershipRequired: () => true }), manifest), true);
    assert.equal(usesStartupOnlyChatSurface(host({}), manifest), true);
    assert.equal(usesStartupOnlyChatSurface(host({}), { ...manifest, hooks: {} }), false);
});

test('requires an owned single Vue panel, then checks the replacement app and API version', () => {
    let unmounted = 0;
    let panels;
    const panel = {
        isConnected: true, __vue_app__: { unmount() { unmounted++; } },
        remove() { this.isConnected = false; panels = []; },
    };
    panels = [panel];
    const root = {
        document: { querySelectorAll: () => panels },
        TavernHelper: { getTavernHelperVersion: () => '4.11.3' },
    };
    const supervisor = { ownsNode: () => false, getSnapshot: () => ({ patchFailures: [] }) };
    const args = { root, supervisor, owner: 'third-party/JS-Slash-Runner' };
    assert.throws(() => prepareTavernHelperHandoff(args), /无法确认/);
    supervisor.ownsNode = (_owner, node) => node === panel;
    panels = [panel, {}];
    assert.throws(() => prepareTavernHelperHandoff(args), /无法确认/);
    panels = [panel];
    const handoff = prepareTavernHelperHandoff(args);
    assert.equal(unmounted, 0);
    handoff.unload();
    assert.equal(unmounted, 1);
    assert.equal(handoff.isReady('4.12.0'), false);
    panels = [{ __vue_app__: {} }];
    assert.equal(handoff.isReady('4.12.0'), false);
    root.TavernHelper = { getTavernHelperVersion: () => '4.12.0' };
    assert.equal(handoff.isReady('4.12.0'), true);
});
