import { actionButton, callout, featureHeader, featureTabs, h } from '../../ui/dom.js';
import { errorMessage } from '../../kernel/errors.js';
import { MIB } from '../../kernel/logging/schema.js';
import { confirmDanger } from '../../ui/confirm.js';
import { createNoticeController, noticeBanner } from '../../ui/notice.js';
import { unsavedChangesGuard } from '../../ui/leave-guard.js';
import { createLogList, PAGE_SIZE } from './log-list.js';
import { createLatestTracker } from './log-follow.js';
import { createLogToolbar } from './log-toolbar.js';
import { createLogHistory, historyWarnings, mergeSessionEvents, sessionLabel } from './log-history.js';
import { LEVELS } from './settings-form.js';
import { createLogSettingsPanel } from './log-settings-panel.js';
import { hostRuntimeIssues } from './log-status.js';
import { logActionStatus, option, runtimeWarningNodes, setText, slot } from './log-dom.js';
import { copyRecords, isMemorySession } from './log-export.js';
import { createLogExportActions } from './log-actions.js';

export function mountDeveloperLogsPage(target, props) {
    const runtime = props.runtime;
    const log = props.log ?? null;
    const featureCatalog = [{ id: 'system', label: '系统' }, ...(props.featureCatalog ?? [])];
    const featureLabels = new Map(featureCatalog.map(feature => [feature.id, feature.label]));
    const view = {
        enabled: props.enabled,
        section: 'view',
        draft: structuredClone(runtime.state.settings),
        maxMiB: runtime.state.settings.maxBytes / MIB,
        selectedSession: runtime.state.currentSessionId ?? runtime.state.sessions.at(-1)?.id ?? '',
        followCurrent: true,
        levels: { debug: true, info: true, warn: true, error: true },
        featureFilter: '',
        sourceFilter: '',
        search: '',
        exportFormat: 'log',
        exporting: false,
        page: 0,
        followLatest: true,
        expanded: null,
        actionNotice: null,
        completedAction: '',
        paused: false,
        pausedEntries: [],
    };
    let disposed = false;
    let actionNoticeTimer = null;
    const notices = createNoticeController(() => renderNotices());
    const history = createLogHistory(runtime, () => renderRuntime());
    const tracker = createLatestTracker();

    // 日志设置只有点“保存设置”才落盘；容量输入是独立的 MiB 数值，需要并回草稿再比较。
    props.setLeaveGuard?.(unsavedChangesGuard(target.ownerDocument, {
        isDirty: () => JSON.stringify({ ...view.draft, maxBytes: Math.round(view.maxMiB * MIB) }) !== JSON.stringify(runtime.state.settings),
        title: '有未保存的日志设置',
        message: '隐私模式、最低记录级别或容量上限的改动尚未保存，继续离开不会写入。已记录的日志不会被删除。',
    }));

    function setActionNotice(notice) {
        if (actionNoticeTimer !== null)
            clearTimeout(actionNoticeTimer);
        actionNoticeTimer = null;
        view.actionNotice = notice;
        if (notice && (notice.kind === 'success' || notice.kind === 'neutral')) {
            actionNoticeTimer = setTimeout(() => {
                actionNoticeTimer = null;
                view.actionNotice = null;
                renderNotices();
            }, notice.kind === 'success' ? 4500 : 3000);
        }
    }

    const selectedSessions = () => view.selectedSession
        ? runtime.state.sessions.filter(session => session.id === view.selectedSession)
        : runtime.state.sessions;
    const entries = () => selectedSessions().flatMap(session => {
        const { currentSessionId, stoppedMemorySession } = runtime.state;
        let tail;
        if (session.id === currentSessionId)
            tail = view.paused ? view.pausedEntries : runtime.state.currentEntries;
        else if (session.id === stoppedMemorySession?.id)
            tail = stoppedMemorySession.entries;
        else
            tail = [];
        return mergeSessionEvents(history.entries(session.id) ?? [], tail).map(event => ({ sessionId: session.id, event }));
    });
    const matchesEvent = event => {
        const query = view.search.toLowerCase();
        return view.levels[event.level]
            && (!view.featureFilter || event.featureId === view.featureFilter)
            && (!view.sourceFilter || event.source === view.sourceFilter)
            && (!query || JSON.stringify(event).toLowerCase().includes(query));
    };
    const filtered = (records = entries()) => records.filter(({ event }) => matchesEvent(event));

    const run = async (task, action = null) => {
        notices.clear();
        if (action) {
            setActionNotice({ kind: 'progress', text: action.progress });
            view.completedAction = '';
            render();
        }
        try {
            await task();
        }
        catch (error) {
            const message = errorMessage(error);
            if (action)
                setActionNotice({ kind: 'error', text: message });
            else
                notices.show(message, 'danger');
        }
        render();
    };

    async function reloadSession() {
        view.paused = false;
        view.pausedEntries = [];
        view.page = 0;
        view.expanded = null;
        tracker.reset();
        await history.reload(selectedSessions(), view.selectedSession);
    }

    function togglePause() {
        // 内核只增删事件，不修改已记录事件对象。保留引用以复用仍可见的行。
        if (view.paused)
            view.pausedEntries = [];
        else {
            const id = runtime.state.currentSessionId;
            const session = id ? runtime.state.sessions.find(item => item.id === id) : null;
            view.pausedEntries = session ? mergeSessionEvents(history.entries(id) ?? [], runtime.state.currentEntries) : [];
        }
        view.paused = !view.paused;
        if (view.paused)
            tracker.reset();
        renderViewer();
    }

    const actions = createLogExportActions({
        target, runtime, props, log, view, setActionNotice, selectedSessions, entries, matchesEvent,
        history, isDisposed: () => disposed, renderNotices,
    });

    const root = h('section', { className: 'feature-page developer-logs-page' });
    const toggle = h('input', { type: 'checkbox', checked: view.enabled, dataset: { control: 'enabled' } });
    const enabledStatus = h('span');
    toggle.addEventListener('change', () => {
        const next = toggle.checked;
        void run(async () => {
            try {
                await props.setEnabled(next);
                view.enabled = next;
            }
            finally {
                toggle.checked = view.enabled;
            }
        });
    });
    root.append(featureHeader({
        eyebrow: '设置',
        title: '日志',
        description: '记录、筛选并导出 TT-Toolkit 的结构化诊断事件。',
        toggle: { input: toggle, label: enabledStatus },
    }));
    const warnings = slot(target.ownerDocument);
    const notice = slot(target.ownerDocument);
    const resultNotice = slot(target.ownerDocument);
    const SECTIONS = [['view', '日志查看'], ['settings', '会话与设置']];
    const settingsPanel = createLogSettingsPanel({
        draft: view.draft,
        maxMiB: view.maxMiB,
        onEdit(patch, maxMiB = view.maxMiB) {
            Object.assign(view.draft, patch);
            view.maxMiB = maxMiB;
            renderStatus();
        },
        onReset() {
            void run(async () => {
                await runtime.resetSettings();
                applySavedSettings();
                notices.show('日志设置已重置。', 'success');
            });
        },
        onSave() {
            void run(async () => {
                await runtime.saveSettings({ ...view.draft, maxBytes: Math.round(view.maxMiB * MIB) });
                applySavedSettings();
                notices.show('日志设置已保存。隐私模式变化时已自动开启新会话。', 'success');
            });
        },
        onClear: () => clearLogs(),
    });
    function applySavedSettings() {
        view.draft = structuredClone(runtime.state.settings);
        view.maxMiB = view.draft.maxBytes / MIB;
        settingsPanel.apply(view.draft, view.maxMiB);
    }
    const tabs = featureTabs(SECTIONS, {
        active: view.section,
        ariaLabel: '日志分区',
        onSelect(id) {
            if (view.section === id)
                return;
            view.section = id;
            syncSections();
        },
    });
    tabs.setAttribute('role', 'tablist');
    for (const tab of tabs.querySelectorAll('button'))
        tab.setAttribute('role', 'tab');
    const viewPanel = h('section', {
        className: 'log-view-panel',
        attrs: { role: 'tabpanel', 'aria-label': '日志查看' },
    });
    function syncSections() {
        for (const [id] of SECTIONS) {
            const tab = tabs.querySelector(`[data-control="tab-${id}"]`);
            const active = view.section === id;
            tab.classList.toggle('active', active);
            tab.setAttribute('aria-selected', String(active));
        }
        viewPanel.hidden = view.section !== 'view';
        settingsPanel.element.hidden = view.section !== 'settings';
    }
    const filters = createLogToolbar({
        view, featureCatalog,
        onFilterChange() { tracker.reset(); view.page = 0; renderViewer(); },
        onSessionChange(value) {
            view.followCurrent = !value || value === runtime.state.currentSessionId;
            void run(reloadSession);
        },
    });
    const historyNotice = slot(target.ownerDocument);
    const eventCount = h('span');
    const pause = actionButton('', togglePause, {
        className: 'secondary', dataset: { control: 'pause' },
        attrs: { title: '暂停时冻结当前列表；新日志仍会记录在会话中，恢复后显示最新内容。' },
    });
    const pauseNote = h('span', { className: 'log-pause-note', text: '已暂停：列表停留在暂停时的内容，新日志仍会记录。' });
    const followButton = actionButton('跟随最新：开', () => {
        view.followLatest = !view.followLatest;
        if (view.followLatest)
            tracker.clearUnseen();
        renderViewer();
    }, { className: 'secondary log-follow', dataset: { control: 'follow-latest' }, attrs: { title: '开启后自动停在最新一页；手动翻页会关闭跟随。' } });
    const newLogsBadge = actionButton('', () => {
        view.followLatest = true;
        tracker.clearUnseen();
        renderViewer();
    }, { className: 'secondary log-new-logs', dataset: { control: 'new-logs' }, attrs: { 'aria-live': 'polite' } });
    const loadMoreButton = actionButton('加载更早日志', () => {
        void run(async () => {
            await history.loadMore(view.selectedSession);
            view.followLatest = false;
            view.page = 0;
            tracker.reset();
        }, { progress: '正在读取更早日志…' });
    }, { className: 'secondary log-load-more', dataset: { control: 'load-more' }, attrs: { title: '从存储分块按需读取更早日志。' } });
    viewPanel.append(filters.element,
        h('div', { className: 'log-levels' }, LEVELS.map(level => {
            const checkbox = h('input', { type: 'checkbox', checked: view.levels[level], dataset: { control: `level-${level}` } });
            checkbox.addEventListener('change', () => { view.levels[level] = checkbox.checked; tracker.reset(); view.page = 0; renderViewer(); });
            return h('label', {}, checkbox, level);
        })),
        h('div', { className: 'log-summary' }, eventCount, pause, pauseNote, followButton, newLogsBadge, loadMoreButton), historyNotice.anchor,
    );
    const format = h('select', { dataset: { control: 'export-format' } },
        option('log', 'LOG 文本', view.exportFormat === 'log'),
        option('json', 'JSON', view.exportFormat === 'json'),
    );
    format.addEventListener('change', () => { view.exportFormat = format.value; view.completedAction = ''; renderNotices(); });
    const exportButton = actionButton('', () => {
        if (view.exporting)
            return;
        const format = view.exportFormat;
        view.exporting = true;
        void run(async () => {
            try { await actions.withExportRecords(records => actions.exportDownload(records, format, 'export-filtered')); }
            finally { view.exporting = false; }
        }, { progress: `正在导出 ${format.toUpperCase()} 文件…` });
    }, { className: 'secondary', dataset: { control: 'export-file' } });
    const copyButton = actionButton('', () => {
        const format = view.exportFormat;
        void run(() => actions.withExportRecords(records => actions.exportCopy(records, format, 'copy-filtered')), { progress: `正在复制 ${format.toUpperCase()}…` });
    }, { className: 'secondary', dataset: { control: 'copy' } });
    function clearLogs() {
        void run(async () => {
            const confirmed = await confirmDanger(target.ownerDocument, {
                title: '清空日志',
                message: '将永久删除 TT-Toolkit 的全部日志会话，确定继续吗？',
                confirmLabel: '确认清空',
            });
            if (!confirmed)
                return;
            try { await runtime.clearLogs(); }
            catch { throw new Error('清空日志未完成，请检查日志存储后重试。如提示空索引写入失败，请重新加载工具箱。'); }
            view.selectedSession = runtime.state.currentSessionId ?? '';
            await reloadSession();
        });
    }
    const logList = createLogList({
        featureLabels,
        onToggle(key) { view.expanded = view.expanded === key ? null : key; renderViewer(); },
        onCopy(record) {
            void run(async () => {
                await copyRecords(target, runtime, [record], 'json', actions.reportFailure);
                setActionNotice({ kind: 'success', text: '已复制此条 JSON。' });
            }, { progress: '正在复制此条 JSON…' });
        },
        onPrevious() { view.followLatest = false; view.page -= 1; renderViewer(); },
        onNext() { view.followLatest = false; view.page += 1; renderViewer(); },
    });
    viewPanel.append(h('div', { className: 'actions log-actions' },
        h('label', { className: 'log-export-format' }, '格式', format), exportButton, copyButton,
    ), resultNotice.anchor, ...logList.elements);
    root.append(warnings.anchor, notice.anchor, tabs, viewPanel, settingsPanel.element);
    syncSections();

    const retryHostLogs = () => run(async () => {
        await props.setEnabled(true);
        view.enabled = true;
        toggle.checked = true;
    });

    function renderStatus() {
        const { sessions } = runtime.state;
        const issues = hostRuntimeIssues(runtime.state);
        hasRuntimeIssues = issues.length > 0;
        warnings.update(JSON.stringify(issues), () => runtimeWarningNodes(issues, retryHostLogs));
        setText(enabledStatus, view.enabled ? '记录中' : '已关闭');
        const usedBytes = sessions.reduce((sum, session) => sum + session.bytes, 0);
        settingsPanel.renderStatus({
            privacyMode: view.draft.privacyMode,
            usedText: `已用 ${(usedBytes / MIB).toFixed(2)} / ${view.maxMiB} MiB`,
            sessionCountText: `${sessions.length} 个会话`,
        });
    }

    function renderNotices() {
        if (disposed)
            return;
        notice.update(notices.current, () => [noticeBanner(notices.current, () => notices.clear(true))]);
        resultNotice.update(view.actionNotice, () => [logActionStatus(view.actionNotice)]);
        setText(exportButton, actions.completedLabel('export-filtered', '导出文件'));
        setText(copyButton, actions.completedLabel('copy-filtered', '复制到剪贴板'));
        if (exportButton.disabled !== view.exporting)
            exportButton.disabled = view.exporting;
    }

    function renderViewer() {
        const { sessions, currentSessionId } = runtime.state;
        const records = entries();
        const results = filtered(records);
        const issues = history.issues(selectedSessions());
        const status = history.status(selectedSessions(), view.selectedSession);
        const pendingCount = selectedSessions().filter(history.pending).length;
        const loading = pendingCount > 0;
        tracker.update(results, { followLatest: view.followLatest, loading });
        const selected = sessions.find(session => session.id === view.selectedSession);
        const readable = selected ? records.length : 0;
        const missing = selected ? Math.max(0, selected.eventCount - readable) : 0;
        const trimmed = selected && selected.id === currentSessionId ? runtime.state.currentTrimmedEvents ?? 0 : 0;
        const limitParts = [];
        if (selected) {
            if (trimmed > 0) {
                if (status.unreadEvents > 0)
                    limitParts.push(`内存已裁剪 ${trimmed} 条较早事件（仅保留最近尾部）`);
                else if (missing > 0)
                    limitParts.push(`内存已裁剪 ${trimmed} 条较早事件，部分较早记录不可读`);
                else
                    limitParts.push(`内存已裁剪 ${trimmed} 条较早事件（较早分块已读取）`);
            }
            if (status.unreadEvents > 0)
                limitParts.push(`尚有 ${status.unreadEvents} 条较早日志未加载，筛选、搜索和导出仅覆盖已读取内容，可点击“加载更早日志”`);
            if (missing > 0 && status.unreadEvents === 0 && isMemorySession(runtime.state, selected))
                limitParts.push('部分较早记录无法从存储补回');
        }
        else {
            if (status.unloadedSessions > 0)
                limitParts.push(`全部会话仅自动加载最近会话，还有 ${status.unloadedSessions} 个较早会话未加载；筛选、搜索仅覆盖已读取内容，可在会话下拉中选择查看`);
            else if (status.unreadEvents > 0)
                limitParts.push(`尚有 ${status.unreadEvents} 条较早事件未加载，可在会话下拉中选择具体会话继续读取`);
        }
        const limitText = limitParts.length ? `${limitParts.join('；')}。` : '';
        historyNotice.update(JSON.stringify([loading, pendingCount, issues, limitText]), () => [
            loading ? callout(`正在读取历史会话（${pendingCount} 个会话）…`, 'neutral') : null,
            ...historyWarnings(issues),
            limitText ? callout(limitText, 'warning') : null,
        ]);
        loadMoreButton.hidden = !history.more(selectedSessions(), view.selectedSession);
        loadMoreButton.disabled = status.loading;
        filters.updateSessions(sessions.map((session, index) => [session.id, `${sessionLabel(index)} · ${session.startedAt} · ${session.privacyMode}${session.interrupted ? ' · 中断' : ''}`]), view.selectedSession);
        const sources = [...new Set(records.map(({ event }) => event.source))].sort();
        filters.updateSources(sources.map(value => [value, value]), view.sourceFilter);
        const count = selected && (isMemorySession(runtime.state, selected) || issues.length || missing > 0)
            ? `当前可读 ${readable} / 共记录 ${selected.eventCount} 条` : `${selected?.eventCount} 条事件`;
        setText(eventCount, selected
            ? `${count} · ${(selected.bytes / 1024).toFixed(1)} KiB · 已淘汰 ${(selected.droppedBytes / 1024).toFixed(1)} KiB`
            : `${results.length} 条匹配事件 · ${sessions.length} 个会话`);
        setText(pause, view.paused ? '继续实时更新' : '暂停实时更新');
        const disabled = !currentSessionId || Boolean(view.selectedSession && view.selectedSession !== currentSessionId);
        if (pause.disabled !== disabled)
            pause.disabled = disabled;
        pauseNote.hidden = !view.paused;
        setText(followButton, view.followLatest ? '跟随最新：开' : '跟随最新：关');
        followButton.setAttribute('aria-pressed', String(view.followLatest));
        const unseen = tracker.unseen;
        newLogsBadge.hidden = unseen === 0;
        if (unseen > 0)
            setText(newLogsBadge, `${unseen} 条新日志 · 跳到最新`);
        if (view.followLatest)
            view.page = Math.max(0, Math.ceil(results.length / PAGE_SIZE) - 1);
        view.page = logList.update(results, view.page, view.expanded, loading ? '正在读取历史日志。' : hasRuntimeIssues || issues.length ? '暂无匹配的日志。' : '没有匹配的日志。');
    }

    function renderRuntime() {
        if (disposed)
            return;
        renderStatus();
        renderViewer();
    }

    function render() {
        renderRuntime();
        renderNotices();
    }

    let hasRuntimeIssues = false;
    target.replaceChildren(root);
    let stoppedSession = runtime.state.stoppedMemorySession;
    let observedSession = runtime.state.currentSessionId;
    const unsubscribe = runtime.subscribe(() => {
        const state = runtime.state;
        let reload = false;
        if (state.currentSessionId !== observedSession) {
            const previous = observedSession;
            observedSession = state.currentSessionId;
            view.paused = false;
            view.pausedEntries = [];
            if (view.followCurrent && observedSession && view.selectedSession && view.selectedSession !== observedSession) {
                view.selectedSession = observedSession;
                reload = true;
            }
            else if (previous && state.stoppedMemorySession?.id !== previous
                && (view.selectedSession === previous || view.selectedSession === ''))
                reload = true;
        }
        if (view.selectedSession && !state.sessions.some(session => session.id === view.selectedSession)) {
            view.selectedSession = state.currentSessionId ?? state.sessions.at(-1)?.id ?? '';
            view.followCurrent = true;
            reload = true;
        }
        const stopped = state.stoppedMemorySession;
        if (stopped !== stoppedSession) {
            if (stoppedSession)
                history.forget(stoppedSession.id);
            stoppedSession = stopped;
            if (stopped) {
                view.paused = false;
                view.pausedEntries = [];
                if (selectedSessions().some(session => session.id === stopped.id))
                    void history.load(stopped.id);
            }
        }
        if (reload)
            void reloadSession();
        renderRuntime();
    });
    render();
    void run(reloadSession);
    return () => {
        disposed = true;
        notices.dispose();
        if (actionNoticeTimer !== null)
            clearTimeout(actionNoticeTimer);
        actionNoticeTimer = null;
        unsubscribe();
        target.replaceChildren();
    };
}
