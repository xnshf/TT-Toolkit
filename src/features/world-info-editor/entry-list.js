import { entryUidMismatch, estimateTokens, normalizeEntry, normalizeEntryKey } from './schema.js';
import { readEntryImageBindingSafe } from '../world-info-images/schema.js';

/** 单个条目结构异常只降级该条目：整本世界书仍可浏览，坏条目仍可被删除。 */
export function summarizeEntries(entries) {
    const items = [];
    for (const [key, entry] of Object.entries(entries ?? {})) {
        // 异常条目的定位与删除入口必须保留原键；例如 "03" 不能指向 "3"。
        const uid = normalizeEntryKey(key);
        try {
            const normalized = normalizeEntry(entry, uid);
            const uidMismatch = entryUidMismatch(entry, uid);
            const { binding, invalid } = readEntryImageBindingSafe(entry);
            const item = {
                ...normalized, uid, hasImage: Boolean(binding), imageInvalid: invalid, imageBinding: binding,
                broken: uidMismatch, uidMismatch, brokenReason: uidMismatch ? 'uid-mismatch' : null,
            };
            if (uidMismatch)
                item.entryUid = entry.uid;
            items.push(item);
        }
        catch {
            items.push({
                uid, comment: '(结构异常的条目)', content: '', key: [], keysecondary: [],
                constant: false, disable: false, position: null, depth: 0, order: 0,
                selective: false, hasImage: false, imageInvalid: false, imageBinding: null,
                broken: true, uidMismatch: false, brokenReason: 'malformed', entryUid: null,
            });
        }
    }
    return items;
}

export function filterEntries(items, { query = '', filter = 'all', sort = 'order' } = {}) {
    const needle = String(query ?? '').trim().toLowerCase();
    return items.filter(item => {
        if (needle && ![item.comment, String(item.uid), item.entryUid === undefined ? '' : String(item.entryUid), item.content, item.imageBinding?.description ?? '', ...item.key, ...item.keysecondary]
            .some(value => String(value).toLowerCase().includes(needle))) return false;
        switch (filter) {
            case 'constant': return !item.broken && item.constant;
            case 'active': return !item.broken && !item.disable;
            case 'disabled': return !item.broken && item.disable;
            case 'depth': return !item.broken && item.position === 4;
            case 'image': return item.hasImage || item.imageInvalid;
            case 'unimaged': return !item.hasImage && !item.imageInvalid && !item.broken;
            case 'invalid-image': return item.imageInvalid || item.broken;
            default: return true;
        }
    }).sort((a, b) => {
        switch (sort) {
            case 'uid': return String(a.uid).localeCompare(String(b.uid), 'zh-CN', { numeric: true });
            case 'title': return a.comment.localeCompare(b.comment, 'zh-CN');
            case 'tokens': return estimateTokens(b.content) - estimateTokens(a.content);
            default: return a.order - b.order;
        }
    });
}

export function statsForEntries(entries) {
    const list = summarizeEntries(entries);
    const stats = { total: list.length, constant: 0, active: 0, disabled: 0, totalTokens: 0, imageCount: 0, imageTotalBytes: 0 };
    for (const entry of list) {
        if (entry.broken) continue;
        if (entry.constant) stats.constant++;
        if (entry.disable) stats.disabled++;
        else stats.active++;
        stats.totalTokens += estimateTokens(entry.content);
        if (entry.imageBinding) {
            stats.imageCount++;
            stats.imageTotalBytes += entry.imageBinding.sizeBytes;
        }
    }
    return stats;
}
