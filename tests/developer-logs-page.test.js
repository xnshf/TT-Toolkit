import { afterEach, describe, expect, it, vi } from 'vitest';
import { mountDeveloperLogsPage } from '../src/features/developer-logs/DeveloperLogsPage.js';
import { copyText } from '../src/features/developer-logs/log-export.js';

function button(target, text) {
    return [...target.querySelectorAll('button')].find(item => item.textContent === text);
}

function runtime() {
    const session = {
        id: 'session-1', startedAt: '2026-08-14T00:00:00.000Z', endedAt: null,
        interrupted: false, privacyMode: 'redacted', eventCount: 1, bytes: 20,
        droppedBytes: 0, chunks: [],
    };
    let listener = null;
    return {
        notify() { listener?.(); },
        state: {
            settings: { privacyMode: 'redacted', minimumLevel: 'debug', consoleLevel: 'off', maxBytes: 20 * 1024 * 1024 },
            currentSessionId: session.id,
            sessions: [session],
            currentEntries: [{
                sequence: 1, timestamp: '2026-08-14T00:00:01.000Z', level: 'warn',
                featureId: 'chat-cleaner', source: 'transaction', event: 'sample', data: { count: 1 },
            }],
            configurationError: '', persistenceError: '', legacyLogsDetected: false,
        },
        subscribe: vi.fn(callback => {
            listener = callback;
            return () => { listener = null; };
        }),
        loadSession: vi.fn(async () => ({ events: [], unreadableChunks: [] })),
        exportEntries: vi.fn((_entries, format) => format === 'json' ? '{"ok":true}' : 'one log line\n'),
        resetSettings: vi.fn(), saveSettings: vi.fn(), clearLogs: vi.fn(),
    };
}

function mount(logger, exportFile = vi.fn(async () => ({ status: 'started', mode: 'browser', message: '已发起下载，请查看系统默认下载位置。' }))) {
    const target = document.createElement('div');
    document.body.append(target);
    const log = { info: vi.fn(), warn: vi.fn() };
    const dispose = mountDeveloperLogsPage(target, {
        runtime: logger, exportFile, log, enabled: true, setEnabled: vi.fn(),
        featureCatalog: [{ id: 'chat-cleaner', label: '聊天清洗' }],
    });
    return { target, exportFile, log, dispose };
}

afterEach(() => {
    vi.restoreAllMocks();
    document.body.replaceChildren();
});

function record(logger, event, source = 'transaction') {
    const entries = logger.state.currentEntries;
    entries.push({ ...entries[0], sequence: entries.length + 1, event, source });
    logger.state.sessions[0].eventCount = entries.length;
    logger.notify();
}

