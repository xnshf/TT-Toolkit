import { describe, expect, it, vi } from 'vitest';
import { WorldInfoImagesRuntime } from '../src/features/world-info-images/runtime.js';

function createMockHost(worlds = {}) {
    const dataStore = structuredClone(worlds);
    const globalStore = {};
    return {
        listWorldInfoNames: vi.fn(() => Object.keys(dataStore)),
        activeWorldInfoBindings: vi.fn(() => [
            { name: 'LoreChat', source: 'chat' },
            { name: 'LoreChar', source: 'character' },
        ]),
        loadWorldInfoFresh: vi.fn(async name => structuredClone(dataStore[name] ?? null)),
        saveWorldInfo: vi.fn(async (name, data) => {
            dataStore[name] = structuredClone(data);
        }),
        globalGet: vi.fn(async key => structuredClone(globalStore[key])),
        globalSet: vi.fn(async (key, value) => { globalStore[key] = structuredClone(value); }),
        globalDelete: vi.fn(async key => { delete globalStore[key]; }),
        _store: dataStore,
        _global: globalStore,
    };
}

describe('WorldInfoImagesRuntime entry images', () => {
    const PNG_BYTES = Uint8Array.from([
        0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x49, 0x48, 0x44, 0x52,
    ]);

    function imageHost() {
        const host = createMockHost({ LoreChat: { entries: { 1: { uid: 1, comment: 'A', content: '正文' } } } });
        const blobs = new Map();
        host.storeSetBlob = vi.fn(async (table, key, data) => { blobs.set(key, data); });
        host.storeGetBlob = vi.fn(async (table, key) => {
            if (!blobs.has(key))
                throw new Error('not found');
            return blobs.get(key);
        });
        host.storeDeleteBlob = vi.fn(async (table, key) => { blobs.delete(key); });
        host.storeListBlobKeys = vi.fn(async () => [...blobs.keys()]);
        host._blobs = blobs;
        return host;
    }

    function deferred() {
        let resolve;
        let reject;
        const promise = new Promise((res, rej) => { resolve = res; reject = rej; });
        return { promise, resolve, reject };
    }

    it('binds an uploaded image to the entry draft and keeps it through save', async () => {
        const host = imageHost();
        const runtime = new WorldInfoImagesRuntime(host);
        await runtime.init();

        const binding = await runtime.bindEntryImageFromFile(new Blob([PNG_BYTES], { type: 'image/png' }));
        expect(binding.mimeType).toBe('image/png');
        expect(host.storeSetBlob).toHaveBeenCalledWith('world-info-images', binding.blobKey, expect.any(Blob));
        expect(runtime.state.currentDraft.extensions['tt-toolkit'].image).toEqual(binding);
        expect(runtime.state.currentImagePreviewUrl.startsWith('data:image/png;base64,')).toBe(true);
        expect(runtime.state.dirty).toBe(true);

        runtime.setImageDescription('user 的肖像');
        await runtime.saveCurrentDraft();
        expect(host._store.LoreChat.entries[1].extensions['tt-toolkit'].image).toEqual({ ...binding, description: 'user 的肖像' });
        expect(host._store.LoreChat.entries[1].content).toBe('正文');
        const reloaded = new WorldInfoImagesRuntime(host);
        await reloaded.init();
        expect(reloaded.state.currentDraft.extensions['tt-toolkit'].image.description).toBe('user 的肖像');
        await runtime.bindEntryImageFromFile(new Blob([PNG_BYTES]));
        expect(runtime.state.currentDraft.extensions['tt-toolkit'].image.description).toBe('user 的肖像');

        runtime.removeEntryImage();
        await runtime.saveCurrentDraft();
        expect(host._store.LoreChat.entries[1].extensions).toBeUndefined();
        runtime.cancelTimer();
    });

    it('does not bind an asynchronous upload to a different entry', async () => {
        const host = imageHost();
        const runtime = new WorldInfoImagesRuntime(host);
        await runtime.init();
        let finish;
        const pending = runtime.bindEntryImage(() => new Promise(resolve => { finish = resolve; }));
        await runtime.createEntry();
        finish({ binding: {}, dataUrl: '' });
        await expect(pending).rejects.toThrow(/切换/);
        expect(runtime.state.currentDraft.extensions).toBeUndefined();
        runtime.cancelTimer();
    });

    it('does not write a blob when the target entry changes during image preparation', async () => {
        const host = imageHost();
        const runtime = new WorldInfoImagesRuntime(host);
        await runtime.init();
        const bytesReady = deferred();
        const file = {
            type: 'image/png',
            arrayBuffer: () => bytesReady.promise,
        };
        const pending = runtime.bindEntryImageFromFile(file);
        await runtime.createEntry();
        bytesReady.resolve(PNG_BYTES.buffer.slice(PNG_BYTES.byteOffset, PNG_BYTES.byteOffset + PNG_BYTES.byteLength));
        await expect(pending).rejects.toThrow(/切换/);
        expect(host.storeSetBlob).not.toHaveBeenCalled();
        expect(host._blobs.size).toBe(0);
        expect(runtime.state.currentDraft.extensions).toBeUndefined();
        runtime.cancelTimer();
    });

    it('does not write a blob when the target entry changes while importing from URL', async () => {
        const host = imageHost();
        const runtime = new WorldInfoImagesRuntime(host);
        await runtime.init();
        const responseReady = deferred();
        const fetchImpl = vi.fn(() => responseReady.promise);
        const pending = runtime.bindEntryImageFromUrl('https://images.invalid/a.png', fetchImpl);
        await vi.waitFor(() => expect(fetchImpl).toHaveBeenCalled());
        await runtime.createEntry();
        responseReady.resolve({
            ok: true,
            status: 200,
            blob: async () => new Blob([PNG_BYTES], { type: 'image/png' }),
        });
        await expect(pending).rejects.toThrow(/切换/);
        expect(host.storeSetBlob).not.toHaveBeenCalled();
        expect(host._blobs.size).toBe(0);
        runtime.cancelTimer();
    });

    it('removes a newly written blob when the target changes during the store write', async () => {
        const host = imageHost();
        const storeGate = deferred();
        const storeStarted = deferred();
        host.storeSetBlob.mockImplementationOnce(async (table, key, data) => {
            storeStarted.resolve();
            await storeGate.promise;
            host._blobs.set(key, data);
        });
        const runtime = new WorldInfoImagesRuntime(host);
        await runtime.init();
        const pending = runtime.bindEntryImageFromFile(new Blob([PNG_BYTES], { type: 'image/png' }));
        await storeStarted.promise;
        const key = host.storeSetBlob.mock.calls[0][1];
        await runtime.createEntry();
        storeGate.resolve();
        await expect(pending).rejects.toThrow(/切换/);
        expect(host.storeDeleteBlob).toHaveBeenCalledWith('world-info-images', key);
        expect(host._blobs.has(key)).toBe(false);
        expect(runtime.state.currentDraft.extensions).toBeUndefined();
        runtime.cancelTimer();
    });

    it('keeps an existing shared blob when the target changes during a store write without a key list', async () => {
        const host = imageHost();
        delete host.storeListBlobKeys;
        const runtime = new WorldInfoImagesRuntime(host);
        await runtime.init();
        const first = await runtime.bindEntryImageFromFile(new Blob([PNG_BYTES], { type: 'image/png' }));
        expect(host._blobs.has(first.blobKey)).toBe(true);
        const storeGate = deferred();
        const storeStarted = deferred();
        host.storeSetBlob.mockImplementationOnce(async (table, key, data) => {
            storeStarted.resolve();
            await storeGate.promise;
            host._blobs.set(key, data);
        });
        const pending = runtime.bindEntryImageFromFile(new Blob([PNG_BYTES], { type: 'image/png' }));
        await storeStarted.promise;
        await runtime.createEntry();
        storeGate.resolve();
        await expect(pending).rejects.toThrow(/切换/);
        expect(host.storeDeleteBlob).not.toHaveBeenCalled();
        expect(host._blobs.has(first.blobKey)).toBe(true);
        runtime.cancelTimer();
    });

    it('reports a broken binding and a missing blob without breaking the entry', async () => {
        const host = imageHost();
        host._store.LoreChat.entries[1].extensions = { 'tt-toolkit': { image: { schemaVersion: 1 } } };
        const runtime = new WorldInfoImagesRuntime(host);
        await runtime.init();
        await runtime.refreshCurrentImagePreview();
        expect(runtime.state.currentImageError).toContain('结构异常');
        expect(runtime.state.currentImageState).toBe('invalid');
        expect(runtime.getFilteredEntries()[0]).toMatchObject({ imageInvalid: true, hasImage: false });

        // 结构正常但存储里没有对应 Blob：只提示，正文与草稿仍可编辑。
        host._store.LoreChat.entries[1].extensions = { 'tt-toolkit': { image: {
            schemaVersion: 1, blobKey: `img-${'b'.repeat(64)}.png`, mimeType: 'image/png', sizeBytes: 10,
        } } };
        await runtime.discardDraft();
        await runtime.refreshCurrentImagePreview();
        expect(runtime.state.currentImageError).toContain('缺失');
        expect(runtime.state.currentImageState).toBe('missing_blob');
        expect(runtime.state.currentDraft.content).toBe('正文');

        // 缺失 Blob 的绑定仍可明确移除，移除后错误状态清空。
        runtime.removeEntryImage();
        expect(runtime.state.currentImageState).toBe('none');
        expect(runtime.state.currentImageError).toBe('');
        expect(runtime.state.currentDraft.extensions).toBeUndefined();
        runtime.cancelTimer();
    });
});
