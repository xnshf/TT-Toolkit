import { callout, h } from '../../ui/dom.js';

const REASONS = {
    STORE_BLOB_NOT_FOUND: '存储中不存在',
    LOG_CHUNK_READ_FAILED: '读取失败',
    LOG_CHUNK_INVALID: 'JSONL、事件结构或范围损坏',
};

export const CHUNK_PAGE_SIZE = 4;
export const MAX_CONCURRENT_LOADS = 2;
export const MAX_CACHED_SESSIONS = 8;
const AUTO_SESSION_LIMIT = 4;
const INITIAL_CHUNK_BUDGET = 8;

export const sessionLabel = index => `会话 #${index + 1}`;

function describeChunk(chunk) {
    const label = chunk.chunkSequence === null ? `索引第 ${chunk.chunkIndex + 1} 块` : `分块 #${chunk.chunkSequence}`;
    return `${label}：事件 ${chunk.firstSequence}–${chunk.lastSequence}（索引预计 ${chunk.eventCount} 条），${REASONS[chunk.code]}`;
}

export function sessionIssues(runtime, session, read) {
    const label = sessionLabel(runtime.state.sessions.findIndex(item => item.id === session.id));
    if (!read?.failed && !read?.unreadableChunks?.length)
        return [];
    if (read.failed)
        return [{ label, heading: `${label}：无法读取存储中的日志。`, details: [] }];
    return [{ label, heading: `${label}：${read.unreadableChunks.length} 个分块不可读。`, details: read.unreadableChunks.map(describeChunk) }];
}

// 合并分块前缀与内存尾部：同一序号以内存尾部为准，保持旧到新顺序。
export function mergeSessionEvents(prefix, tail) {
    const merged = new Map();
    for (const event of prefix ?? []) {
        if (event && Number.isSafeInteger(event.sequence))
            merged.set(event.sequence, event);
    }
    for (const event of tail ?? []) {
        if (event && Number.isSafeInteger(event.sequence))
            merged.set(event.sequence, event);
    }
    return [...merged.values()].sort((left, right) => left.sequence - right.sequence);
}

function createLegacyHistory(runtime, render) {
    const reads = new Map();
    async function load(id) {
        const read = { result: null };
        reads.set(id, read);
        try {
            const result = await runtime.loadSession(id);
            if (reads.get(id) === read)
                read.result = result;
        }
        catch {
            // Unexpected session-level failure, distinct from an unreadable chunk.
            read.result = { events: null, unreadableChunks: [], failed: true };
        }
        if (reads.get(id) === read)
            render();
    }
    return {
        paged: false,
        load,
        reload(sessions) {
            reads.clear();
            const targets = sessions.filter(session => session.id !== runtime.state.currentSessionId);
            const pending = targets.map(session => load(session.id));
            render();
            return Promise.all(pending);
        },
        forget(id) { reads.delete(id); },
        entries(id) { return reads.get(id)?.result?.events; },
        pending(session) {
            return session.id !== runtime.state.currentSessionId && session.id !== runtime.state.stoppedMemorySession?.id
                && reads.get(session.id)?.result === null;
        },
        issues(sessions) {
            return sessions.flatMap(session => sessionIssues(runtime, session, reads.get(session.id)?.result));
        },
        formatIssue(session, read) { return sessionIssues(runtime, session, read); },
        status() { return { unreadEvents: 0, unloadedSessions: 0, loading: false }; },
        more() { return false; },
        loadMore() { return Promise.resolve(); },
    };
}

