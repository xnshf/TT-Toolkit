import { afterEach, describe, expect, it, vi } from 'vitest';
import { mountDeveloperLogsPage } from '../src/features/developer-logs/DeveloperLogsPage.js';

function button(target, text) {
    return [...target.querySelectorAll('button')].find(item => item.textContent === text);
}

function logEvent(sequence, event = `event-${sequence}`) {
    return {
        sequence, timestamp: '2026-08-14T00:00:01.000Z', level: 'info',
        featureId: 'system', source: 'logger', event, data: {}, privacyMode: 'redacted',
    };
}

function chunk(key, firstSequence, eventCount = 1) {
    return {
        key, bytes: 10, firstSequence,
        lastSequence: firstSequence + eventCount - 1, eventCount,
    };
}

function closedSession(id, chunkCount = 1, eventCountPerChunk = 1) {
    const chunks = Array.from({ length: chunkCount }, (_, index) => {
        const first = index * eventCountPerChunk + 1;
        return chunk(`${id}-${index + 1}`, first, eventCountPerChunk);
    });
    return {
        id, startedAt: '2026-08-14T00:00:00.000Z', endedAt: '2026-08-14T00:01:00.000Z',
        interrupted: false, privacyMode: 'redacted', eventCount: chunkCount * eventCountPerChunk,
        bytes: chunkCount * 10, droppedBytes: 0, chunks,
    };
}

function pagedRuntime({ sessions, currentSessionId, currentEntries = [], currentTrimmedEvents = 0, chunkEvents = new Map(), delayMs = 0 }) {
    let listener = null;
    let active = 0;
    let maxActive = 0;
    const calls = [];
    const state = {
        settings: { privacyMode: 'redacted', minimumLevel: 'debug', consoleLevel: 'off', maxBytes: 20 * 1024 * 1024 },
        currentSessionId, sessions, currentEntries,
        currentTrimmedEvents, currentTrimmedBytes: 0, stoppedMemorySession: null,
        configurationError: '', persistenceError: '', legacyLogsDetected: false,
    };
    const runtime = {
        state,
        notify() { listener?.(); },
        subscribe: vi.fn(callback => {
            listener = callback;
            return () => { listener = null; };
        }),
        loadSession: vi.fn(async () => ({ events: [], unreadableChunks: [] })),
        loadSessionChunks: vi.fn(async (id, keys, options = {}) => {
            active += 1;
            maxActive = Math.max(maxActive, active);
            calls.push({ id, keys: [...keys], cutoff: options.maxSequenceExclusive ?? Infinity });
            try {
                if (delayMs)
                    await new Promise(resolve => setTimeout(resolve, delayMs));
                const cutoff = options.maxSequenceExclusive ?? Infinity;
                const events = keys.flatMap(key => chunkEvents.get(key) ?? []).filter(event => event.sequence < cutoff);
                return { events, unreadableChunks: [] };
            }
            finally {
                active -= 1;
            }
        }),
        exportEntries: vi.fn((records, format) => format === 'json' ? JSON.stringify(records) : records.map(item => item.event.event).join('\n')),
        resetSettings: vi.fn(), saveSettings: vi.fn(), clearLogs: vi.fn(),
        get maxActive() { return maxActive; },
        get calls() { return calls; },
    };
    return runtime;
}

function mount(runtime) {
    const target = document.createElement('div');
    document.body.append(target);
    const log = { info: vi.fn(), warn: vi.fn() };
    const exportFile = vi.fn(async () => ({ status: 'saved', mode: 'mobile-native', message: '导出成功。' }));
    const dispose = mountDeveloperLogsPage(target, {
        runtime, exportFile, log, enabled: true, setEnabled: vi.fn(), featureCatalog: [],
    });
    return { target, log, exportFile, dispose };
}

afterEach(() => {
    vi.restoreAllMocks();
    document.body.replaceChildren();
});

