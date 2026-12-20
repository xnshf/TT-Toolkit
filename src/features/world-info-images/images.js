import { ToolkitError } from '../../kernel/errors.js';
import { sha256BytesHex } from '../../kernel/hash.js';
import {
    ALLOWED_IMAGE_MIME_TYPES,
    WORLD_INFO_IMAGE_TABLE,
    parseEntryImageBinding,
    readEntryImageBinding,
} from './schema.js';
import { IMAGE_COMPRESS_LIMITS, compressImageForImport, readImageDimensions } from './compress.js';
import { fetchImageBlobFromUrl, validateImageImportUrl } from './url-import.js';

export { validateImageImportUrl };

const SUPPORTED_GENERATION_TYPES = new Set(['normal', 'regenerate', 'swipe', 'continue']);
// 新导入只接受可压缩的静态格式：GIF 会被宿主或服务端转成静帧，且动画无法降采样，直接拒绝。
const IMPORTABLE_IMAGE_MIME_TYPES = new Set(['image/png', 'image/jpeg', 'image/webp']);

export function detectImageMimeFromBytes(bytes) {
    const view = bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes);
    if (view.length >= 8
        && view[0] === 0x89 && view[1] === 0x50 && view[2] === 0x4e && view[3] === 0x47
        && view[4] === 0x0d && view[5] === 0x0a && view[6] === 0x1a && view[7] === 0x0a) {
        return 'image/png';
    }
    if (view.length >= 3 && view[0] === 0xff && view[1] === 0xd8 && view[2] === 0xff) {
        return 'image/jpeg';
    }
    if (view.length >= 12
        && view[0] === 0x52 && view[1] === 0x49 && view[2] === 0x46 && view[3] === 0x46
        && view[8] === 0x57 && view[9] === 0x45 && view[10] === 0x42 && view[11] === 0x50) {
        return 'image/webp';
    }
    if (view.length >= 6
        && view[0] === 0x47 && view[1] === 0x49 && view[2] === 0x46 && view[3] === 0x38
        && (view[4] === 0x37 || view[4] === 0x39) && view[5] === 0x61) {
        return 'image/gif';
    }
    return null;
}

export function bytesToBase64(bytes) {
    const view = bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes);
    let binary = '';
    const chunkSize = 0x8000;
    for (let offset = 0; offset < view.length; offset += chunkSize) {
        const chunk = view.subarray(offset, offset + chunkSize);
        binary += String.fromCharCode(...chunk);
    }
    return btoa(binary);
}

export async function blobToDataUrl(blob, fallbackMimeType = '') {
    if (!blob || typeof blob.arrayBuffer !== 'function')
        throw new ToolkitError('WORLD_INFO_IMAGE_INVALID', '图片数据不可读。');
    const bytes = new Uint8Array(await blob.arrayBuffer());
    if (bytes.byteLength === 0)
        throw new ToolkitError('WORLD_INFO_IMAGE_EMPTY', '图片文件为空。');
    const mimeType = detectImageMimeFromBytes(bytes)
        || (Object.hasOwn(ALLOWED_IMAGE_MIME_TYPES, blob.type) ? blob.type : '')
        || (Object.hasOwn(ALLOWED_IMAGE_MIME_TYPES, fallbackMimeType) ? fallbackMimeType : '');
    if (!mimeType || !Object.hasOwn(ALLOWED_IMAGE_MIME_TYPES, mimeType))
        throw new ToolkitError('WORLD_INFO_IMAGE_UNSUPPORTED_MIME', '仅支持 PNG、JPEG、WebP 或 GIF 图片。');
    return `data:${mimeType};base64,${bytesToBase64(bytes)}`;
}

