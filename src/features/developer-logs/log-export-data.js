import { CHUNK_PAGE_SIZE, mergeSessionEvents } from './log-history.js';
import { isMemorySession } from './log-export.js';

const yieldToUi = () => new Promise(resolve => setTimeout(resolve, 0));

// 按分块逐页读取所选范围用于导出：命中的事件按筛选收集，非命中只在读取时短暂存在。
export async function collectPagedExport({ runtime, history, sessions, tails, frozen, match, onProgress }) {
    const matches = [];
    const readableBySession = new Map();
    const issues = [];
    const pushEvents = (sessionId, events) => {
        for (const event of events) {
            if (match(event))
                matches.push({ sessionId, event });
        }
    };
    let index = 0;
    for (const session of sessions) {
        const id = session.id;
        const tail = tails.get(id) ?? [];
        if (frozen?.id === id) {
            const merged = mergeSessionEvents(frozen.events);
            readableBySession.set(id, merged.length);
            pushEvents(id, merged);
            issues.push(...history.issues([session]));
            onProgress?.(++index, sessions.length);
            continue;
        }
        if (isMemorySession(runtime.state, session)) {
            const merged = mergeSessionEvents(history.entries(id) ?? [], tail);
            readableBySession.set(id, merged.length);
            pushEvents(id, merged);
            issues.push(...history.issues([session]));
            onProgress?.(++index, sessions.length);
            continue;
        }
        const cutoff = tail[0]?.sequence ?? Infinity;
        const chunks = (session.chunks ?? []).filter(chunk => chunk.firstSequence < cutoff);
        const prefix = [];
        const unreadableChunks = [];
        let failed = false;
        for (let end = chunks.length; end > 0; end -= CHUNK_PAGE_SIZE) {
            const batch = chunks.slice(Math.max(0, end - CHUNK_PAGE_SIZE), end);
            let result = null;
            try {
                result = await runtime.loadSessionChunks(id, batch.map(chunk => chunk.key), { maxSequenceExclusive: cutoff });
            }
            catch {
                result = null;
            }
            if (!result || !Array.isArray(result.events)) {
                failed = true;
                break;
            }
            prefix.push(...result.events);
            unreadableChunks.push(...(result.unreadableChunks ?? []));
            onProgress?.(index, sessions.length);
            if (end > CHUNK_PAGE_SIZE)
                await yieldToUi();
        }
        const merged = mergeSessionEvents(prefix, tail);
        readableBySession.set(id, merged.length);
        pushEvents(id, merged);
        issues.push(...history.formatIssue(session, { failed, unreadableChunks }));
        onProgress?.(++index, sessions.length);
    }
    return { matches, readableBySession, issues };
}
