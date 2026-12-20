import { logFileExportFailure } from '../../kernel/file-export.js';
import { confirmPartialLogs, copyRecords, exportFilename } from './log-export.js';
import { collectPagedExport } from './log-export-data.js';

export function createLogExportActions({ target, runtime, props, log, view, setActionNotice, selectedSessions, entries, matchesEvent, history, isDisposed, renderNotices }) {
    const reportFailure = (event, operation, error) => {
        logFileExportFailure(log, event, operation, error, 'developer-logs/DeveloperLogsPage.js');
    };
    function snapshotTails() {
        const tails = new Map();
        const { currentSessionId, stoppedMemorySession } = runtime.state;
        for (const session of selectedSessions()) {
            if (session.id === currentSessionId)
                tails.set(session.id, view.paused ? [] : runtime.state.currentEntries.slice());
            else if (session.id === stoppedMemorySession?.id)
                tails.set(session.id, stoppedMemorySession.entries.slice());
            else
                tails.set(session.id, []);
        }
        const frozen = view.paused && view.selectedSession === currentSessionId && currentSessionId
            ? { id: currentSessionId, events: view.pausedEntries.slice() }
            : null;
        return { tails, frozen };
    }
    async function withExportRecords(action) {
        const sessions = selectedSessions();
        if (sessions.some(history.pending)) {
            setActionNotice({ kind: 'neutral', text: '正在读取历史会话，请稍后再试。' });
            return;
        }
        let matches;
        let readable = null;
        let issues = history.issues(sessions);
        if (history.paged) {
            const { tails, frozen } = snapshotTails();
            const collected = await collectPagedExport({
                runtime, history, sessions, tails, frozen, match: matchesEvent,
                onProgress(done, total) {
                    setActionNotice({ kind: 'progress', text: `正在读取历史会话（${done}/${total}）…` });
                    renderNotices();
                },
            });
            matches = collected.matches;
            readable = collected.readableBySession;
            issues = collected.issues;
        }
        else {
            const records = entries();
            matches = records.filter(({ event }) => matchesEvent(event));
            readable = records;
        }
        const confirmation = confirmPartialLogs(target.ownerDocument, runtime.state, sessions, readable, issues, matches.length);
        if (confirmation && (!await confirmation || isDisposed())) {
            setActionNotice(null);
            return;
        }
        const available = new Set(runtime.state.sessions.map(session => session.id));
        if (sessions.some(session => !available.has(session.id))) {
            setActionNotice({ kind: 'error', text: '输出范围内的会话已变化，请重新选择后再试。' });
            return;
        }
        await action(matches);
    }
    async function exportDownload(records, format, actionId) {
        log?.info?.('export.file_started', { data: {
            operation: 'export.file', stage: 'export.serialize', format, recordCount: records.length,
            sourceLocation: 'developer-logs/DeveloperLogsPage.js', outcome: 'pending',
        } });
        let text;
        try {
            text = runtime.exportEntries(records, format);
        }
        catch (error) {
            reportFailure('export.serialize_failed', 'export.serialize', error);
            throw error;
        }
        try {
            const result = await props.exportFile(text, exportFilename(format), format === 'json' ? 'application/json' : 'text/plain;charset=utf-8');
            log?.info?.('export.file_completed', { data: {
                operation: 'export.file', stage: 'export.result', format, recordCount: records.length,
                mode: result.mode, outcome: result.status, sourceLocation: 'developer-logs/DeveloperLogsPage.js',
            } });
            setActionNotice({ kind: result.status === 'saved' ? 'success' : 'neutral', text: result.message });
            if (result.status !== 'cancelled')
                view.completedAction = actionId;
        }
        catch (error) {
            reportFailure('export.file_failed', 'export.file', error);
            throw error;
        }
    }
    async function exportCopy(records, format, actionId) {
        await copyRecords(target, runtime, records, format, reportFailure);
        setActionNotice({ kind: 'success', text: `复制成功：${format.toUpperCase()} 日志已写入剪贴板。` });
        view.completedAction = actionId;
    }
    function completedLabel(actionId, label) {
        return view.completedAction === actionId ? `${label} ✓` : label;
    }
    return { reportFailure, withExportRecords, exportDownload, exportCopy, completedLabel };
}
