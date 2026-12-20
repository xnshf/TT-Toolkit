import { afterEach, describe, expect, it, vi } from 'vitest';
import { mountDeveloperLogsPage } from '../src/features/developer-logs/DeveloperLogsPage.js';

function button(target, text) {
    return [...target.querySelectorAll('button')].find(item => item.textContent === text);
}

function hostEvent(overrides = {}) {
    return {
        sequence: 2,
        timestamp: '2026-08-14T00:00:02.000Z',
        level: 'error',
        featureId: 'system',
        source: 'host-frontend',
        event: 'host.frontend_log',
        data: { hostEntryId: 1, hostTimestampMs: 100, hostLevel: 'error', messagePresent: true },
        privacyMode: 'redacted',
        truncated: false,
        ...overrides,
    };
}

function runtime(overrides = {}) {
    const session = {
        id: 'session-1', startedAt: '2026-08-14T00:00:00.000Z', endedAt: null,
        interrupted: false, privacyMode: 'redacted', eventCount: 1, bytes: 20,
        droppedBytes: 0, chunks: [],
    };
    return {
        state: {
            settings: { privacyMode: 'redacted', minimumLevel: 'debug', consoleLevel: 'off', maxBytes: 20 * 1024 * 1024 },
            currentSessionId: session.id,
            sessions: [session],
            currentEntries: [],
            configurationError: '', persistenceError: '', legacyLogsDetected: false,
            hostFrontendStatus: { phase: 'idle', code: '', message: '', importedCount: 0 },
            ...overrides.state,
        },
        subscribe: vi.fn(() => () => undefined),
        loadSession: vi.fn(async () => []),
        refreshHostConsoleCaptureStatus: vi.fn(async () => undefined),
        exportEntries: vi.fn((_entries, format) => format === 'json' ? '{"ok":true}' : 'one log line\n'),
        resetSettings: vi.fn(), saveSettings: vi.fn(), clearLogs: vi.fn(),
    };
}

function mount(options) {
    const target = document.createElement('div');
    document.body.append(target);
    const log = { info: vi.fn(), warn: vi.fn() };
    const exportFile = options.exportFile ?? vi.fn(async () => ({ status: 'saved', mode: 'mobile-native', message: '导出成功。' }));
    mountDeveloperLogsPage(target, {
        runtime: options.runtime,
        exportFile,
        enabled: options.enabled ?? true,
        setEnabled: options.setEnabled ?? vi.fn(),
        log,
        featureCatalog: [{ id: 'chat-cleaner', label: '聊天清洗' }],
    });
    return { target, log, exportFile };
}

afterEach(() => {
    vi.restoreAllMocks();
    document.body.replaceChildren();
});

