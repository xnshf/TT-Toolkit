import { describe, expect, it, vi } from 'vitest';
import {
    IMAGE_COMPRESS_LIMITS,
    compressImageForImport,
    readImageDimensions,
} from '../src/features/world-info-images/compress.js';
import {
    fetchImageFromUrl,
    prepareImageBlobBinding,
} from '../src/features/world-info-images/images.js';

const PNG_SIGNATURE = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a];

function pngHeader(width, height) {
    const bytes = new Uint8Array(24);
    bytes.set(PNG_SIGNATURE, 0);
    bytes.set([0x00, 0x00, 0x00, 0x0d, 0x49, 0x48, 0x44, 0x52], 8);
    const view = new DataView(bytes.buffer);
    view.setUint32(16, width);
    view.setUint32(20, height);
    return bytes;
}

const SMALL_PNG = Uint8Array.from([
    ...PNG_SIGNATURE,
    0x00, 0x00, 0x00, 0x0d, 0x49, 0x48, 0x44, 0x52,
    0x00, 0x00, 0x00, 0x01, 0x00, 0x00, 0x00, 0x01,
    0x08, 0x06, 0x00, 0x00, 0x00, 0x1f, 0x15, 0xc4,
    0x89,
]);

function largePng() {
    const bytes = new Uint8Array(IMAGE_COMPRESS_LIMITS.skipBelowBytes + 1024);
    bytes.set(pngHeader(1, 1), 0);
    return bytes;
}

function responseHeaders(map) {
    const lower = new Map(Object.entries(map).map(([key, value]) => [key.toLowerCase(), value]));
    return { get: key => lower.get(String(key).toLowerCase()) ?? null };
}

function createFakeWorker({ onPost }) {
    const instances = [];
    class FakeWorker {
        constructor(url, options) {
            this.url = url;
            this.options = options;
            this.listeners = new Map();
            this.terminated = false;
            instances.push(this);
        }
        addEventListener(type, callback) {
            this.listeners.set(type, callback);
        }
        postMessage(data, transfer) {
            onPost(this, data, transfer);
        }
        terminate() {
            this.terminated = true;
        }
        emit(type, event) {
            this.listeners.get(type)?.(event);
        }
    }
    return { FakeWorker, instances };
}

const SMALL_WEBP = Uint8Array.from([
    0x52, 0x49, 0x46, 0x46, 0x0c, 0x00, 0x00, 0x00,
    0x57, 0x45, 0x42, 0x50, 0x56, 0x50, 0x38, 0x20, 0x02, 0x00, 0x00, 0x00,
]);

describe('world info image compression off the main thread', () => {
    it('uses a module worker and does not decode on the main thread when available', async () => {
        const originalWorker = globalThis.Worker;
        const originalBitmap = globalThis.createImageBitmap;
        const { FakeWorker, instances } = createFakeWorker({
            onPost(worker, data) {
                worker.emit('message', {
                    data: {
                        id: data.id,
                        result: {
                            bytes: SMALL_WEBP.buffer,
                            mimeType: 'image/webp',
                            width: 2,
                            height: 2,
                            sourceWidth: 100,
                            sourceHeight: 100,
                        },
                    },
                });
            },
        });
        const createBitmap = vi.fn(() => { throw new Error('main thread decode must not run'); });
        globalThis.Worker = FakeWorker;
        globalThis.createImageBitmap = createBitmap;
        try {
            const prepared = await prepareImageBlobBinding(new Blob([largePng()], { type: 'image/png' }));
            expect(instances).toHaveLength(1);
            expect(String(instances[0].url)).toContain('compress-worker.js');
            expect(instances[0].options).toEqual({ type: 'module' });
            expect(instances[0].terminated).toBe(true);
            expect(createBitmap).not.toHaveBeenCalled();
            expect(prepared.binding.mimeType).toBe('image/webp');
            expect(prepared.compression.applied).toBe(true);
            expect(prepared.compression.width).toBe(2);
        }
        finally {
            globalThis.Worker = originalWorker;
            globalThis.createImageBitmap = originalBitmap;
        }
    });

    it('falls back to main-thread compression when a Worker cannot be created', async () => {
        const originalWorker = globalThis.Worker;
        const originalBitmap = globalThis.createImageBitmap;
        const WorkerSpy = vi.fn(function FakeWorker() { throw new Error('worker blocked'); });
        const createBitmap = vi.fn(async () => null);
        globalThis.Worker = WorkerSpy;
        globalThis.createImageBitmap = createBitmap;
        try {
            const prepared = await prepareImageBlobBinding(new Blob([largePng()], { type: 'image/png' }));
            expect(WorkerSpy).toHaveBeenCalled();
            expect(createBitmap).toHaveBeenCalled();
            expect(prepared.binding.mimeType).toBe('image/png');
            expect(prepared.compression.applied).toBe(false);
        }
        finally {
            globalThis.Worker = originalWorker;
            globalThis.createImageBitmap = originalBitmap;
        }
    });

    it('stops waiting and keeps original bytes when a compression worker times out', async () => {
        const { FakeWorker, instances } = createFakeWorker({
            onPost() { /* never replies */ },
        });
        const result = await compressImageForImport(largePng(), 'image/png', {
            WorkerImpl: FakeWorker,
            workerTimeoutMs: 10,
        });
        expect(result).toBeNull();
        expect(instances).toHaveLength(1);
        expect(instances[0].terminated).toBe(true);
    });
});