export function createLogHistory(runtime, render) {
    if (typeof runtime.loadSessionChunks !== 'function')
        return createLegacyHistory(runtime, render);

    const states = new Map();
    const queue = [];
    let active = 0;
    let clock = 0;
    let selectedIds = new Set();

    const sessionMeta = id => runtime.state.sessions.find(session => session.id === id);
    const tailEntries = id => {
        const { currentSessionId, stoppedMemorySession } = runtime.state;
        if (id === currentSessionId)
            return runtime.state.currentEntries ?? [];
        if (id === stoppedMemorySession?.id)
            return stoppedMemorySession.entries ?? [];
        return [];
    };
    const tailCutoff = id => tailEntries(id)[0]?.sequence ?? Infinity;
    const ensureState = id => {
        let state = states.get(id);
        if (!state) {
            state = {
                id, events: [], loadedKeys: new Set(), unreadableChunks: [],
                failed: false, initialized: false, queued: false, loading: false,
                waiting: null, lastUsed: ++clock,
            };
            states.set(id, state);
        }
        state.lastUsed = ++clock;
        return state;
    };
    const eligibleChunks = session => {
        const state = states.get(session.id);
        const cutoff = tailCutoff(session.id);
        return (session.chunks ?? []).filter(chunk => chunk.firstSequence < cutoff && !state?.loadedKeys.has(chunk.key));
    };
    const visibleChunkEvents = (chunk, cutoff) => {
        if (chunk.firstSequence >= cutoff)
            return 0;
        const last = Math.min(chunk.lastSequence, cutoff - 1);
        return Math.max(0, Math.min(chunk.eventCount, last - chunk.firstSequence + 1));
    };
    function pruneCache() {
        if (states.size <= MAX_CACHED_SESSIONS)
            return;
        const candidates = [...states.values()]
            .filter(state => !state.loading && !state.queued && state.id !== runtime.state.currentSessionId)
            .sort((left, right) => (selectedIds.has(left.id) ? 1 : 0) - (selectedIds.has(right.id) ? 1 : 0)
                || left.lastUsed - right.lastUsed);
        while (states.size > MAX_CACHED_SESSIONS && candidates.length)
            states.delete(candidates.shift().id);
    }
    async function runLoad(job) {
        let result = null;
        try {
            result = await runtime.loadSessionChunks(job.id, job.keys, { maxSequenceExclusive: tailCutoff(job.id) });
        }
        catch {
            result = null;
        }
        if (states.get(job.id) !== job.state)
            return;
        for (const key of job.keys)
            job.state.loadedKeys.add(key);
        job.state.initialized = true;
        if (!result || !Array.isArray(result.events)) {
            job.state.failed = true;
            return;
        }
        const merged = new Map(job.state.events.map(event => [event.sequence, event]));
        for (const event of result.events) {
            if (event && Number.isSafeInteger(event.sequence))
                merged.set(event.sequence, event);
        }
        job.state.events = [...merged.values()].sort((left, right) => left.sequence - right.sequence);
        for (const issue of result.unreadableChunks ?? []) {
            if (!job.state.unreadableChunks.some(existing => existing.chunkIndex === issue.chunkIndex
                && existing.chunkSequence === issue.chunkSequence && existing.firstSequence === issue.firstSequence
                && existing.lastSequence === issue.lastSequence && existing.code === issue.code))
                job.state.unreadableChunks.push(issue);
        }
    }
    function pump() {
        while (active < MAX_CONCURRENT_LOADS && queue.length) {
            const job = queue.shift();
            if (states.get(job.id) !== job.state) {
                job.resolve();
                continue;
            }
            active += 1;
            job.state.queued = false;
            job.state.loading = true;
            void runLoad(job).catch(() => undefined).finally(() => {
                active -= 1;
                if (states.get(job.id) === job.state) {
                    job.state.loading = false;
                    job.state.waiting = null;
                }
                pruneCache();
                job.resolve();
                render();
                pump();
            });
        }
    }
    function enqueueLoad(session, keys) {
        if (!keys.length)
            return Promise.resolve();
        const state = ensureState(session.id);
        if (state.queued || state.loading)
            return state.waiting ?? Promise.resolve();
        state.queued = true;
        state.waiting = new Promise(resolve => {
            queue.push({ id: session.id, keys, state, resolve });
            pump();
        });
        render();
        return state.waiting;
    }
    function schedulePage(session, limit = CHUNK_PAGE_SIZE) {
        const chunks = eligibleChunks(session);
        if (!chunks.length)
            return Promise.resolve();
        return enqueueLoad(session, chunks.slice(-limit).map(chunk => chunk.key));
    }
    function load(id) {
        const session = sessionMeta(id);
        if (!session)
            return Promise.resolve();
        const state = states.get(id);
        if (state?.initialized || state?.queued || state?.loading)
            return state?.waiting ?? Promise.resolve();
        return schedulePage(session);
    }
    return {
        paged: true,
        load,
        reload(sessions, selectedId = '') {
            selectedIds = new Set(sessions.map(session => session.id));
            const knownIds = new Set(runtime.state.sessions.map(session => session.id));
            for (const id of [...states.keys()]) {
                if (!knownIds.has(id))
                    states.delete(id);
            }
            const pending = [];
            if (selectedId) {
                const session = sessions.find(item => item.id === selectedId) ?? sessionMeta(selectedId);
                if (session && session.id !== runtime.state.currentSessionId) {
                    const state = states.get(session.id);
                    if (!state?.initialized)
                        pending.push(schedulePage(session));
                }
            }
            else {
                let plannedChunks = 0;
                let autoSessions = 0;
                for (const session of [...sessions].reverse()) {
                    if (session.id === runtime.state.currentSessionId)
                        continue;
                    if (autoSessions >= AUTO_SESSION_LIMIT || plannedChunks >= INITIAL_CHUNK_BUDGET)
                        break;
                    const state = states.get(session.id);
                    if (state?.initialized)
                        continue;
                    const chunks = eligibleChunks(session);
                    if (!chunks.length)
                        continue;
                    const take = Math.min(CHUNK_PAGE_SIZE, INITIAL_CHUNK_BUDGET - plannedChunks, chunks.length);
                    const keys = chunks.slice(-take).map(chunk => chunk.key);
                    plannedChunks += keys.length;
                    autoSessions += 1;
                    pending.push(enqueueLoad(session, keys));
                }
            }
            pruneCache();
            render();
            return Promise.all(pending);
        },
        forget(id) { states.delete(id); },
        entries(id) {
            const state = states.get(id);
            if (!state)
                return undefined;
            state.lastUsed = ++clock;
            return state.events;
        },
        pending(session) {
            if (session.id === runtime.state.currentSessionId || session.id === runtime.state.stoppedMemorySession?.id)
                return false;
            const state = states.get(session.id);
            return Boolean(state && (state.queued || state.loading) && !state.initialized);
        },
        issues(sessions) {
            return sessions.flatMap(session => sessionIssues(runtime, session, states.get(session.id)));
        },
        formatIssue(session, read) { return sessionIssues(runtime, session, read); },
        status(sessions) {
            let unreadEvents = 0;
            let unloadedSessions = 0;
            let loading = false;
            for (const session of sessions) {
                const state = states.get(session.id);
                const cutoff = tailCutoff(session.id);
                unreadEvents += eligibleChunks(session).reduce((sum, chunk) => sum + visibleChunkEvents(chunk, cutoff), 0);
                if (state?.queued || state?.loading)
                    loading = true;
                if (session.id !== runtime.state.currentSessionId && !state?.queued && !state?.loading
                    && !state?.initialized && eligibleChunks(session).length)
                    unloadedSessions += 1;
            }
            return { unreadEvents, unloadedSessions, loading };
        },
        more(sessions, selectedId) {
            if (!selectedId)
                return false;
            const session = sessions.find(item => item.id === selectedId);
            return Boolean(session && eligibleChunks(session).length);
        },
        loadMore(id) {
            const session = sessionMeta(id);
            return session ? schedulePage(session) : Promise.resolve();
        },
    };
}

export function historyWarnings(issues) {
    return issues.map(({ heading, details }) => h('div', {},
        callout(`${heading}仍可查看及导出已读事件；请检查存储后重新打开日志页。`, 'warning'),
        details.length ? h('ul', {}, details.map(text => h('li', { text }))) : null,
    ));
}
