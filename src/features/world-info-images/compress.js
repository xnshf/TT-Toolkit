// 入库压缩：把常见多模态服务端的预处理上限当作"再多给也没用"的天花板，
// 只保留它们真正会用到的那部分像素，其余在本地丢弃。
// - OpenAI：先缩进 2048 长边、再把短边缩到 768，之后按 patch 计费。
// - Claude：建议长边 ≤ 1568、总像素 ≈ 1.15MP。
// - Gemini：按 768x768 切片计费。
// 因此 maxLongSide 取 1568、maxPixels 取 1.15MP：再大不会带来任何模型侧收益。
export const IMAGE_COMPRESS_LIMITS = Object.freeze({
    maxLongSide: 1568,
    maxPixels: 1_150_000,
    // 小于此体积直接原样保留，不必解码重编。
    skipBelowBytes: 96 * 1024,
    // 编码后仍超过此体积时继续降质量、再降尺寸。
    targetBytes: 300 * 1024,
    quality: 0.82,
    minQuality: 0.6,
    minLongSide: 512,
    outputMimeType: 'image/webp',
    // 解码前上限：避免超大文件或解压炸弹把 Worker/主线程内存占满。
    maxSourceBytes: 20 * 1024 * 1024,
    maxSourcePixels: 40_000_000,
    workerTimeoutMs: 30_000,
});

/** 按长边与总像素两个约束等比缩小；不放大小图。 */
export function fitWithinLimits(width, height, limits = IMAGE_COMPRESS_LIMITS) {
    if (!(width > 0) || !(height > 0))
        return { width: 0, height: 0 };
    const scale = Math.min(
        1,
        limits.maxLongSide / Math.max(width, height),
        Math.sqrt(limits.maxPixels / (width * height)),
    );
    return {
        width: Math.max(1, Math.round(width * scale)),
        height: Math.max(1, Math.round(height * scale)),
    };
}

function readUint24LE(view, offset) {
    return view[offset] | (view[offset + 1] << 8) | (view[offset + 2] << 16);
}

/** 从支持的图片头部读取声明尺寸；无法解析时返回 null（不据此拒绝文件）。 */
export function readImageDimensions(bytes, mimeType) {
    const view = bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes ?? []);
    if (mimeType === 'image/png') {
        if (view.length < 24
            || view[0] !== 0x89 || view[1] !== 0x50 || view[2] !== 0x4e || view[3] !== 0x47
            || view[4] !== 0x0d || view[5] !== 0x0a || view[6] !== 0x1a || view[7] !== 0x0a)
            return null;
        const width = new DataView(view.buffer, view.byteOffset, view.byteLength).getUint32(16, false);
        const height = new DataView(view.buffer, view.byteOffset, view.byteLength).getUint32(20, false);
        return width > 0 && height > 0 ? { width, height } : null;
    }
    if (mimeType === 'image/jpeg') {
        if (view.length < 4 || view[0] !== 0xff || view[1] !== 0xd8)
            return null;
        let offset = 2;
        while (offset + 3 < view.length) {
            if (view[offset] !== 0xff) {
                offset += 1;
                continue;
            }
            let marker = view[offset + 1];
            while (marker === 0xff && offset + 2 < view.length) {
                offset += 1;
                marker = view[offset + 1];
            }
            offset += 2;
            if (marker === 0xd8 || marker === 0xd9 || (marker >= 0xd0 && marker <= 0xd7))
                continue;
            if (offset + 1 >= view.length)
                return null;
            const length = (view[offset] << 8) | view[offset + 1];
            if (length < 2)
                return null;
            const isSof = marker >= 0xc0 && marker <= 0xcf
                && marker !== 0xc4 && marker !== 0xc8 && marker !== 0xcc;
            if (isSof) {
                if (offset + 6 >= view.length)
                    return null;
                const height = (view[offset + 3] << 8) | view[offset + 4];
                const width = (view[offset + 5] << 8) | view[offset + 6];
                return width > 0 && height > 0 ? { width, height } : null;
            }
            if (marker === 0xda)
                return null;
            offset += length;
        }
        return null;
    }
    if (mimeType === 'image/webp') {
        if (view.length < 16
            || view[0] !== 0x52 || view[1] !== 0x49 || view[2] !== 0x46 || view[3] !== 0x46
            || view[8] !== 0x57 || view[9] !== 0x45 || view[10] !== 0x42 || view[11] !== 0x50)
            return null;
        const chunk = String.fromCharCode(view[12], view[13], view[14], view[15]);
        if (chunk === 'VP8X') {
            if (view.length < 30)
                return null;
            return { width: 1 + readUint24LE(view, 24), height: 1 + readUint24LE(view, 27) };
        }
        if (chunk === 'VP8L') {
            if (view.length < 25 || view[20] !== 0x2f)
                return null;
            const bits = view[21] | (view[22] << 8) | (view[23] << 16) | (view[24] << 24);
            return { width: 1 + (bits & 0x3fff), height: 1 + ((bits >>> 14) & 0x3fff) };
        }
        if (chunk === 'VP8 ') {
            if (view.length < 30 || view[23] !== 0x9d || view[24] !== 0x01 || view[25] !== 0x2a)
                return null;
            const width = (view[26] | (view[27] << 8)) & 0x3fff;
            const height = (view[28] | (view[29] << 8)) & 0x3fff;
            return width > 0 && height > 0 ? { width, height } : null;
        }
        return null;
    }
    return null;
}