describe('world info image decode limits', () => {
    it('reads dimensions from PNG, JPEG and WebP headers', () => {
        expect(readImageDimensions(pngHeader(400, 300), 'image/png')).toEqual({ width: 400, height: 300 });

        const jpeg = Uint8Array.from([
            0xff, 0xd8,
            0xff, 0xe0, 0x00, 0x04, 0x00, 0x00,
            0xff, 0xc0, 0x00, 0x0b, 0x08, 0x01, 0x00, 0x02, 0x00, 0x03, 0x01, 0x11, 0x00,
        ]);
        expect(readImageDimensions(jpeg, 'image/jpeg')).toEqual({ width: 512, height: 256 });

        const webp = Uint8Array.from([
            0x52, 0x49, 0x46, 0x46, 0x16, 0x00, 0x00, 0x00,
            0x57, 0x45, 0x42, 0x50,
            0x56, 0x50, 0x38, 0x58, 0x0a, 0x00, 0x00, 0x00,
            0x00, 0x00, 0x00, 0x00,
            0xff, 0x03, 0x00,
            0x7f, 0x02, 0x00,
        ]);
        expect(readImageDimensions(webp, 'image/webp')).toEqual({ width: 1024, height: 640 });
    });

    it('rejects an image whose declared pixels exceed the decode limit', async () => {
        const originalBitmap = globalThis.createImageBitmap;
        const createBitmap = vi.fn();
        globalThis.createImageBitmap = createBitmap;
        try {
            await expect(prepareImageBlobBinding(new Blob([pngHeader(20000, 20000)], { type: 'image/png' })))
                .rejects.toMatchObject({ code: 'WORLD_INFO_IMAGE_TOO_LARGE' });
            expect(createBitmap).not.toHaveBeenCalled();
        }
        finally {
            globalThis.createImageBitmap = originalBitmap;
        }
    });

    it('rejects a local file above the source byte limit before decoding', async () => {
        const originalBitmap = globalThis.createImageBitmap;
        const createBitmap = vi.fn();
        globalThis.createImageBitmap = createBitmap;
        try {
            const oversized = new Uint8Array(IMAGE_COMPRESS_LIMITS.maxSourceBytes + 1);
            oversized.set(pngHeader(1, 1), 0);
            await expect(prepareImageBlobBinding(new Blob([oversized], { type: 'image/png' })))
                .rejects.toMatchObject({ code: 'WORLD_INFO_IMAGE_TOO_LARGE' });
            expect(createBitmap).not.toHaveBeenCalled();
        }
        finally {
            globalThis.createImageBitmap = originalBitmap;
        }
    });
});

describe('world info image URL import preflight', () => {
    it('aborts and reports a recoverable timeout instead of waiting forever', async () => {
        const signals = [];
        const fetchImpl = vi.fn((url, init) => new Promise((resolve, reject) => {
            if (!init?.signal)
                return;
            signals.push(init.signal);
            init.signal.addEventListener('abort', () => {
                const error = new Error('aborted');
                error.name = 'AbortError';
                reject(error);
            });
        }));
        await expect(fetchImageFromUrl('https://images.invalid/a.png', fetchImpl, { timeoutMs: 20 }))
            .rejects.toMatchObject({ code: 'WORLD_INFO_IMAGE_FETCH_TIMEOUT' });
        expect(signals[0]?.aborted).toBe(true);
    }, 2000);

    it('rejects a non-image content type before reading the body', async () => {
        const blob = vi.fn(async () => new Blob([SMALL_PNG], { type: 'image/png' }));
        const fetchImpl = vi.fn(async () => ({
            ok: true,
            status: 200,
            headers: responseHeaders({ 'content-type': 'text/html; charset=utf-8' }),
            blob,
        }));
        await expect(fetchImageFromUrl('https://images.invalid/page', fetchImpl))
            .rejects.toMatchObject({ code: 'WORLD_INFO_IMAGE_FETCH_NOT_IMAGE' });
        expect(blob).not.toHaveBeenCalled();
    });

    it('rejects an oversized content-length before reading the body', async () => {
        const blob = vi.fn(async () => new Blob([SMALL_PNG], { type: 'image/png' }));
        const fetchImpl = vi.fn(async () => ({
            ok: true,
            status: 200,
            headers: responseHeaders({
                'content-type': 'image/png',
                'content-length': String(IMAGE_COMPRESS_LIMITS.maxSourceBytes + 1),
            }),
            blob,
        }));
        await expect(fetchImageFromUrl('https://images.invalid/huge.png', fetchImpl))
            .rejects.toMatchObject({ code: 'WORLD_INFO_IMAGE_TOO_LARGE' });
        expect(blob).not.toHaveBeenCalled();
    });

    it('aborts a streaming body once it exceeds the byte limit', async () => {
        const cancelled = vi.fn(async () => {});
        const chunks = [
            pngHeader(1, 1).slice(0, 12),
            pngHeader(1, 1).slice(12),
            Uint8Array.from([1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 14, 15, 16]),
        ];
        let index = 0;
        const reader = {
            read: vi.fn(async () => (index < chunks.length
                ? { done: false, value: chunks[index++] }
                : { done: true, value: undefined })),
            cancel: cancelled,
            releaseLock: vi.fn(),
        };
        const fetchImpl = vi.fn(async () => ({
            ok: true,
            status: 200,
            headers: responseHeaders({ 'content-type': 'image/png' }),
            body: { getReader: () => reader },
        }));
        await expect(fetchImageFromUrl('https://images.invalid/stream.png', fetchImpl, { maxBytes: 32 }))
            .rejects.toMatchObject({ code: 'WORLD_INFO_IMAGE_TOO_LARGE' });
        expect(cancelled).toHaveBeenCalled();
    });
});