export async function prepareImageBlobBinding(blob) {
    if (!blob || typeof blob.arrayBuffer !== 'function')
        throw new ToolkitError('WORLD_INFO_IMAGE_INVALID', '请选择有效的图片文件。');
    const bytes = new Uint8Array(await blob.arrayBuffer());
    if (bytes.byteLength === 0)
        throw new ToolkitError('WORLD_INFO_IMAGE_EMPTY', '图片文件为空。');
    const detectedMimeType = detectImageMimeFromBytes(bytes);
    if (!detectedMimeType || !Object.hasOwn(ALLOWED_IMAGE_MIME_TYPES, detectedMimeType))
        throw new ToolkitError('WORLD_INFO_IMAGE_UNSUPPORTED_MIME', '仅支持有效的 PNG、JPEG 或 WebP 图片。');
    if (!IMPORTABLE_IMAGE_MIME_TYPES.has(detectedMimeType))
        throw new ToolkitError('WORLD_INFO_IMAGE_UNSUPPORTED_MIME', '不支持 GIF：无法降采样动画，且会被转成静态帧。请改用 PNG、JPEG 或 WebP。');
    if (bytes.byteLength > IMAGE_COMPRESS_LIMITS.maxSourceBytes)
        throw new ToolkitError('WORLD_INFO_IMAGE_TOO_LARGE', '图片文件过大，超过导入大小上限，请先压缩或缩小后再导入。');
    const dimensions = readImageDimensions(bytes, detectedMimeType);
    if (dimensions && dimensions.width * dimensions.height > IMAGE_COMPRESS_LIMITS.maxSourcePixels)
        throw new ToolkitError('WORLD_INFO_IMAGE_TOO_LARGE', '图片像素尺寸过大，超过解码上限，请先缩小后再导入。');

    // 压缩发生在内容寻址之前：blobKey 基于压缩后的字节，存储、预览和请求体共用同一份数据。
    // 优先在 Worker 中压缩；无法解码/编码（极旧环境或异常图片）或超时时退回原始字节，不阻塞导入。
    const compressed = await compressImageForImport(bytes, detectedMimeType);
    const storedBytes = compressed?.bytes ?? bytes;
    const mimeType = compressed?.mimeType && Object.hasOwn(ALLOWED_IMAGE_MIME_TYPES, compressed.mimeType)
        ? compressed.mimeType
        : detectedMimeType;
    const digest = await sha256BytesHex(storedBytes);
    const ext = ALLOWED_IMAGE_MIME_TYPES[mimeType];
    const binding = parseEntryImageBinding({
        schemaVersion: 1,
        blobKey: `img-${digest}.${ext}`,
        mimeType,
        sizeBytes: storedBytes.byteLength,
    });
    return {
        binding,
        blob: new Blob([storedBytes], { type: mimeType }),
        dataUrl: `data:${mimeType};base64,${bytesToBase64(storedBytes)}`,
        compression: {
            applied: Boolean(compressed),
            originalBytes: bytes.byteLength,
            originalMimeType: detectedMimeType,
            width: compressed?.width ?? null,
            height: compressed?.height ?? null,
            sourceWidth: compressed?.sourceWidth ?? null,
            sourceHeight: compressed?.sourceHeight ?? null,
        },
    };
}

export async function fetchImageFromUrl(rawUrl, fetchImpl = globalThis.fetch, options = {}) {
    const blob = await fetchImageBlobFromUrl(rawUrl, fetchImpl, options);
    return prepareImageBlobBinding(blob);
}

/**
 * 在最终 chat 消息数组中寻找安全的统一插图位置：
 * 优先插在最后一条非工具回合的 user 消息之后；若末尾存在 assistant prefill / continue nudge / tool 回合，
 * 则保证不会插在 assistant prefill 或未闭合的 tool_calls 之后。
 */
export function findWorldInfoImageInsertIndex(chat) {
    if (!Array.isArray(chat) || chat.length === 0)
        return 0;
    for (let index = chat.length - 1; index >= 0; index--) {
        const message = chat[index];
        if (!message || typeof message !== 'object')
            continue;
        if (message.role === 'user')
            return index + 1;
        if (message.role === 'tool' || Array.isArray(message.tool_calls))
            continue;
    }
    // 若没有任何 user 消息，放在末尾 assistant（如 continue_prefill）之前，否则放末尾
    const last = chat[chat.length - 1];
    if (last && typeof last === 'object' && last.role === 'assistant')
        return chat.length - 1;
    return chat.length;
}

export function extractActivatedImageEntries(entries) {
    if (!Array.isArray(entries))
        return [];
    const results = [];
    const seen = new Set();
    for (const entry of entries) {
        if (!entry || typeof entry !== 'object')
            continue;
        const world = typeof entry.world === 'string' ? entry.world : '';
        const uid = entry.uid ?? '';
        const dedupKey = `${world}\u0000${String(uid)}`;
        if (seen.has(dedupKey))
            continue;
        let binding = null;
        try {
            binding = readEntryImageBinding(entry);
        }
        catch {
            results.push({ world, uid, comment: String(entry.comment ?? '').trim(), binding: null, invalid: true });
            seen.add(dedupKey);
            continue;
        }
        if (!binding)
            continue;
        seen.add(dedupKey);
        results.push({
            world,
            uid,
            comment: String(entry.comment ?? '').trim(),
            content: String(entry.content ?? '').trim(),
            binding,
            invalid: false,
        });
    }
    return results;
}

export class WorldInfoImageRuntime {
    constructor(host, log) {
        this.host = host;
        this.log = log;
        this.active = false;
        this.disposers = [];
        this.generationType = null;
        this.sentActivatedEntries = [];
        this.dryRunActivatedEntries = [];
    }