describe('live developer logs', () => {
    it('updates rows and filter options without removing focus from settings or log controls', () => {
        const logger = runtime();
        const { target, dispose } = mount(logger);
        button(target, '会话与设置').click();
        const max = target.querySelector('input[type="number"]');
        max.value = '';
        max.dispatchEvent(new Event('input'));
        for (const [index, control] of [max, button(target, '清空日志')].entries()) {
            control.focus();
            record(logger, `live-${index}`, 'new-source');
            expect(target.querySelector('.log-list').textContent).toContain(`live-${index}`);
            expect(document.activeElement).toBe(control);
        }
        expect(max.value).toBe('');
        button(target, '日志查看').click();
        const level = target.querySelector('.log-levels input');
        level.focus();
        record(logger, 'live-level', 'new-source');
        expect(target.querySelector('.log-list').textContent).toContain('live-level');
        expect(document.activeElement).toBe(level);
        expect([...target.querySelector('[aria-label="按来源筛选日志"]').options].map(option => option.value)).toContain('new-source');
        dispose();
    });

    it('keeps the composing search node and caret while showing new logs, then applies the committed query', () => {
        const logger = runtime();
        const { target, dispose } = mount(logger);
        const search = target.querySelector('input[type="search"]');
        search.focus();
        search.dispatchEvent(new CompositionEvent('compositionstart'));
        search.value = 'ri';
        search.setSelectionRange(1, 2);
        search.dispatchEvent(new InputEvent('input', { isComposing: true }));
        record(logger, '实时更新');
        expect(document.activeElement).toBe(search);
        expect([search.value, search.selectionStart, search.selectionEnd]).toEqual(['ri', 1, 2]);
        expect(target.querySelector('.log-list').textContent).toContain('sample');
        expect(target.querySelector('.log-list').textContent).toContain('实时更新');

        search.value = '实时';
        search.dispatchEvent(new CompositionEvent('compositionend', { data: '实时' }));
        expect(document.activeElement).toBe(search);
        expect(target.querySelector('.log-list').textContent).not.toContain('sample');
        expect(target.querySelector('.log-list').textContent).toContain('实时更新');
        dispose();
    });

    it('moves the viewer to the new session when saving privacy mode rotates the session', async () => {
        const logger = runtime();
        const { target, dispose } = mount(logger);
        try {
            const [first] = logger.state.sessions;
            const second = { ...first, id: 'session-2', startedAt: '2026-08-14T00:01:00.000Z', eventCount: 1 };
            logger.state.sessions = [{ ...first, endedAt: '2026-08-14T00:00:59.000Z' }, second];
            logger.state.currentSessionId = second.id;
            logger.state.currentEntries = [{
                ...logger.state.currentEntries[0], timestamp: '2026-08-14T00:01:01.000Z', event: 'second-session-event',
            }];
            logger.notify();
            const select = target.querySelector('[data-control="session-filter"]');
            expect(select.value).toBe('session-2');
            expect(target.querySelector('.log-list').textContent).toContain('second-session-event');
            expect(target.querySelector('.log-list').textContent).not.toContain('sample');
            expect(target.textContent).toContain('记录中');
        }
        finally { dispose(); }
    });

    it('keeps a manually selected history session when privacy rotation starts a new session', async () => {
        const logger = runtime();
        const [live] = logger.state.sessions;
        const closed = { ...live, id: 'session-0', startedAt: '2026-08-13T00:00:00.000Z', endedAt: '2026-08-13T00:00:02.000Z', eventCount: 1 };
        logger.state.sessions = [closed, live];
        logger.loadSession.mockImplementation(async id => id === 'session-0'
            ? { events: [{ ...logger.state.currentEntries[0], sequence: 1, event: 'history-event' }], unreadableChunks: [] }
            : { events: [], unreadableChunks: [] });
        const { target, dispose } = mount(logger);
        try {
            const select = target.querySelector('[data-control="session-filter"]');
            select.value = 'session-0';
            select.dispatchEvent(new Event('change'));
            await vi.waitFor(() => expect(target.querySelector('.log-list').textContent).toContain('history-event'));
            const second = { ...live, id: 'session-2', startedAt: '2026-08-14T00:01:00.000Z', eventCount: 1 };
            logger.state.sessions = [closed, { ...live, endedAt: '2026-08-14T00:00:59.000Z' }, second];
            logger.state.currentSessionId = second.id;
            logger.state.currentEntries = [{ ...logger.state.currentEntries[0], event: 'second-session-event' }];
            logger.notify();
            expect(select.value).toBe('session-0');
            expect(target.querySelector('.log-list').textContent).toContain('history-event');
            expect(target.querySelector('.log-list').textContent).not.toContain('second-session-event');
            expect([...select.options].map(option => option.value)).toContain('session-2');
            select.value = 'session-2';
            select.dispatchEvent(new Event('change'));
            await vi.waitFor(() => expect(target.querySelector('.log-list').textContent).toContain('second-session-event'));
        }
        finally { dispose(); }
    });

    it('loads the just-ended session instead of leaving a blank viewer after logs stop', async () => {
        const logger = runtime();
        const [session] = logger.state.sessions;
        const stored = { ...logger.state.currentEntries[0], event: 'stored-after-stop' };
        logger.loadSession.mockImplementation(async id => id === session.id
            ? { events: [stored], unreadableChunks: [] }
            : { events: [], unreadableChunks: [] });
        const { target, dispose } = mount(logger);
        try {
            logger.state.sessions = [{ ...session, endedAt: '2026-08-14T00:00:02.000Z' }];
            logger.state.currentSessionId = null;
            logger.state.currentEntries = [];
            logger.notify();
            expect(target.querySelector('[data-control="session-filter"]').value).toBe('session-1');
            await vi.waitFor(() => expect(target.querySelector('.log-list').textContent).toContain('stored-after-stop'));
            expect(logger.loadSession).toHaveBeenCalledWith('session-1');
            expect(target.querySelector('[data-control="pause"]').disabled).toBe(true);
        }
        finally { dispose(); }
    });

    it('keeps the expanded focused row readable across live and paused updates', () => {
        const logger = runtime();
        const { target, dispose } = mount(logger);
        const row = target.querySelector('.log-row');
        row.focus();
        row.click();
        const detail = row.closest('.log-row-item').querySelector('.log-row-detail');
        expect(detail.querySelector('pre')).not.toBeNull();
        record(logger, 'before-pause');
        expect(document.activeElement).toBe(row);
        expect(detail.isConnected).toBe(true);
        button(target, '暂停实时更新').click();
        record(logger, 'while-paused');
        expect(target.querySelector('.log-list').textContent).not.toContain('while-paused');
        button(target, '继续实时更新').click();
        expect(target.querySelector('.log-list').textContent).toContain('while-paused');
        dispose();
    });

    it('puts expanded details beside the toggle button and copies one entry without collapsing', async () => {
        const logger = runtime();
        const writeText = vi.fn(async () => undefined);
        Object.defineProperty(navigator, 'clipboard', { configurable: true, value: { writeText } });
        const { target, dispose } = mount(logger);
        try {
            const toggle = target.querySelector('.log-row');
            expect(toggle.tagName).toBe('BUTTON');
            expect(toggle.getAttribute('aria-expanded')).toBe('false');
            const detail = document.getElementById(toggle.getAttribute('aria-controls'));
            expect(detail).not.toBeNull();
            expect(detail).toBe(toggle.nextElementSibling);
            expect(detail.hidden).toBe(true);
            expect(toggle.contains(detail)).toBe(false);

            toggle.click();
            expect(toggle.getAttribute('aria-expanded')).toBe('true');
            expect(detail.hidden).toBe(false);
            expect(toggle.textContent).not.toContain('"count"');
            expect(detail.querySelector('pre').textContent).toContain('"count": 1');
            detail.querySelector('pre').click();
            expect(toggle.getAttribute('aria-expanded')).toBe('true');

            button(detail, '复制此条 JSON').click();
            await vi.waitFor(() => expect(writeText).toHaveBeenCalledWith('{"ok":true}'));
            expect(logger.exportEntries).toHaveBeenCalledWith(
                [{ sessionId: 'session-1', event: logger.state.currentEntries[0] }], 'json');
            expect(toggle.getAttribute('aria-expanded')).toBe('true');
            expect(detail.isConnected).toBe(true);

            toggle.click();
            expect(toggle.getAttribute('aria-expanded')).toBe('false');
            expect(detail.hidden).toBe(true);
        }
        finally {
            dispose();
        }
    });

    it('opens on the newest page and follows live events as they arrive', () => {
        const logger = runtime();
        for (let index = 2; index <= 200; index += 1)
            record(logger, `event-${index}`);
        const { target, dispose } = mount(logger);
        try {
            const list = target.querySelector('.log-list');
            expect(target.querySelector('.pager').textContent).toContain('2 / 2');
            expect(list.textContent).toContain('event-200');
            const follow = target.querySelector('[data-control="follow-latest"]');
            expect(follow.getAttribute('aria-pressed')).toBe('true');
            record(logger, 'live-latest');
            expect(target.querySelector('.pager').textContent).toContain('3 / 3');
            expect(list.textContent).toContain('live-latest');
            expect(target.querySelector('[data-control="new-logs"]').hidden).toBe(true);
        }
        finally { dispose(); }
    });

    it('stops following after manual paging and shows a new-log badge that jumps to latest', () => {
        const logger = runtime();
        for (let index = 2; index <= 150; index += 1)
            record(logger, `event-${index}`);
        const { target, dispose } = mount(logger);
        try {
            const list = target.querySelector('.log-list');
            expect(target.querySelector('.pager').textContent).toContain('2 / 2');
            expect(list.textContent).toContain('event-150');
            button(target, '上一页').click();
            expect(target.querySelector('.pager').textContent).toContain('1 / 2');
            const follow = target.querySelector('[data-control="follow-latest"]');
            expect(follow.getAttribute('aria-pressed')).toBe('false');
            record(logger, 'new-while-away');
            expect(target.querySelector('.pager').textContent).toContain('1 / 2');
            expect(list.textContent).not.toContain('new-while-away');
            const badge = target.querySelector('[data-control="new-logs"]');
            expect(badge.hidden).toBe(false);
            expect(badge.textContent).toContain('1 条新日志');
            badge.click();
            expect(target.querySelector('.pager').textContent).toContain('2 / 2');
            expect(list.textContent).toContain('new-while-away');
            expect(badge.hidden).toBe(true);
            expect(follow.getAttribute('aria-pressed')).toBe('true');
            button(target, '上一页').click();
            record(logger, 'second-new');
            expect(badge.textContent).toContain('1 条新日志');
            follow.click();
            expect(follow.getAttribute('aria-pressed')).toBe('true');
            expect(list.textContent).toContain('second-new');
            expect(badge.hidden).toBe(true);
        }
        finally { dispose(); }
    });

    it('freezes the list while paused, explains that new events are still recorded, and resumes at latest', () => {
        const logger = runtime();
        for (let index = 2; index <= 150; index += 1)
            record(logger, `event-${index}`);
        const { target, dispose } = mount(logger);
        try {
            const note = target.querySelector('.log-pause-note');
            expect(note.hidden).toBe(true);
            target.querySelector('[data-control="pause"]').click();
            expect(note.hidden).toBe(false);
            expect(note.textContent).toContain('新日志仍会记录');
            expect(button(target, '继续实时更新')).not.toBeNull();
            record(logger, 'recorded-while-paused');
            expect(target.querySelector('.log-list').textContent).not.toContain('recorded-while-paused');
            expect(target.querySelector('[data-control="new-logs"]').hidden).toBe(true);
            button(target, '继续实时更新').click();
            expect(note.hidden).toBe(true);
            expect(target.querySelector('.log-list').textContent).toContain('recorded-while-paused');
            expect(target.querySelector('.pager').textContent).toContain('2 / 2');
        }
        finally { dispose(); }
    });

    it('updates the page count without discarding focus on an available page button', () => {
        const logger = runtime();
        for (let index = 2; index <= 200; index += 1)
            record(logger, `event-${index}`);
        const { target, dispose } = mount(logger);
        const previous = button(target, '上一页');
        previous.focus();
        expect(target.querySelector('.pager').textContent).toContain('2 / 2');
        record(logger, 'third-page');
        expect(target.querySelector('.pager').textContent).toContain('3 / 3');
        expect(document.activeElement).toBe(previous);
        previous.click();
        expect(target.querySelector('.pager').textContent).toContain('2 / 3');
        expect(target.querySelector('.log-list').textContent).toContain('event-200');
        previous.click();
        expect(target.querySelector('.pager').textContent).toContain('1 / 3');
        const next = button(target, '下一页');
        next.click();
        next.click();
        expect(target.querySelector('.pager').textContent).toContain('3 / 3');
        expect(target.querySelector('.log-list').textContent).toContain('third-page');
        expect(next.disabled).toBe(true);
        dispose();
    });
});