function createCanvasElement(width, height) {
    if (typeof OffscreenCanvas === 'function') {
        try {
            const canvas = new OffscreenCanvas(width, height);
            const context = canvas.getContext('2d');
            if (!context)
                return null;
            return { context, toBlob: (type, quality) => canvas.convertToBlob({ type, quality }) };
        }
        catch {
            return null;
        }
    }
    if (typeof document === 'undefined' || typeof document.createElement !== 'function')
        return null;
    const canvas = document.createElement('canvas');
    canvas.width = width;
    canvas.height = height;
    const context = canvas.getContext('2d');
    if (!context)
        return null;
    return {
        context,
        toBlob: (type, quality) => new Promise(resolve => canvas.toBlob(resolve, type, quality)),
    };
}

async function decodeImage(bytes, mimeType) {
    if (typeof Blob !== 'function')
        return null;
    const blob = new Blob([bytes], { type: mimeType });
    if (typeof createImageBitmap === 'function') {
        try {
            return await createImageBitmap(blob);
        }
        catch {
            return null;
        }
    }
    if (typeof Image !== 'function' || typeof URL === 'undefined' || typeof URL.createObjectURL !== 'function')
        return null;
    const url = URL.createObjectURL(blob);
    try {
        const image = new Image();
        await new Promise((resolve, reject) => {
            image.onload = resolve;
            image.onerror = () => reject(new Error('image decode failed'));
            image.src = url;
        });
        return image;
    }
    catch {
        return null;
    }
    finally {
        URL.revokeObjectURL(url);
    }
}

async function encodeCanvas(source, width, height, quality, mimeType) {
    const canvas = createCanvasElement(width, height);
    if (!canvas)
        return null;
    canvas.context.imageSmoothingEnabled = true;
    canvas.context.imageSmoothingQuality = 'high';
    canvas.context.drawImage(source, 0, 0, width, height);
    let blob;
    try {
        blob = await canvas.toBlob(mimeType, quality);
    }
    catch {
        return null;
    }
    if (!blob || typeof blob.arrayBuffer !== 'function')
        return null;
    const bytes = new Uint8Array(await blob.arrayBuffer());
    if (bytes.byteLength === 0)
        return null;
    return { bytes, mimeType: blob.type || mimeType };
}

/**
 * 尝试压缩图片字节。无需压缩或当前环境无法解码/编码时返回 null，调用方保留原始字节。
 * 返回的 mimeType 为实际编码格式（浏览器不支持 WebP 时可能回落到 PNG）。
 */
export async function compressImageBytes(bytes, mimeType, options = {}) {
    const limits = { ...IMAGE_COMPRESS_LIMITS, ...(options.limits ?? {}) };
    if (!(bytes?.byteLength > 0))
        return null;
    if (bytes.byteLength > limits.maxSourceBytes)
        return null;
    if (bytes.byteLength <= limits.skipBelowBytes)
        return null;
    const headerSize = readImageDimensions(bytes, mimeType);
    if (headerSize && headerSize.width * headerSize.height > limits.maxSourcePixels)
        return null;
    const source = await decodeImage(bytes, mimeType);
    if (!source)
        return null;
    try {
        const sourceWidth = Number(source.width) || 0;
        const sourceHeight = Number(source.height) || 0;
        if (sourceWidth * sourceHeight > limits.maxSourcePixels)
            return null;
        const fitted = fitWithinLimits(sourceWidth, sourceHeight, limits);
        if (fitted.width === 0 || fitted.height === 0)
            return null;
        const unchanged = fitted.width === sourceWidth && fitted.height === sourceHeight;
        if (unchanged && bytes.byteLength <= limits.targetBytes)
            return null;

        let plan = fitted;
        let quality = limits.quality;
        let encoded = null;
        for (let attempt = 0; attempt < 5; attempt++) {
            encoded = await encodeCanvas(source, plan.width, plan.height, quality, limits.outputMimeType);
            if (!encoded)
                return null;
            if (encoded.bytes.byteLength <= limits.targetBytes)
                break;
            if (quality > limits.minQuality) {
                quality = Math.max(limits.minQuality, quality - 0.08);
                continue;
            }
            if (Math.max(plan.width, plan.height) <= limits.minLongSide)
                break;
            plan = fitWithinLimits(
                Math.max(1, Math.round(plan.width * 0.8)),
                Math.max(1, Math.round(plan.height * 0.8)),
                limits,
            );
        }
        if (encoded.bytes.byteLength >= bytes.byteLength)
            return null;
        return {
            bytes: encoded.bytes,
            mimeType: encoded.mimeType,
            width: plan.width,
            height: plan.height,
            sourceWidth,
            sourceHeight,
        };
    }
    finally {
        if (typeof source.close === 'function')
            source.close();
    }
}

