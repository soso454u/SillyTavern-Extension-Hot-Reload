import test from 'node:test';
import assert from 'node:assert/strict';
import { isTavernHelperManifest, usesStartupOnlyChatSurface } from '../lib/core.js';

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