describe('developer log sections', () => {
    it('opens in the log view and keeps session settings in a separate panel', () => {
        const logger = runtime();
        const { target, dispose } = mount(logger);
        const viewTab = target.querySelector('[data-control="tab-view"]');
        const settingsTab = target.querySelector('[data-control="tab-settings"]');
        expect(viewTab).not.toBeNull();
        expect(settingsTab).not.toBeNull();
        expect(viewTab.classList.contains('active')).toBe(true);
        const list = target.querySelector('.log-list');
        const privacy = target.querySelector('[data-control="privacy"]');
        expect(list.closest('[hidden]')).toBeNull();
        expect(privacy.closest('[hidden]')).not.toBeNull();

        settingsTab.click();
        expect(settingsTab.classList.contains('active')).toBe(true);
        expect(viewTab.classList.contains('active')).toBe(false);
        expect(privacy.closest('[hidden]')).toBeNull();
        expect(list.closest('[hidden]')).not.toBeNull();
        expect(button(target, '清空日志').closest('[hidden]')).toBeNull();

        viewTab.click();
        expect(viewTab.classList.contains('active')).toBe(true);
        expect(list.closest('[hidden]')).toBeNull();
        expect(privacy.closest('[hidden]')).not.toBeNull();
        dispose();
    });

    it('keeps unsaved settings and the live viewer state while switching sections', () => {
        const logger = runtime();
        const { target, dispose } = mount(logger);
        button(target, '日志查看').click();
        const search = target.querySelector('input[type="search"]');
        search.value = 'sample';
        search.dispatchEvent(new Event('input'));
        button(target, '会话与设置').click();
        const max = target.querySelector('input[type="number"]');
        max.value = '42';
        max.dispatchEvent(new Event('input'));
        record(logger, 'sample-live');
        record(logger, 'live-in-settings');
        expect(max.value).toBe('42');
        expect(target.querySelector('.log-list').textContent).toContain('sample-live');
        expect(target.querySelector('.log-list').textContent).not.toContain('live-in-settings');
        button(target, '日志查看').click();
        expect(target.querySelector('input[type="search"]').value).toBe('sample');
        expect(target.querySelector('.log-list').textContent).toContain('sample-live');
        expect(target.querySelector('.log-list').textContent).not.toContain('live-in-settings');
        dispose();
    });
});

