import { confirmDanger } from '../../ui/confirm.js';
import { sessionLabel } from './log-history.js';

function documentContext(target) {
    const ownerDocument = target.ownerDocument;
    const ownerWindow = ownerDocument.defaultView;
    try {
        if (ownerWindow?.top?.document)
            return { document: ownerWindow.top.document, window: ownerWindow.top };
    }
    catch {
        // Cross-origin embedding is not expected, but the iframe document remains usable.
    }
    return { document: ownerDocument, window: ownerWindow ?? globalThis };
}

export function exportFilename(extension) {
    return `tt-toolkit-logs-${new Date().toISOString().replaceAll(':', '-')}.${extension}`;
}

export async function copyText(target, text) {
    const ownerDocument = target.ownerDocument;
    const context = documentContext(target);
    let clipboardError = null;
    try {
        if (context.window.navigator?.clipboard?.writeText) {
            await context.window.navigator.clipboard.writeText(text);
            return;
        }
    }
    catch (error) {
        clipboardError = error;
    }
    const previousFocus = ownerDocument.activeElement;
    const selection = previousFocus && typeof previousFocus.selectionStart === 'number'
        ? [previousFocus.selectionStart, previousFocus.selectionEnd, previousFocus.selectionDirection] : null;
    const textarea = ownerDocument.createElement('textarea');
    textarea.value = text;
    textarea.readOnly = true;
    textarea.style.cssText = 'position:fixed;left:-9999px;top:0;opacity:0;';
    (ownerDocument.body ?? ownerDocument.documentElement).append(textarea);
    let copied = false;
    try {
        textarea.focus();
        textarea.select();
        copied = ownerDocument.execCommand?.('copy') === true;
    }
    finally {
        // 回退文本框留在工作台文档内，并在结束后把焦点与选区还给原控件。
        textarea.remove();
        if (previousFocus && previousFocus !== ownerDocument.body && typeof previousFocus.focus === 'function') {
            try {
                previousFocus.focus();
                if (selection)
                    previousFocus.setSelectionRange(selection[0], selection[1], selection[2]);
            }
            catch {
                // Focus restoration is best-effort in embedded WebViews.
            }
        }
    }
    if (!copied)
        throw clipboardError ?? new Error('当前 WebView 不允许访问剪贴板');
}

export async function copyRecords(target, runtime, records, format, reportFailure) {
    let text;
    try {
        text = runtime.exportEntries(records, format);
    }
    catch (error) {
        reportFailure('export.serialize_failed', 'export.serialize', error);
        throw error;
    }
    try {
        await copyText(target, text);
    }
    catch (error) {
        reportFailure('export.copy_failed', 'export.copy', error);
        throw error;
    }
}

export function isMemorySession(state, session) {
    return session?.interrupted && (session.id === state.currentSessionId || session.id === state.stoppedMemorySession?.id);
}

export function confirmPartialLogs(document, state, sessions, readableSource, issues, matchCount) {
    const warnings = issues.map(({ heading }) => heading);
    const readableFor = sessionId => {
        if (typeof readableSource?.get === 'function')
            return readableSource.get(sessionId) ?? 0;
        if (Array.isArray(readableSource))
            return readableSource.filter(item => item.sessionId === sessionId).length;
        return 0;
    };
    for (const session of sessions) {
        const readable = readableFor(session.id);
        if (readable >= session.eventCount)
            continue;
        const label = sessionLabel(state.sessions.indexOf(session));
        if (isMemorySession(state, session))
            warnings.push(`${label}（中断）：共记录 ${session.eventCount} 条，当前可读 ${readable} 条。持久化已暂停，部分事件可能已超出容量上限或尚未读回。`);
        else if (session.droppedBytes > 0 || (session.id === state.currentSessionId && (state.currentTrimmedEvents ?? 0) > 0)
            || typeof readableSource?.get === 'function')
            warnings.push(`${label}：共记录 ${session.eventCount} 条，当前可读 ${readable} 条。较早事件可能已因内存或容量裁剪、尚未加载或分块不可读而缺失。`);
    }
    if (!warnings.length)
        return null;
    return confirmDanger(document, {
        title: '只输出可读日志？',
        message: `${warnings.join(' ')} 缺失内容无法判断是否匹配筛选条件。继续仅输出当前筛选匹配的 ${matchCount} 条可读事件。`,
        details: issues.flatMap(({ label, details }) => details.map(text => `${label} · ${text}`)),
        confirmLabel: '继续', confirmClass: 'primary',
    });
}