describe('paged developer log history', () => {
    it('shows memory-trimmed omission counts and loads earlier persisted chunks on demand', async () => {
        const chunks = [1, 2, 3, 4, 5].map(sequence => chunk(`live-${sequence}`, sequence));
        const chunkEvents = new Map(chunks.map(item => [item.key, [logEvent(item.firstSequence, `persisted-${item.firstSequence}`)]]));
        const session = {
            id: 'live', startedAt: '2026-08-14T00:00:00.000Z', endedAt: null, interrupted: false,
            privacyMode: 'redacted', eventCount: 7, bytes: 50, droppedBytes: 0, chunks,
        };
        const logger = pagedRuntime({
            sessions: [session], currentSessionId: 'live', currentTrimmedEvents: 5, chunkEvents,
            currentEntries: [logEvent(6, 'tail-6'), logEvent(7, 'tail-7')],
        });
        const { target, dispose } = mount(logger);
        try {
            expect(target.textContent).toContain('内存已裁剪 5 条较早事件');
            expect(target.textContent).toContain('当前可读 2 / 共记录 7 条');
            const loadMore = target.querySelector('[data-control="load-more"]');
            expect(loadMore.hidden).toBe(false);
            expect(logger.loadSessionChunks).not.toHaveBeenCalled();

            loadMore.click();
            await vi.waitFor(() => expect(logger.loadSessionChunks).toHaveBeenCalledOnce());
            expect(logger.calls[0]).toMatchObject({ id: 'live', keys: ['live-2', 'live-3', 'live-4', 'live-5'], cutoff: 6 });
            await vi.waitFor(() => expect(target.querySelector('.log-list').textContent).toContain('persisted-2'));
            expect(target.querySelector('.log-list').textContent).toContain('tail-7');
            expect(target.querySelector('.log-list').textContent).not.toContain('persisted-1');
            expect(target.textContent).toContain('尚有 1 条较早日志未加载');
            expect(loadMore.hidden).toBe(false);

            loadMore.click();
            await vi.waitFor(() => expect(logger.loadSessionChunks).toHaveBeenCalledTimes(2));
            expect(logger.calls[1]).toMatchObject({ id: 'live', keys: ['live-1'], cutoff: 6 });
            await vi.waitFor(() => expect(target.querySelector('.log-list').textContent).toContain('persisted-1'));
            expect(target.textContent).toContain('较早分块已读取');
            expect(target.textContent).toContain('7 条事件');
            expect(loadMore.hidden).toBe(true);
        }
        finally { dispose(); }
    });

    it('loads only recent sessions for all-sessions view with bounded concurrency and progress', async () => {
        const closed = Array.from({ length: 10 }, (_, index) => closedSession(`s-${index}`, 2));
        const chunkEvents = new Map();
        for (const session of closed) {
            for (const item of session.chunks)
                chunkEvents.set(item.key, [logEvent(item.firstSequence, item.key)]);
        }
        const live = {
            id: 'live', startedAt: '2026-08-14T00:00:00.000Z', endedAt: null, interrupted: false,
            privacyMode: 'redacted', eventCount: 1, bytes: 10, droppedBytes: 0, chunks: [],
        };
        const logger = pagedRuntime({
            sessions: [...closed, live], currentSessionId: 'live', currentEntries: [logEvent(1, 'live-event')],
            chunkEvents, delayMs: 2,
        });
        const { target, dispose } = mount(logger);
        try {
            const select = target.querySelector('[data-control="session-filter"]');
            select.value = '';
            select.dispatchEvent(new Event('change'));
            await vi.waitFor(() => expect(target.textContent).toContain('正在读取历史会话（'));
            await vi.waitFor(() => expect(logger.loadSessionChunks).toHaveBeenCalledTimes(4));
            await vi.waitFor(() => expect(target.textContent).toContain('还有 6 个较早会话未加载'));
            expect(logger.maxActive).toBeLessThanOrEqual(2);
            const requestedIds = new Set(logger.calls.map(call => call.id));
            expect([...requestedIds].sort()).toEqual(['s-6', 's-7', 's-8', 's-9']);
            expect(logger.calls.reduce((sum, call) => sum + call.keys.length, 0)).toBe(8);
            expect(target.querySelector('.log-list').textContent).toContain('s-9-1');
            expect(target.querySelector('.log-list').textContent).not.toContain('s-0-1');
            expect(logger.loadSession).not.toHaveBeenCalled();

            select.value = 's-0';
            select.dispatchEvent(new Event('change'));
            await vi.waitFor(() => expect(logger.calls.some(call => call.id === 's-0')).toBe(true));
            expect(logger.calls.filter(call => call.id === 's-0')[0].keys).toEqual(['s-0-1', 's-0-2']);
            await vi.waitFor(() => expect(target.querySelector('.log-list').textContent).toContain('s-0-1'));
            expect(target.textContent).not.toContain('还有 6 个较早会话未加载');
        }
        finally { dispose(); }
    });

    it('keeps a bounded LRU cache of viewed sessions and reloads evicted sessions', async () => {
        const closed = Array.from({ length: 10 }, (_, index) => closedSession(`s-${index}`, 1));
        const chunkEvents = new Map(closed.flatMap(session => session.chunks.map(item => [item.key, [logEvent(1, item.key)]])));
        const live = {
            id: 'live', startedAt: '2026-08-14T00:00:00.000Z', endedAt: null, interrupted: false,
            privacyMode: 'redacted', eventCount: 1, bytes: 10, droppedBytes: 0, chunks: [],
        };
        const logger = pagedRuntime({ sessions: [...closed, live], currentSessionId: 'live', currentEntries: [logEvent(1, 'live-event')], chunkEvents });
        const { target, dispose } = mount(logger);
        try {
            const select = target.querySelector('[data-control="session-filter"]');
            for (const session of closed) {
                select.value = session.id;
                select.dispatchEvent(new Event('change'));
                await vi.waitFor(() => expect(logger.calls.some(call => call.id === session.id)).toBe(true));
            }
            const requestsFor = id => logger.calls.filter(call => call.id === id).length;
            expect(requestsFor('s-0')).toBe(1);
            expect(requestsFor('s-9')).toBe(1);
            select.value = 's-0';
            select.dispatchEvent(new Event('change'));
            await vi.waitFor(() => expect(requestsFor('s-0')).toBe(2));
            select.value = 's-9';
            select.dispatchEvent(new Event('change'));
            await new Promise(resolve => setTimeout(resolve, 20));
            expect(requestsFor('s-9')).toBe(1);
        }
        finally { dispose(); }
    });

    it('confirms readable-only output when an older chunk is unreadable during paged export', async () => {
        const chunks = [chunk('live-1', 1), chunk('live-2', 2)];
        const session = {
            id: 'live', startedAt: '2026-08-14T00:00:00.000Z', endedAt: null, interrupted: false,
            privacyMode: 'redacted', eventCount: 3, bytes: 20, droppedBytes: 0, chunks,
        };
        const logger = pagedRuntime({
            sessions: [session], currentSessionId: 'live', currentTrimmedEvents: 2,
            currentEntries: [logEvent(3, 'tail-3')],
        });
        logger.loadSessionChunks = vi.fn(async (_id, keys, options) => ({
            events: keys.includes('live-2') ? [logEvent(2, 'persisted-2')].filter(event => event.sequence < options.maxSequenceExclusive) : [],
            unreadableChunks: keys.includes('live-1')
                ? [{ chunkIndex: 0, chunkSequence: 1, firstSequence: 1, lastSequence: 1, eventCount: 1, code: 'STORE_BLOB_NOT_FOUND' }]
                : [],
        }));
        const { target, exportFile, dispose } = mount(logger);
        try {
            button(target, '导出文件').click();
            await vi.waitFor(() => expect(document.querySelector('dialog[open]')).not.toBeNull());
            const dialog = document.querySelector('dialog[open]');
            expect(dialog.textContent).toContain('会话 #1：1 个分块不可读');
            expect(dialog.textContent).toContain('共记录 3 条，当前可读 2 条');
            expect(dialog.textContent).toContain('分块 #1：事件 1–1（索引预计 1 条），存储中不存在');
            expect(exportFile).not.toHaveBeenCalled();
            button(dialog, '继续').click();
            await vi.waitFor(() => expect(exportFile).toHaveBeenCalledOnce());
            expect(logger.exportEntries.mock.calls[0][0].map(item => item.event.sequence)).toEqual([2, 3]);
        }
        finally { dispose(); }
    });

    it('reads remaining chunks before exporting a trimmed current session and includes older events', async () => {
        const chunks = [1, 2, 3, 4, 5, 6].map(sequence => chunk(`live-${sequence}`, sequence));
        const chunkEvents = new Map(chunks.map(item => [item.key, [logEvent(item.firstSequence, `persisted-${item.firstSequence}`)]]));
        const session = {
            id: 'live', startedAt: '2026-08-14T00:00:00.000Z', endedAt: null, interrupted: false,
            privacyMode: 'redacted', eventCount: 7, bytes: 60, droppedBytes: 0, chunks,
        };
        const logger = pagedRuntime({
            sessions: [session], currentSessionId: 'live', currentTrimmedEvents: 6, chunkEvents,
            currentEntries: [logEvent(7, 'tail-7')],
        });
        const { target, exportFile, dispose } = mount(logger);
        try {
            button(target, '导出文件').click();
            await vi.waitFor(() => expect(exportFile).toHaveBeenCalledOnce());
            const exported = logger.exportEntries.mock.calls[0][0];
            expect(exported.map(item => item.event.sequence)).toEqual([1, 2, 3, 4, 5, 6, 7]);
            expect(logger.calls.reduce((sum, call) => sum + call.keys.length, 0)).toBe(6);
            expect(logger.calls.map(call => call.keys).flat().sort()).toEqual(chunks.map(item => item.key).sort());
        }
        finally { dispose(); }
    });
});