    async activate() {
        if (this.active)
            return;
        const add = (name, handler, options) => {
            this.disposers.push(this.host.onHostEvent(name, handler, options));
        };
        try {
            add('GENERATION_STARTED', (type, _options, dryRun) => {
                if (dryRun === true) {
                    this.dryRunActivatedEntries = [];
                    return;
                }
                this.generationType = SUPPORTED_GENERATION_TYPES.has(String(type ?? 'normal')) ? String(type ?? 'normal') : null;
                this.sentActivatedEntries = [];
            });
            add('GENERATION_AFTER_COMMANDS', (type, _options, dryRun) => {
                if (dryRun === true) {
                    this.dryRunActivatedEntries = [];
                    return;
                }
                this.generationType = SUPPORTED_GENERATION_TYPES.has(String(type ?? 'normal')) ? String(type ?? 'normal') : null;
                this.sentActivatedEntries = [];
            });
            add('WORLDINFO_SCAN_DONE', payload => {
                if (!payload || typeof payload !== 'object' || payload.isFinal !== true)
                    return;
                const values = typeof payload.activated?.entries?.values === 'function'
                    ? Array.from(payload.activated.entries.values())
                    : [];
                if (payload.isDryRun === true)
                    this.dryRunActivatedEntries = values;
                else
                    this.sentActivatedEntries = values;
            });
            add('WORLD_INFO_ACTIVATED', entries => {
                if (Array.isArray(entries))
                    this.sentActivatedEntries = entries;
            });
            add('CHAT_COMPLETION_PROMPT_READY', payload => this.onPromptReady(payload), { first: true });
            for (const name of ['GENERATION_STOPPED', 'GENERATION_ENDED', 'CHAT_CHANGED']) {
                add(name, () => {
                    this.generationType = null;
                    this.sentActivatedEntries = [];
                    this.dryRunActivatedEntries = [];
                });
            }
            this.active = true;
        }
        catch (error) {
            for (const dispose of this.disposers.splice(0))
                dispose();
            this.active = false;
            throw error;
        }
    }

    deactivate() {
        this.active = false;
        this.generationType = null;
        this.sentActivatedEntries = [];
        this.dryRunActivatedEntries = [];
        for (const dispose of this.disposers.splice(0))
            dispose();
    }

    prepareImageBlob(blob) {
        return prepareImageBlobBinding(blob);
    }

    prepareImageFromUrl(rawUrl, fetchImpl, options) {
        return fetchImageFromUrl(rawUrl, fetchImpl, options);
    }

    // 准备阶段（压缩/下载）不落库；调用方确认目标后再写入。内容寻址 key 已存在时不重写。
    // 写入期间目标变化仅在确认 key 为本次新建时删除，已有或无法确认的共享 Blob 一律保留。
    async storePreparedImage(prepared, { validateTarget = null } = {}) {
        validateTarget?.();
        const table = WORLD_INFO_IMAGE_TABLE;
        const key = prepared.binding.blobKey;
        let existedBefore = null;
        if (typeof this.host.storeListBlobKeys === 'function') {
            try {
                const keys = await this.host.storeListBlobKeys(table);
                if (Array.isArray(keys))
                    existedBefore = keys.includes(key);
            }
            catch {
                existedBefore = null;
            }
        }
        validateTarget?.();
        if (existedBefore === true)
            return prepared;
        await this.host.storeSetBlob(table, key, prepared.blob);
        try {
            validateTarget?.();
        }
        catch (error) {
            if (existedBefore === false)
                await this.removeNewBlobAfterTargetChange(table, key);
            throw error;
        }
        return prepared;
    }

    async removeNewBlobAfterTargetChange(table, key) {
        if (typeof this.host.storeDeleteBlob !== 'function')
            return;
        try {
            await this.host.storeDeleteBlob(table, key);
        }
        catch {
            this.log?.warn('image.orphan_cleanup_failed', {
                data: {
                    operation: 'world_info_image.commit',
                    stage: 'cleanup_new_blob',
                    reasonCode: 'WORLD_INFO_IMAGE_ORPHAN_CLEANUP_FAILED',
                    result: 'orphan_left',
                    recoveryAction: 'manual_cleanup_not_available',
                },
            });
        }
    }

    logImageStored(prepared, operation) {
        const event = operation === 'world_info_image.import_url' ? 'image.imported_url' : 'image.saved';
        this.log?.info(event, { data: this.imageLogData(operation, prepared) });
    }