describe('developer log actions', () => {
    it('clears logs after confirmation and loads the replacement session', async () => {
        const logger = runtime();
        logger.clearLogs.mockImplementation(async () => {
            const replacement = { ...logger.state.sessions[0], id: 'session-2', startedAt: '2026-08-14T00:01:00.000Z', eventCount: 1 };
            logger.state.sessions = [replacement];
            logger.state.currentSessionId = replacement.id;
            logger.state.currentEntries = [{ ...logger.state.currentEntries[0], event: 'replacement-event' }];
        });
        const { target, dispose } = mount(logger);
        try {
            button(target, '会话与设置').click();
            button(target, '清空日志').click();
            button(document.querySelector('dialog[open]'), '确认清空').click();
            await vi.waitFor(() => expect(target.querySelector('.log-list').textContent).toContain('replacement-event'));
            expect(logger.clearLogs).toHaveBeenCalledOnce();
            expect(target.querySelector('[data-control="session-filter"]').value).toBe('session-2');
            expect(target.querySelector('.log-list').textContent).not.toContain('sample');
        }
        finally { dispose(); }
    });

    it('saves edited log settings and applies the saved draft', async () => {
        const logger = runtime();
        logger.saveSettings.mockImplementation(async settings => { logger.state.settings = { ...settings }; });
        const { target, dispose } = mount(logger);
        try {
            button(target, '会话与设置').click();
            const privacy = target.querySelector('[data-control="privacy"]');
            privacy.value = 'full';
            privacy.dispatchEvent(new Event('change'));
            const max = target.querySelector('input[type="number"]');
            max.value = '42';
            max.dispatchEvent(new Event('input'));
            button(target, '保存设置').click();
            await vi.waitFor(() => expect(logger.saveSettings).toHaveBeenCalledWith(expect.objectContaining({
                privacyMode: 'full', minimumLevel: 'debug', consoleLevel: 'off', maxBytes: 42 * 1024 * 1024,
            })));
            await vi.waitFor(() => expect(target.textContent).toContain('日志设置已保存'));
            expect(privacy.value).toBe('full');
            expect(max.value).toBe('42');
        }
        finally { dispose(); }
    });

    it('keeps the edited draft when saving log settings fails', async () => {
        const logger = runtime();
        logger.saveSettings.mockRejectedValueOnce(new Error('settings write failed'));
        const { target, dispose } = mount(logger);
        try {
            button(target, '会话与设置').click();
            const privacy = target.querySelector('[data-control="privacy"]');
            privacy.value = 'full';
            privacy.dispatchEvent(new Event('change'));
            const max = target.querySelector('input[type="number"]');
            max.value = '42';
            max.dispatchEvent(new Event('input'));
            button(target, '保存设置').click();
            await vi.waitFor(() => expect(target.textContent).toContain('settings write failed'));
            expect(privacy.value).toBe('full');
            expect(max.value).toBe('42');
            expect(logger.state.settings.maxBytes).toBe(20 * 1024 * 1024);
        }
        finally { dispose(); }
    });

    it('resets log settings and reapplies defaults', async () => {
        const logger = runtime();
        logger.state.settings = { privacyMode: 'full', minimumLevel: 'warn', consoleLevel: 'error', maxBytes: 42 * 1024 * 1024 };
        logger.resetSettings.mockImplementation(async () => {
            logger.state.settings = { privacyMode: 'redacted', minimumLevel: 'debug', consoleLevel: 'off', maxBytes: 20 * 1024 * 1024 };
        });
        const { target, dispose } = mount(logger);
        try {
            button(target, '会话与设置').click();
            button(target, '重置设置').click();
            await vi.waitFor(() => expect(logger.resetSettings).toHaveBeenCalledOnce());
            await vi.waitFor(() => expect(target.textContent).toContain('日志设置已重置'));
            expect(target.querySelector('[data-control="privacy"]').value).toBe('redacted');
            expect(target.querySelector('input[type="number"]').value).toBe('20');
        }
        finally { dispose(); }
    });

    it('requires confirmation to clear logs and keeps an actionable error free of raw host details', async () => {
        const logger = runtime();
        logger.clearLogs.mockRejectedValueOnce(new Error('private-storage-detail'));
        const { target, dispose } = mount(logger);
        try {
            button(target, '会话与设置').click();
            button(target, '清空日志').click();
            button(document.querySelector('dialog[open]'), '取消').click();
            expect(logger.clearLogs).not.toHaveBeenCalled();
            button(target, '清空日志').click();
            button(document.querySelector('dialog[open]'), '确认清空').click();
            await vi.waitFor(() => expect(target.textContent).toContain('清空日志未完成，请检查日志存储后重试'));
            expect(logger.clearLogs).toHaveBeenCalledOnce();
            expect(target.textContent).not.toContain('private-storage-detail');
            expect(target.querySelector('.log-list').textContent).toContain('sample');
        }
        finally { dispose(); }
    });

    it('marks omissions by session, and confirms only when the export range includes an affected session', async () => {
        const logger = runtime();
        const [live] = logger.state.sessions;
        const [sample] = logger.state.currentEntries;
        const closed = { ...live, endedAt: '2026-08-14T00:00:02.000Z' };
        logger.state.sessions.unshift({ ...closed, id: 'private-affected', eventCount: 4 }, { ...closed, id: 'private-healthy' });
        const delayed = Promise.withResolvers();
        logger.loadSession.mockImplementation(async id => id === 'private-affected' ? delayed.promise : {
            events: [{ ...sample, event: 'healthy-history' }], unreadableChunks: [],
        });
        const writeText = vi.fn(async () => undefined);
        Object.defineProperty(navigator, 'clipboard', { configurable: true, value: { writeText } });
        const { target, exportFile, dispose } = mount(logger);
        const select = target.querySelector('[data-control="session-filter"]');
        const choose = id => { select.value = id; select.dispatchEvent(new Event('change')); };
        const list = target.querySelector('.log-list');
        try {
            choose('');
            await vi.waitFor(() => expect(list.textContent).toContain('healthy-history'));
            button(target, '导出文件').click();
            await vi.waitFor(() => expect(target.textContent).toContain('正在读取历史会话，请稍后再试'));
            expect(exportFile).not.toHaveBeenCalled();
            delayed.resolve({ events: [{ ...sample, event: 'readable-from-affected' }], unreadableChunks: [{
                chunkIndex: 1, chunkSequence: 5, firstSequence: 8, lastSequence: 10, eventCount: 3, code: 'STORE_BLOB_NOT_FOUND',
            }] });
            await vi.waitFor(() => expect(list.textContent).toContain('readable-from-affected'));
            expect(list.textContent).toContain('healthy-history');
            expect(target.textContent).toContain('会话 #1：1 个分块不可读');
            expect(target.textContent).toContain('分块 #5：事件 8–10（索引预计 3 条），存储中不存在');
            expect(target.textContent).not.toContain('private-affected');

            const search = target.querySelector('input[type="search"]');
            search.value = 'healthy-history';
            search.dispatchEvent(new Event('input'));
            button(target, '复制到剪贴板').click();
            const confirmation = document.querySelector('dialog[open]');
            expect(confirmation.textContent).toContain('会话 #1：1 个分块不可读');
            expect(confirmation.textContent).toContain('仅输出当前筛选匹配的 1 条可读事件');
            expect(confirmation.textContent).toContain('会话 #1 · 分块 #5：事件 8–10（索引预计 3 条），存储中不存在');
            button(confirmation, '取消').click();
            expect(writeText).not.toHaveBeenCalled();
            button(target, '导出文件').click();
            button(document.querySelector('dialog[open]'), '继续').click();
            await vi.waitFor(() => expect(exportFile).toHaveBeenCalledOnce());
            expect(logger.exportEntries).toHaveBeenCalledWith([{ sessionId: 'private-healthy', event: expect.objectContaining({ event: 'healthy-history' }) }], 'log');

            choose('private-healthy');
            await vi.waitFor(() => expect(list.textContent).toContain('healthy-history'));
            expect(target.textContent).not.toContain('分块不可读');
            button(target, '复制到剪贴板').click();
            expect(document.querySelector('dialog[open]')).toBeNull();
            await vi.waitFor(() => expect(writeText).toHaveBeenCalledOnce());
        }
        finally {
            dispose();
        }
    });
    it('offers the stopped memory tail for export before the disk prefix finishes loading', async () => {
        const logger = runtime();
        const { target, exportFile, dispose } = mount(logger);
        try {
            const id = logger.state.currentSessionId;
            record(logger, 'after-persistence-failed');
            const tail = logger.state.currentEntries.slice(1);
            const read = Promise.withResolvers();
            logger.loadSession.mockReturnValueOnce(read.promise);
            logger.state.sessions[0] = { ...logger.state.sessions[0], interrupted: true, endedAt: '2026-08-14T00:00:02.000Z' };
            logger.state.stoppedMemorySession = { id, entries: tail };
            logger.state.currentSessionId = null;
            logger.state.currentEntries = [];
            logger.notify();

            expect(target.querySelector('.log-list').textContent).toContain('after-persistence-failed');
            expect(target.textContent).toContain('当前可读 1 / 共记录 2 条');
            button(target, '导出文件').click();
            const dialog = document.querySelector('dialog[open]');
            expect(dialog.textContent).toContain('共记录 2 条，当前可读 1 条');
            button(dialog, '取消').click();
            await vi.waitFor(() => expect(button(target, '导出文件').disabled).toBe(false));
            expect(exportFile).not.toHaveBeenCalled();
            button(target, '导出文件').click();
            button(document.querySelector('dialog[open]'), '继续').click();
            await vi.waitFor(() => expect(exportFile).toHaveBeenCalledOnce());
            expect(logger.exportEntries).toHaveBeenCalledWith([{ sessionId: id, event: tail[0] }], 'log');
            read.resolve({ events: [{ ...tail[0], sequence: 1, event: 'stored-prefix' }, ...tail], unreadableChunks: [] });
            await vi.waitFor(() => expect(target.querySelector('.log-list').textContent).toContain('stored-prefix'));
            expect(target.textContent).toContain('当前可读 2 / 共记录 2 条');
        }
        finally {
            dispose();
        }
    });
    it('uses the host export instead of the browser save picker', async () => {
        const logger = runtime();
        const picker = vi.fn(() => { throw new DOMException('unsupported', 'AbortError'); });
        Object.defineProperty(window, 'showSaveFilePicker', { configurable: true, value: picker });
        const { target, exportFile, dispose } = mount(logger);
        const exportButton = button(target, '导出文件');
        const firstRow = [...target.querySelectorAll('button')].find(node => node.textContent.includes('sample'));
        expect(exportButton.compareDocumentPosition(firstRow) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
        button(target, '导出文件').click();
        await vi.waitFor(() => expect(exportFile).toHaveBeenCalledOnce());
        expect(picker).not.toHaveBeenCalled();
        expect(logger.exportEntries).toHaveBeenCalledWith([
            expect.objectContaining({ sessionId: 'session-1', event: expect.objectContaining({ featureId: 'chat-cleaner' }) }),
        ], 'log');
        expect(exportFile).toHaveBeenCalledWith('one log line\n', expect.stringMatching(/^tt-toolkit-logs-.*\.log$/), 'text/plain;charset=utf-8');
        await vi.waitFor(() => expect(target.textContent).toContain('已发起下载'));
        expect(target.textContent).not.toContain('导出成功');
        dispose();
    });

    it('does not report success or allow duplicate exports before native saving finishes', async () => {
        let finish;
        const exporter = vi.fn(() => new Promise(resolve => { finish = resolve; }));
        const { target, dispose } = mount(runtime(), exporter);
        button(target, '导出文件').click();
        await vi.waitFor(() => expect(exporter).toHaveBeenCalledOnce());
        expect(button(target, '导出文件').disabled).toBe(true);
        button(target, '导出文件').click();
        expect(exporter).toHaveBeenCalledOnce();
        expect(target.textContent).not.toContain('导出成功');
        finish({ status: 'saved', mode: 'mobile-native', message: '导出成功，文件已保存到系统公共下载目录。' });
        await vi.waitFor(() => expect(target.textContent).toContain('导出成功'));
        const reenabled = [...target.querySelectorAll('button')].find(node => node.textContent.startsWith('导出文件'));
        expect(reenabled.disabled).toBe(false);
        dispose();
    });

    it('records explicit host cancellation without marking the action completed', async () => {
        const exporter = vi.fn(async () => ({ status: 'cancelled', mode: 'android-document-picker', message: '已取消导出。' }));
        const { target, log, dispose } = mount(runtime(), exporter);
        button(target, '导出文件').click();
        await vi.waitFor(() => expect(target.textContent).toContain('已取消导出'));
        expect(log.info).toHaveBeenCalledWith('export.file_completed', { data: expect.objectContaining({ outcome: 'cancelled' }) });
        expect(log.warn).not.toHaveBeenCalled();
        dispose();
    });

    it('keeps the clipboard fallback inside the workbench document and restores focus', async () => {
        const frame = document.createElement('iframe');
        document.body.append(frame);
        const frameDocument = frame.contentDocument;
        const frameWindow = frame.contentWindow;
        const target = frameDocument.createElement('div');
        frameDocument.body.append(target);
        const focused = frameDocument.createElement('button');
        focused.textContent = '焦点目标';
        target.append(focused);
        focused.focus();
        const clipboardDescriptor = Object.getOwnPropertyDescriptor(navigator, 'clipboard');
        const frameClipboardDescriptor = Object.getOwnPropertyDescriptor(frameWindow.navigator, 'clipboard');
        Object.defineProperty(navigator, 'clipboard', { configurable: true, value: { writeText: vi.fn(async () => { throw new Error('clipboard denied'); }) } });
        Object.defineProperty(frameWindow.navigator, 'clipboard', { configurable: true, value: { writeText: vi.fn(async () => { throw new Error('clipboard denied'); }) } });
        let activeDuringCopy = null;
        const execCommand = vi.fn(() => {
            activeDuringCopy = frameDocument.activeElement;
            return activeDuringCopy?.tagName === 'TEXTAREA';
        });
        Object.defineProperty(frameDocument, 'execCommand', { configurable: true, value: execCommand });
        try {
            await copyText(target, 'payload-text');
            expect(execCommand).toHaveBeenCalledWith('copy');
            expect(activeDuringCopy).not.toBeNull();
            expect(activeDuringCopy.tagName).toBe('TEXTAREA');
            expect(activeDuringCopy.ownerDocument).toBe(frameDocument);
            expect(frameDocument.querySelector('textarea')).toBeNull();
            expect(document.querySelector('textarea')).toBeNull();
            expect(frameDocument.activeElement).toBe(focused);
        }
        finally {
            if (clipboardDescriptor)
                Object.defineProperty(navigator, 'clipboard', clipboardDescriptor);
            else
                delete navigator.clipboard;
            if (frameClipboardDescriptor)
                Object.defineProperty(frameWindow.navigator, 'clipboard', frameClipboardDescriptor);
            else
                delete frameWindow.navigator.clipboard;
        }
    });

    it('copies the selected session through the top-level clipboard', async () => {
        const logger = runtime();
        const { target, dispose } = mount(logger);
        const writeText = vi.fn(async () => undefined);
        Object.defineProperty(navigator, 'clipboard', { configurable: true, value: { writeText } });
        button(target, '复制到剪贴板').click();
        await vi.waitFor(() => expect(writeText).toHaveBeenCalledWith('one log line\n'));
        expect(logger.exportEntries).toHaveBeenCalledWith([
            expect.objectContaining({ sessionId: 'session-1' }),
        ], 'log');
        await vi.waitFor(() => expect(target.textContent).toContain('复制成功'));
        dispose();
    });

    it('filters the visible and exported events by feature', async () => {
        const logger = runtime();
        logger.state.currentEntries.push({
            sequence: 2, timestamp: '2026-08-14T00:00:02.000Z', level: 'info',
            featureId: 'system', source: 'host', event: 'chat.saved', data: { count: 1 },
        });
        const { target, dispose } = mount(logger);
        const writeText = vi.fn(async () => undefined);
        Object.defineProperty(navigator, 'clipboard', { configurable: true, value: { writeText } });
        const feature = target.querySelector('[data-control="feature-filter"]');
        feature.value = 'system';
        feature.dispatchEvent(new Event('change'));
        expect(target.textContent).toContain('chat.saved');
        expect(target.textContent).not.toContain('sample');
        button(target, '复制到剪贴板').click();
        await vi.waitFor(() => expect(logger.exportEntries).toHaveBeenCalled());
        expect(logger.exportEntries.mock.calls.at(-1)[0]).toEqual([
            expect.objectContaining({ event: expect.objectContaining({ featureId: 'system' }) }),
        ]);
        dispose();
    });

    it('asks before leaving only after the log settings were edited', async () => {
        const logger = runtime();
        let guard = null;
        const target = document.createElement('div');
        document.body.append(target);
        const dispose = mountDeveloperLogsPage(target, {
            runtime: logger, exportFile: vi.fn(), log: { info: vi.fn(), warn: vi.fn() },
            enabled: true, setEnabled: vi.fn(), featureCatalog: [],
            setLeaveGuard: value => { guard = value; },
        });
        await expect(guard()).resolves.toBe(true);

        button(target, '会话与设置').click();
        const max = target.querySelector('input[type="number"]');
        max.value = '42';
        max.dispatchEvent(new Event('input'));
        const asking = guard();
        await vi.waitFor(() => expect(document.querySelector('dialog[open]')).not.toBeNull());
        expect(document.querySelector('dialog').textContent).toContain('容量上限');
        [...document.querySelectorAll('dialog button')].find(node => node.textContent === '取消').click();
        await expect(asking).resolves.toBe(false);
        dispose();
    });
});
