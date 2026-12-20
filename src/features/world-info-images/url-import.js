import { ToolkitError } from '../../kernel/errors.js';
import { IMAGE_COMPRESS_LIMITS } from './compress.js';

export const IMAGE_URL_IMPORT_LIMITS = Object.freeze({
    timeoutMs: 30_000,
});

const SUPPORTED_URL_MIME_TYPES = new Set(['image/png', 'image/jpeg', 'image/jpg', 'image/webp']);

export function validateImageImportUrl(rawUrl) {
    const trimmed = String(rawUrl ?? '').trim();
    if (!trimmed)
        throw new ToolkitError('WORLD_INFO_IMAGE_URL_INVALID', '请输入图片 URL。');
    let parsed;
    try {
        parsed = new URL(trimmed);
    }
    catch {
        throw new ToolkitError('WORLD_INFO_IMAGE_URL_INVALID', '图片 URL 格式无效。');
    }
    if (!['http:', 'https:'].includes(parsed.protocol))
        throw new ToolkitError('WORLD_INFO_IMAGE_URL_INVALID', '图片 URL 只支持 http 或 https 协议。');
    if (parsed.username || parsed.password)
        throw new ToolkitError('WORLD_INFO_IMAGE_URL_INVALID', '图片 URL 不得包含内嵌凭据。');
    return parsed.toString();
}

function readHeader(response, name) {
    try {
        const value = response?.headers?.get?.(name);
        return typeof value === 'string' ? value.trim() : '';
    }
    catch {
        return '';
    }
}

function headerMimeType(value) {
    return String(value ?? '').split(';')[0].trim().toLowerCase();
}

function parseContentLength(value) {
    if (!/^\d+$/.test(value))
        return null;
    const parsed = Number(value);
    return Number.isSafeInteger(parsed) ? parsed : null;
}

function tooLargeError() {
    return new ToolkitError(
        'WORLD_INFO_IMAGE_TOO_LARGE',
        '图片超过导入大小上限，请改用更小的图片或先压缩/缩小后再导入。',
    );
}

function cancelBody(response) {
    try {
        const cancellation = response?.body?.cancel?.();
        cancellation?.catch?.(() => {});
    }
    catch {
        // 取消失败不影响已确定的拒绝结果。
    }
}

async function readResponseBlob(response, contentType, maxBytes) {
    if (response?.body && typeof response.body.getReader === 'function') {
        const reader = response.body.getReader();
        const chunks = [];
        let total = 0;
        try {
            for (;;) {
                const { done, value } = await reader.read();
                if (done)
                    break;
                const chunk = value instanceof Uint8Array ? value : new Uint8Array(value ?? []);
                total += chunk.byteLength;
                if (total > maxBytes) {
                    try {
                        await reader.cancel();
                    }
                    catch {
                        // 忽略取消异常，下面统一抛出可恢复的大小错误。
                    }
                    throw tooLargeError();
                }
                chunks.push(chunk);
            }
        }
        finally {
            try {
                reader.releaseLock?.();
            }
            catch {
                // 已释放或已取消时忽略。
            }
        }
        return new Blob(chunks, { type: contentType });
    }
    const blob = await response.blob();
    if (typeof blob?.size === 'number' && blob.size > maxBytes)
        throw tooLargeError();
    return blob;
}

async function downloadImageBlob(url, fetchImpl, options) {
    const maxBytes = Number.isFinite(options.maxBytes) && options.maxBytes > 0
        ? options.maxBytes
        : IMAGE_COMPRESS_LIMITS.maxSourceBytes;
    const timeoutMs = Number.isFinite(options.timeoutMs) && options.timeoutMs > 0
        ? options.timeoutMs
        : IMAGE_URL_IMPORT_LIMITS.timeoutMs;
    const controller = typeof AbortController === 'function' ? new AbortController() : null;
    let timedOut = false;

    const request = async () => {
        let response;
        try {
            response = await fetchImpl(url, controller ? { signal: controller.signal } : undefined);
        }
        catch {
            if (timedOut)
                throw new ToolkitError('WORLD_INFO_IMAGE_FETCH_TIMEOUT', `图片 URL 下载超时（${Math.round(timeoutMs / 1000) || 1} 秒），请检查网络或改用本地文件导入。`);
            throw new ToolkitError('WORLD_INFO_IMAGE_FETCH_FAILED', '图片 URL 下载失败（网络异常或跨域限制），请改用本地文件导入。');
        }
        if (!response?.ok) {
            throw new ToolkitError('WORLD_INFO_IMAGE_FETCH_FAILED', `图片 URL 下载失败（HTTP ${response?.status ?? '未知'}），请改用本地文件导入。`);
        }
        const rawContentType = readHeader(response, 'content-type');
        const contentType = headerMimeType(rawContentType);
        if (contentType && !contentType.startsWith('image/') && contentType !== 'application/octet-stream') {
            cancelBody(response);
            controller?.abort();
            throw new ToolkitError('WORLD_INFO_IMAGE_FETCH_NOT_IMAGE', '图片 URL 返回的内容不是图片，请确认链接直接指向 PNG、JPEG 或 WebP 文件。');
        }
        if (contentType && contentType.startsWith('image/') && !SUPPORTED_URL_MIME_TYPES.has(contentType)) {
            cancelBody(response);
            controller?.abort();
            if (contentType === 'image/gif') {
                throw new ToolkitError('WORLD_INFO_IMAGE_UNSUPPORTED_MIME', '不支持 GIF：无法降采样动画，且会被转成静态帧。请改用 PNG、JPEG 或 WebP。');
            }
            throw new ToolkitError('WORLD_INFO_IMAGE_UNSUPPORTED_MIME', '仅支持 PNG、JPEG 或 WebP 图片。');
        }
        const declaredLength = parseContentLength(readHeader(response, 'content-length'));
        if (declaredLength !== null && declaredLength > maxBytes) {
            cancelBody(response);
            controller?.abort();
            throw tooLargeError();
        }
        try {
            return await readResponseBlob(response, contentType, maxBytes);
        }
        catch (error) {
            if (error instanceof ToolkitError)
                throw error;
            if (timedOut)
                throw new ToolkitError('WORLD_INFO_IMAGE_FETCH_TIMEOUT', `图片 URL 下载超时（${Math.round(timeoutMs / 1000) || 1} 秒），请检查网络或改用本地文件导入。`);
            throw new ToolkitError('WORLD_INFO_IMAGE_FETCH_FAILED', '图片 URL 下载失败（读取响应时中断），请改用本地文件导入。');
        }
    };

    let timer;
    const timeout = new Promise((_, reject) => {
        timer = setTimeout(() => {
            timedOut = true;
            controller?.abort();
            reject(new ToolkitError('WORLD_INFO_IMAGE_FETCH_TIMEOUT', `图片 URL 下载超时（${Math.round(timeoutMs / 1000) || 1} 秒），请检查网络或改用本地文件导入。`));
        }, timeoutMs);
    });
    try {
        return await Promise.race([request(), timeout]);
    }
    finally {
        clearTimeout(timer);
    }
}

export async function fetchImageBlobFromUrl(rawUrl, fetchImpl = globalThis.fetch, options = {}) {
    const url = validateImageImportUrl(rawUrl);
    if (typeof fetchImpl !== 'function')
        throw new ToolkitError('WORLD_INFO_IMAGE_FETCH_UNAVAILABLE', '当前环境不支持网络下载图片。');
    return downloadImageBlob(url, fetchImpl, options);
}