describe('developer log host stream UI', () => {
    it('marks host records as 系统 / host-frontend and expands redacted entries with the privacy notice', () => {
        const logger = runtime();
        logger.state.currentEntries.push(hostEvent());
        const { target } = mount({ runtime: logger });
        expect(target.textContent).toContain('host.frontend_log');
        const row = [...target.querySelectorAll('button')].find(item => item.textContent.includes('host.frontend_log'));
        expect(row.textContent).toContain('系统');
        expect(row.textContent).toContain('host-frontend');
        row.click();
        expect(target.textContent).toContain('消息因隐私模式未保存');
        expect(target.textContent).not.toContain('message-1');
    });

    it('shows message and target for full-mode host entries', () => {
        const logger = runtime();
        logger.state.currentEntries.push(hostEvent({
            privacyMode: 'full',
            sensitive: { message: 'host body text', target: 'main' },
        }));
        const { target } = mount({ runtime: logger });
        const row = [...target.querySelectorAll('button')].find(item => item.textContent.includes('host.frontend_log'));
        row.click();
        expect(target.textContent).toContain('host body text');
        expect(target.textContent).toContain('来源：main');
    });

    it('lists host-frontend as a filterable source', () => {
        const logger = runtime();
        logger.state.currentEntries.push(hostEvent());
        const { target } = mount({ runtime: logger });
        const source = target.querySelector('[data-control="source-filter"]');
        expect([...source.options].map(option => option.value)).toContain('host-frontend');
        source.value = 'host-frontend';
        source.dispatchEvent(new Event('change'));
        expect(target.textContent).toContain('host.frontend_log');
        expect(target.textContent).not.toContain('没有匹配的日志');
    });

    it('shows upgrade guidance and a re-probe action for a missing host ABI', async () => {
        const logger = runtime({ state: { hostFrontendStatus: { phase: 'unavailable', code: 'HOST_FRONTEND_LOGS_MISSING', message: '缺少必需方法', importedCount: 0 } } });
        const setEnabled = vi.fn(async () => undefined);
        const { target } = mount({ runtime: logger, setEnabled });
        expect(target.textContent).toContain('宿主前端日志 ABI 不可用');
        expect(target.textContent).toContain('缺少必需方法');
        expect(target.textContent).toContain('升级或更换 TauriTavern 构建');
        expect(target.textContent).toContain('重载宿主不会恢复');
        expect(target.textContent).toContain('暂无匹配的日志');
        expect(target.textContent).not.toContain('没有匹配的日志');
        const retry = button(target, '重新探测');
        expect(retry).not.toBeNull();
        retry.click();
        await vi.waitFor(() => expect(setEnabled).toHaveBeenCalledWith(true));
    });

    it('shows a host contract failure with its code and retry action', () => {
        const logger = runtime({ state: { hostFrontendStatus: { phase: 'unavailable', code: 'HOST_FRONTEND_LOG_LIST_INVALID', message: '尾部不是数组', importedCount: 0 } } });
        const { target } = mount({ runtime: logger });
        expect(target.textContent).toContain('宿主前端日志契约失败');
        expect(target.textContent).toContain('HOST_FRONTEND_LOG_LIST_INVALID');
        expect(target.textContent).toContain('尾部不是数组');
        expect(target.textContent).not.toContain('升级或更换 TauriTavern 构建');
        expect(button(target, '重新探测')).not.toBeNull();
    });

    it('shows a runtime start failure separately from host ABI errors', async () => {
        const logger = runtime({ state: { hostFrontendStatus: { phase: 'start_failed', code: 'LOG_START_FAILED', message: 'disk full', importedCount: 0 } } });
        const setEnabled = vi.fn(async () => undefined);
        const { target } = mount({ runtime: logger, enabled: false, setEnabled });
        expect(target.textContent).toContain('日志启动失败');
        expect(target.textContent).toContain('disk full');
        expect(target.textContent).toContain('清空日志后重试');
        expect(target.textContent).not.toContain('宿主前端日志 ABI 不可用');
        const toggle = target.querySelector('[data-control="enabled"]');
        expect(toggle.checked).toBe(false);
        button(target, '重新探测').click();
        await vi.waitFor(() => expect(setEnabled).toHaveBeenCalledWith(true));
        await vi.waitFor(() => expect(toggle.checked).toBe(true));
    });

    it('keeps the retry action available when re-probing fails', async () => {
        const logger = runtime({ state: { hostFrontendStatus: { phase: 'unavailable', code: 'HOST_FRONTEND_LOG_SUBSCRIBE_FAILED', message: '订阅失败', importedCount: 0 } } });
        const setEnabled = vi.fn(async () => { throw new Error('still failing'); });
        const { target } = mount({ runtime: logger, setEnabled });
        const retry = button(target, '重新探测');
        expect(retry.disabled).toBe(false);
        retry.click();
        await vi.waitFor(() => expect(target.textContent).toContain('still failing'));
        expect(button(target, '重新探测').disabled).toBe(false);
    });

    it('shows a degraded host stream while Toolkit events remain visible', () => {
        const logger = runtime();
        logger.state.currentEntries.push({ sequence: 1, timestamp: '2026-08-14T00:00:01.000Z', level: 'info', featureId: 'system', source: 'logger', event: 'session.started', data: {}, privacyMode: 'redacted' });
        const { target } = mount({ runtime: logger, state: {} });
        logger.state.hostFrontendStatus = { phase: 'degraded', code: 'HOST_FRONTEND_LOG_ENTRY_INVALID', message: '宿主前端日志条目非法', importedCount: 0 };
        logger.subscribe.mock.calls[0][0](logger.state);
        expect(target.textContent).toContain('宿主日志流已停止');
        expect(target.textContent).toContain('session.started');
    });

    it('keeps persistence errors separate from host stream errors', () => {
        const logger = runtime({ state: { persistenceError: '日志持久化失败：disk full', hostFrontendStatus: { phase: 'degraded', code: '', message: '', importedCount: 0 } } });
        const { target } = mount({ runtime: logger });
        expect(target.textContent).toContain('日志持久化失败：disk full');
        expect(target.textContent).toContain('宿主日志流已停止');
    });

    it('opens the log viewer without refreshing the host console capture setting', async () => {
        const logger = runtime();
        const { target } = mount({ runtime: logger, enabled: false });
        await new Promise(resolve => setTimeout(resolve, 0)); // Let the mount's asynchronous loading finish.
        expect(logger.refreshHostConsoleCaptureStatus).not.toHaveBeenCalled();
        expect(target.textContent).toContain('宿主 console 捕获：请在宿主设置中查看');
        expect(target.textContent).not.toContain('宿主前端日志不可用');
    });

    it('logs host write failures at warn before displaying the notice', async () => {
        const logger = runtime();
        const exportFile = vi.fn(async () => { throw new Error('disk write error'); });
        const { target, log } = mount({ runtime: logger, exportFile });
        button(target, '导出文件')?.click();
        await vi.waitFor(() => expect(log.warn).toHaveBeenCalledOnce());
        expect(log.warn).toHaveBeenCalledWith('export.file_failed', { data: expect.objectContaining({ operation: 'export.file', outcome: 'not-confirmed' }) });
        expect(JSON.stringify(log.warn.mock.calls)).not.toContain('disk write error');
        await vi.waitFor(() => expect(target.textContent).toContain('disk write error'));
    });

    it('logs serialization failures as export.serialize_failed', async () => {
        const logger = runtime();
        logger.exportEntries = vi.fn(() => { throw new Error('serialize broken'); });
        const { target, log, exportFile } = mount({ runtime: logger });
        button(target, '导出文件')?.click();
        await vi.waitFor(() => expect(log.warn).toHaveBeenCalledOnce());
        expect(log.warn).toHaveBeenCalledWith('export.serialize_failed', { data: expect.objectContaining({ operation: 'export.serialize', sourceLocation: 'developer-logs/DeveloperLogsPage.js' }) });
        expect(exportFile).not.toHaveBeenCalled();
    });

    it('logs copy failures as export.copy_failed', async () => {
        const logger = runtime();
        Object.defineProperty(navigator, 'clipboard', { configurable: true, value: { writeText: vi.fn(async () => { throw new Error('clipboard denied'); }) } });
        const { target, log } = mount({ runtime: logger });
        button(target, '复制到剪贴板')?.click();
        await vi.waitFor(() => expect(log.warn).toHaveBeenCalledOnce());
        expect(log.warn).toHaveBeenCalledWith('export.copy_failed', { data: expect.objectContaining({ operation: 'export.copy' }) });
        await vi.waitFor(() => expect(target.textContent).toContain('clipboard denied'));
    });

    it('records an ambiguous AbortError instead of silently treating it as cancellation', async () => {
        const logger = runtime();
        const exportFile = vi.fn(async () => { throw new DOMException('host export aborted', 'AbortError'); });
        const { target, log } = mount({ runtime: logger, exportFile });
        button(target, '导出文件')?.click();
        await vi.waitFor(() => expect(log.warn).toHaveBeenCalledWith('export.file_failed', { data: expect.objectContaining({ kind: 'AbortError' }) }));
        expect(target.textContent).not.toContain('已取消导出');
        expect(logger.exportEntries).toHaveBeenCalledOnce();
    });

    it('exports host-frontend events through both JSON and LOG formats', async () => {
        const logger = runtime();
        logger.state.currentEntries.push(hostEvent());
        const { target, exportFile } = mount({ runtime: logger });
        const selectFormat = value => {
            const format = target.querySelector('[data-control="export-format"]');
            format.value = value;
            format.dispatchEvent(new Event('change'));
        };
        selectFormat('json');
        button(target, '导出文件')?.click();
        await vi.waitFor(() => expect(logger.exportEntries).toHaveBeenCalledTimes(1));
        expect(logger.exportEntries).toHaveBeenLastCalledWith([
            expect.objectContaining({ sessionId: 'session-1', event: expect.objectContaining({ source: 'host-frontend' }) }),
        ], 'json');
        await vi.waitFor(() => expect(target.textContent).toContain('导出成功'));
        selectFormat('log');
        button(target, '导出文件')?.click();
        await vi.waitFor(() => expect(logger.exportEntries).toHaveBeenCalledTimes(2));
        expect(logger.exportEntries).toHaveBeenLastCalledWith([
            expect.objectContaining({ sessionId: 'session-1', event: expect.objectContaining({ source: 'host-frontend' }) }),
        ], 'log');
        await vi.waitFor(() => expect(exportFile).toHaveBeenCalledTimes(2));
        expect(exportFile.mock.calls[0][2]).toBe('application/json');
        expect(exportFile.mock.calls[1][2]).toBe('text/plain;charset=utf-8');
    });
});