function resolveCompressionWorkerUrl() {
    try {
        return new URL('./compress-worker.js', import.meta.url);
    }
    catch {
        return null;
    }
}

function normalizeWorkerResult(payload) {
    if (payload == null)
        return null;
    if (typeof payload !== 'object')
        throw new Error('invalid worker result');
    const rawBytes = payload.bytes;
    let bytes;
    if (rawBytes instanceof ArrayBuffer)
        bytes = new Uint8Array(rawBytes);
    else if (ArrayBuffer.isView(rawBytes))
        bytes = new Uint8Array(rawBytes.buffer, rawBytes.byteOffset, rawBytes.byteLength);
    else
        throw new Error('invalid worker bytes');
    const width = Number(payload.width);
    const height = Number(payload.height);
    const sourceWidth = Number(payload.sourceWidth);
    const sourceHeight = Number(payload.sourceHeight);
    const mimeType = typeof payload.mimeType === 'string' ? payload.mimeType : '';
    if (bytes.byteLength === 0 || !(width > 0) || !(height > 0) || !mimeType)
        throw new Error('invalid worker metadata');
    return { bytes, mimeType, width, height, sourceWidth, sourceHeight };
}

function runCompressionWorker(WorkerCtor, workerUrl, bytes, mimeType, timeoutMs) {
    return new Promise((resolve, reject) => {
        let worker;
        try {
            worker = new WorkerCtor(workerUrl, { type: 'module' });
        }
        catch (error) {
            reject(error);
            return;
        }
        const requestId = 1;
        let settled = false;
        const timer = setTimeout(() => finish(resolve, { status: 'timeout' }), timeoutMs);
        function finish(callback, value) {
            if (settled)
                return;
            settled = true;
            clearTimeout(timer);
            try {
                worker.terminate?.();
            }
            catch {
                // Worker 已终止时忽略清理异常。
            }
            callback(value);
        }
        const onMessage = event => {
            const data = event?.data;
            if (!data || data.id !== requestId)
                return;
            if (data.error) {
                finish(reject, new Error('worker compression failed'));
                return;
            }
            try {
                finish(resolve, { status: 'ok', result: normalizeWorkerResult(data.result) });
            }
            catch (error) {
                finish(reject, error);
            }
        };
        const onError = () => finish(reject, new Error('worker compression failed'));
        worker.addEventListener('message', onMessage);
        worker.addEventListener('error', onError);
        worker.addEventListener('messageerror', onError);
        try {
            // 发送独立副本，避免 transfer 后调用方仍要回退原始字节。
            const copy = bytes.slice();
            worker.postMessage({ id: requestId, bytes: copy.buffer, mimeType }, [copy.buffer]);
        }
        catch (error) {
            finish(reject, error);
        }
    });
}

/**
 * 导入用压缩入口：优先在模块 Worker 中解码/重编码，Worker 不可用时退回主线程实现；
 * Worker 超时则终止并跳过压缩（保留原始字节），不把卡死转回主线程。
 */
export async function compressImageForImport(bytes, mimeType, options = {}) {
    const limits = { ...IMAGE_COMPRESS_LIMITS, ...(options.limits ?? {}) };
    if (!(bytes?.byteLength > 0))
        return null;
    if (bytes.byteLength > limits.maxSourceBytes || bytes.byteLength <= limits.skipBelowBytes)
        return null;
    const headerSize = readImageDimensions(bytes, mimeType);
    if (headerSize && headerSize.width * headerSize.height > limits.maxSourcePixels)
        return null;
    const WorkerCtor = options.WorkerImpl ?? globalThis.Worker;
    const workerUrl = options.workerUrl ?? resolveCompressionWorkerUrl();
    const timeoutMs = Number.isFinite(options.workerTimeoutMs)
        ? options.workerTimeoutMs
        : limits.workerTimeoutMs;
    if (options.useWorker !== false && typeof WorkerCtor === 'function' && workerUrl) {
        try {
            const outcome = await runCompressionWorker(WorkerCtor, workerUrl, bytes, mimeType, timeoutMs);
            if (outcome.status === 'timeout')
                return null;
            return outcome.result;
        }
        catch {
            // Worker 脚本无法加载/实例化失败：退回主线程实现保持功能可用。
        }
    }
    return compressImageBytes(bytes, mimeType, { limits });
}