    async saveImageBlob(blob) {
        const prepared = await this.prepareImageBlob(blob);
        await this.storePreparedImage(prepared);
        this.logImageStored(prepared, 'world_info_image.save');
        return prepared;
    }

    async importImageFromUrl(rawUrl, fetchImpl) {
        const prepared = await this.prepareImageFromUrl(rawUrl, fetchImpl);
        await this.storePreparedImage(prepared);
        this.logImageStored(prepared, 'world_info_image.import_url');
        return prepared;
    }

    // 白名单字段：只记体积、格式和像素规模，不记图片字节、URL 或描述。
    imageLogData(operation, prepared) {
        const compression = prepared.compression ?? {};
        return {
            operation,
            mimeType: prepared.binding.mimeType,
            sizeBytes: prepared.binding.sizeBytes,
            compressionApplied: compression.applied === true,
            originalBytes: Number.isSafeInteger(compression.originalBytes) ? compression.originalBytes : undefined,
            originalMimeType: typeof compression.originalMimeType === 'string' ? compression.originalMimeType : undefined,
            width: compression.width ?? undefined,
            height: compression.height ?? undefined,
        };
    }

    async loadImageDataUrl(binding) {
        const parsed = parseEntryImageBinding(binding);
        const blob = await this.host.storeGetBlob(WORLD_INFO_IMAGE_TABLE, parsed.blobKey);
        return blobToDataUrl(blob, parsed.mimeType);
    }

    async onPromptReady(payload) {
        if (!this.active || !payload || typeof payload !== 'object' || !Array.isArray(payload.chat))
            return;
        const dryRun = payload.dryRun === true;
        if (!dryRun && !this.generationType)
            return;
        const sourceEntries = dryRun ? this.dryRunActivatedEntries : this.sentActivatedEntries;
        const candidates = extractActivatedImageEntries(sourceEntries);
        if (candidates.length === 0)
            return;

        const preparedMessages = [];
        let skippedCount = 0;

        for (let index = 0; index < candidates.length; index++) {
            const item = candidates[index];
            if (item.invalid || !item.binding) {
                skippedCount += 1;
                this.log?.warn('image.binding_invalid', {
                    data: {
                        operation: 'world_info_image.inject',
                        stage: 'validate_binding',
                        reasonCode: 'WORLD_INFO_IMAGE_BINDING_INVALID',
                        entryIndex: index,
                        result: 'skipped',
                        recoveryAction: 'rebind_entry_image',
                    },
                });
                continue;
            }
            let dataUrl;
            try {
                dataUrl = await this.loadImageDataUrl(item.binding);
            }
            catch {
                skippedCount += 1;
                this.log?.warn('image.blob_missing_or_unreadable', {
                    data: {
                        operation: 'world_info_image.inject',
                        stage: 'read_blob',
                        reasonCode: 'WORLD_INFO_IMAGE_BLOB_READ_FAILED',
                        entryIndex: index,
                        mimeType: item.binding.mimeType,
                        sizeBytes: item.binding.sizeBytes,
                        result: 'skipped',
                        recoveryAction: 'reupload_entry_image',
                    },
                });
                continue;
            }
            const title = item.comment || `#${String(item.uid)}`;
            const description = item.binding.description ?? '';
            const caption = `[世界书图片: ${title}]${description ? `\n${description}` : ''}`;
            const identifier = `worldInfoImage_${index + 1}`;
            try {
                const built = await this.host.buildWorldInfoImageMessage({
                    text: caption,
                    images: [dataUrl],
                    identifier,
                });
                if (!built?.chatMessage) {
                    skippedCount += 1;
                    continue;
                }
                preparedMessages.push({
                    chatMessage: built.chatMessage,
                    identifier,
                    tokens: built.tokens,
                    promptName: `世界书图片（${title}）`,
                });
            }
            catch {
                skippedCount += 1;
                this.log?.warn('image.message_build_failed', {
                    data: {
                        operation: 'world_info_image.inject',
                        stage: 'build_message',
                        reasonCode: 'WORLD_INFO_IMAGE_BUILD_FAILED',
                        entryIndex: index,
                        result: 'skipped',
                        recoveryAction: 'check_host_openai_module',
                    },
                });
            }
        }

        if (preparedMessages.length === 0)
            return;

        const insertIndex = findWorldInfoImageInsertIndex(payload.chat);
        payload.chat.splice(insertIndex, 0, ...preparedMessages.map(item => item.chatMessage));
        this.host.recordWorldInfoInjectedPromptMessages(payload.chat, preparedMessages);

        this.log?.info('image.injected', {
            data: {
                operation: 'world_info_image.inject',
                dryRun,
                injectedCount: preparedMessages.length,
                skippedCount,
                insertIndex,
            },
        });
    }
}
