import { compressImageBytes } from './compress.js';

// 仅在独立 Worker 作用域注册消息处理，避免被普通页面脚本 import 时产生副作用。
if (typeof window === 'undefined'
    && typeof globalThis.addEventListener === 'function'
    && typeof globalThis.postMessage === 'function') {
    globalThis.addEventListener('message', async event => {
        const data = event?.data;
        if (!data || typeof data !== 'object')
            return;
        const id = data.id;
        try {
            if (!(data.bytes instanceof ArrayBuffer))
                throw new Error('invalid image bytes');
            const result = await compressImageBytes(new Uint8Array(data.bytes), data.mimeType);
            if (!result) {
                globalThis.postMessage({ id, result: null });
                return;
            }
            const output = result.bytes;
            globalThis.postMessage({
                id,
                result: {
                    bytes: output.buffer,
                    mimeType: result.mimeType,
                    width: result.width,
                    height: result.height,
                    sourceWidth: result.sourceWidth,
                    sourceHeight: result.sourceHeight,
                },
            }, [output.buffer]);
        }
        catch {
            globalThis.postMessage({ id, error: { message: 'compression failed' } });
        }
    });
}
