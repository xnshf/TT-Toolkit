import { afterEach, describe, expect, it, vi } from 'vitest';
import { TauriTavernHost } from '../src/kernel/host.js';
import { resolveFeatures } from '../src/kernel/features.js';
import { featureRegistrations } from '../src/features/registry.js';

const store = { tryGetJson: vi.fn(), setJson: vi.fn(), deleteJson: vi.fn() };

function fullModules() {
    const current = { handle: vi.fn(), ref: vi.fn() };
    return {
        abi: {
            api: { chat: { current }, extension: { store } },
            invoke: { safeInvoke: vi.fn() },
        },
        modules: {
            '/scripts/st-context.js': { getContext: () => ({ chat: [] }) },
            '/script.js': {
                saveChat: vi.fn(),
                reloadCurrentChat: vi.fn(),
                isGenerating: () => false,
                waitForGenerationIdle: () => Promise.resolve(),
                substituteParams: text => text,
            },
            '/scripts/group-chats.js': {
                selected_group: null,
                is_group_generating: false,
                saveGroupChat: vi.fn(),
            },
            '/scripts/world-info.js': {
                loadWorldInfo: vi.fn(),
                saveWorldInfo: vi.fn(),
                worldInfoCache: new Map(),
                world_names: [],
                selected_world_info: [],
            },
        },
    };
}

function makeHost({ abi, modules }) {
    window.__TAURITAVERN__ = abi;
    const host = new TauriTavernHost();
    host.dynamicImport = vi.fn(async url => modules[url]);
    return host;
}

afterEach(() => {
    delete window.__TAURITAVERN__;
});

describe('host capability probing', () => {
    it('still stops startup when the core extension store ABI is missing', async () => {
        window.__TAURITAVERN__ = { api: { chat: {}, layout: {} }, invoke: { safeInvoke: vi.fn() } };
        const host = new TauriTavernHost();
        host.dynamicImport = vi.fn(async () => ({}));
        await expect(host.initialize()).rejects.toMatchObject({ code: 'HOST_ABI_MISSING' });
    });

    it('starts without chat API, layout ABI or safeInvoke and exposes only core store', async () => {
        window.__TAURITAVERN__ = { api: { extension: { store } } };
        const host = new TauriTavernHost();
        host.dynamicImport = vi.fn(async () => { throw new Error('private module failure'); });
        await expect(host.initialize()).resolves.toBeUndefined();
        expect(host.supportsCapability('chat-context')).toBe(false);
        expect(host.supportsCapability('chat-api')).toBe(false);
        expect(host.supportsCapability('openai-transport')).toBe(false);
        expect(host.missingCapabilities(['chat-context', 'openai-transport']))
            .toEqual(['chat-context', 'openai-transport']);
    });

    it('degrades individual missing exports and failed module imports instead of failing startup', async () => {
        const fixture = fullModules();
        fixture.modules['/script.js'].reloadCurrentChat = undefined;
        fixture.modules['/scripts/group-chats.js'].saveGroupChat = undefined;
        fixture.modules['/scripts/world-info.js'].saveWorldInfo = undefined;
        const host = makeHost(fixture);
        const importer = host.dynamicImport;
        host.dynamicImport = vi.fn(async url => {
            if (url === '/scripts/world-info.js')
                throw new Error('private missing module');
            return importer(url);
        });
        await expect(host.initialize()).resolves.toBeUndefined();
        expect(host.supportsCapability('chat-context')).toBe(true);
        expect(host.supportsCapability('chat-api')).toBe(true);
        expect(host.supportsCapability('openai-transport')).toBe(true);
        expect(host.supportsCapability('chat-save-character')).toBe(true);
        expect(host.missingCapabilities(['chat-reload', 'chat-save-group', 'world-info-module', 'world-info-write']))
            .toEqual(['chat-reload', 'chat-save-group', 'world-info-module', 'world-info-write']);
    });

    it('maps missing capabilities to only the features that depend on them', async () => {
        const fixture = fullModules();
        fixture.modules['/scripts/group-chats.js'].saveGroupChat = undefined;
        fixture.modules['/scripts/world-info.js'].saveWorldInfo = undefined;
        const host = makeHost(fixture);
        await host.initialize();
        const features = resolveFeatures({ host }, featureRegistrations);
        const missing = id => features.find(feature => feature.id === id).missingCapabilities();
        expect(missing('chat-cleaner')).toEqual(['chat-save-group']);
        expect(missing('world-info-editor')).toEqual(['world-info-write']);
        expect(missing('world-info-images')).toEqual(['world-info-write']);
        expect(missing('chat-viewer')).toEqual([]);
        expect(missing('chat-exporter')).toEqual([]);
        expect(missing('model-settings')).toEqual([]);
        expect(missing('toolkit-settings')).toEqual([]);
    });

    it('does not require missing chat context for unrelated settings features', async () => {
        const fixture = fullModules();
        fixture.modules['/scripts/st-context.js'] = {};
        const host = makeHost(fixture);
        await host.initialize();
        const features = resolveFeatures({ host }, featureRegistrations);
        const missing = id => features.find(feature => feature.id === id).missingCapabilities();
        expect(missing('chat-viewer')).toContain('chat-context');
        expect(missing('model-settings')).toEqual([]);
        expect(missing('toolkit-settings')).toEqual([]);
    });
});
