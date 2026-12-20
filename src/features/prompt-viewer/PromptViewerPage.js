import { actionButton, callout, featureHeader, featureTabs, h } from '../../ui/dom.js';
import { captureFocus, restoreFocus } from '../../ui/focus-keep.js';
import { createNoticeController, noticeBanner } from '../../ui/notice.js';
import { searchField } from '../../ui/search-field.js';
import { ToolkitError, errorMessage } from '../../kernel/errors.js';
import { createActionRunner } from '../../ui/run-action.js';
import {
    contentExcerpt,
    filterItems,
    formatSnapshotCapturedAt,
    promptDocumentFilename,
    sourceCounts,
    stringifyContent,
    sumTokens,
} from './model.js';
import { highlightedText, itemKey, itemState, modelParts, sourceBadge, worldEntryLine } from './render-helpers.js';

const SEARCH_DEBOUNCE_MS = 180;
const RESULT_LIMIT = 200;
const PREVIEW_CHARS = 1600;
const SEARCH_SNIPPET_CHARS = 1200;
const FULL_CHARS = 12000;

export function mountPromptViewerPage(target, props) {
    const runtime = props.runtime;
    const view = {
        enabled: props.enabled,
        tab: 'sent',
        renderedTab: 'sent',
        filterSource: 'all',
        query: '',
        expandAll: null,
        itemStates: new Map(),
        snapshotKey: null,
        input: '',
        exporting: false,
    };
    let disposed = false;
    let resultsHost = null;
    let pendingFocus = null;
    let composing = false;
    let pendingRender = false;
    let queryTimer = null;

    const currentSnapshot = () => (view.tab === 'prediction' ? runtime.state.prediction : runtime.state.snapshot);
    const cancelPendingQuery = () => {
        if (queryTimer !== null)
            clearTimeout(queryTimer);
        queryTimer = null;
    };
    const notices = createNoticeController(() => {
        if (disposed)
            return;
        if (composing) {
            pendingRender = true;
            return;
        }
        render();
    });

    const run = createActionRunner({
        notices,
        render: () => render(),
    });

    async function copyCurrent() {
        const snapshot = currentSnapshot();
        if (!snapshot)
            throw new ToolkitError('PROMPT_VIEWER_NO_SNAPSHOT', '当前没有可复制的内容。');
        const text = runtime.exportText(view.tab);
        if (!navigator.clipboard?.writeText)
            throw new ToolkitError('PROMPT_VIEWER_EXPORT_FAILED', '当前环境不支持剪贴板复制。');
        await navigator.clipboard.writeText(text);
        runtime.logExport(view.tab, 'copy', snapshot.items.length);
        notices.show('已复制实际发送的 messages 数组。', 'success');
    }

    async function downloadCurrent() {
        if (view.exporting)
            return;
        const kind = view.tab;
        const snapshot = currentSnapshot();
        view.exporting = true;
        render();
        try {
            if (!snapshot)
                throw new ToolkitError('PROMPT_VIEWER_NO_SNAPSHOT', '当前没有可下载的内容。');
            const text = runtime.exportText(kind);
            const result = await props.exportFile(text, promptDocumentFilename(kind), 'text/plain;charset=utf-8');
            runtime.logExport(kind, 'download', snapshot.items.length, result.status);
            notices.show(result.message, result.status === 'saved' ? 'success' : 'info');
        }
        catch (error) {
            runtime.fileFailed(error);
            throw error;
        }
        finally {
            view.exporting = false;
        }
    }

    function renderHeader(root) {
        root.append(featureHeader({
            eyebrow: '提示词',
            title: '提示词查看',
            description: '逐条查看最近一轮实际发送的提示词，并预测给定输入会组装成什么提示词。',
            toggle: {
                checked: view.enabled,
                control: 'master',
                onChange: next => {
                    void run(async () => {
                        await props.setEnabled(next);
                        view.enabled = next;
                        if (next)
                            await runtime.refreshInfo();
                        else {
                            view.toggled = new Set();
                            view.expandAll = null;
                        }
                    });
                },
            },
        }));
    }

    function renderStatus(root) {
        const info = runtime.state.info;
        if (!view.enabled) {
            root.append(callout('功能尚未启用。启用后才会在后台捕获正文轮次，并可进行预测。', 'warning'));
            return;
        }
        if (info && info.mainApi && info.mainApi !== 'openai') {
            root.append(callout('当前不是聊天补全（Chat Completion）接口，提示词查看不可用。', 'danger'));
        }
        else if (info && !info.promptManagerReady) {
            root.append(callout(`宿主 PromptManager 尚不可用（${info.reason ?? '未知原因'}），暂时无法捕获或预测。`, 'warning'));
        }
        const banner = noticeBanner(notices.current, () => notices.clear(true));
        if (banner)
            root.append(banner);
        if (runtime.state.error)
            root.append(callout(runtime.state.error, 'danger'));
        const snapshot = runtime.state.snapshot;
        if (snapshot?.squashSystemMessages)
            root.append(callout('宿主已开启 system 消息合并，逐条粒度可能受限；导出内容仍为实际发送结果。', 'warning'));
        if (snapshot && snapshot.removedAgentItemCount > 0)
            root.append(callout(`该轮含 ${snapshot.removedAgentItemCount} 条 Agent 专用条目，已按普通组装口径移除。`, 'info'));
        if (snapshot && snapshot.assemblyRoundCount > 1)
            root.append(callout(`本轮组装 ${snapshot.assemblyRoundCount} 次（可能包含工具调用或多轮 Agent 调用），仅显示最后一次结果。`, 'info'));
        if (runtime.state.pendingUpdate && view.tab === 'sent') {
            root.append(h('div', { className: 'prompt-update-banner' },
                h('span', { text: '检测到新的一轮。' }),
                actionButton('查看新的一轮', () => {
                    runtime.acknowledgeUpdate();
                    render();
                }, { className: 'primary', dataset: { control: 'acknowledge-update' } }),
            ));
        }
        const duplicateEmptyStatus = view.tab === 'sent' && !runtime.state.snapshot && runtime.state.status === '尚未捕获正文轮次。';
        if (runtime.state.status && view.enabled && !runtime.state.error && !duplicateEmptyStatus)
            root.append(h('p', { className: 'prompt-status', text: runtime.state.status }));
    }

    function renderModelBar(root) {
        const snapshot = currentSnapshot();
        const parts = modelParts(snapshot, runtime.state.info);
        root.append(h('div', { className: 'prompt-model-bar' }, parts.map(part => h('span', { text: part }))));
    }

    function renderSnapshotMeta(root, snapshot) {
        if (!snapshot)
            return;
        const parts = [];
        const captured = formatSnapshotCapturedAt(snapshot.capturedAtMs);
        if (captured)
            parts.push(captured);
        if (snapshot.groupMemberLabel)
            parts.push(`群聊成员：${snapshot.groupMemberLabel}`);
        if (parts.length)
            root.append(h('div', { className: 'prompt-snapshot-meta' }, parts.map(text => h('span', { text }))));
        const stale = view.tab === 'prediction' ? runtime.state.predictionStale : runtime.state.snapshotStale;
        if (stale)
            root.append(callout('聊天内容已变更，当前快照可能已过期；它仍代表修改前的发送结果。', 'warning'));
    }

    function renderTabs(root) {
        const tabs = [['sent', '上一轮'], ['prediction', '预测']];
        root.append(featureTabs(tabs, {
            active: view.tab,
            onSelect: id => {
                cancelPendingQuery();
                view.tab = id;
                view.expandAll = null;
                view.itemStates = new Map();
                if (id === 'prediction')
                    void runtime.refreshInfo();
                render();
            },
        }));
    }

    function renderToolbar(root, snapshot) {
        const items = snapshot?.items ?? [];
        const counts = sourceCounts(items);
        if (view.filterSource !== 'all' && !counts.some(entry => entry.source === view.filterSource))
            view.filterSource = 'all';
        const select = h('select', { className: 'prompt-source-filter', dataset: { control: 'source-filter' }, attrs: { 'aria-label': '来源筛选' } },
            h('option', { value: 'all', text: '全部来源', selected: view.filterSource === 'all' }),
            counts.map(({ source, label, count }) => h('option', {
                value: source,
                text: `${label}（${count}）`,
                selected: view.filterSource === source,
            })),
        );
        select.addEventListener('change', () => {
            cancelPendingQuery();
            view.filterSource = select.value;
            render();
        });
        const search = searchField({
            value: view.query,
            className: 'prompt-search-input',
            dataset: { control: 'search-input' },
            placeholder: '搜索正文或条目名称',
            ariaLabel: '搜索提示词',
            // 只重绘结果区并防抖：重建整个页面会替换正在输入的搜索框或中断 IME。
            onQuery: value => {
                view.query = value;
                cancelPendingQuery();
                queryTimer = setTimeout(() => {
                    queryTimer = null;
                    if (!disposed)
                        renderResults();
                }, SEARCH_DEBOUNCE_MS);
            },
        });
        root.append(h('div', { className: 'prompt-toolbar' },
            select,
            search,
            h('label', { className: 'prompt-default-expand' },
                h('input', {
                    type: 'checkbox',
                    checked: runtime.state.settings.defaultCollapsed === false,
                    dataset: { control: 'default-expand' },
                    on: {
                        change: event => {
                            const checked = event.target.checked;
                            void run(async () => {
                                await runtime.updateSettings({ defaultCollapsed: !checked });
                                view.expandAll = null;
                                view.itemStates = new Map();
                            });
                        },
                    },
                }),
                h('span', { text: '默认展开全部正文' }),
            ),
            actionButton('全部展开', () => { view.expandAll = 'full'; view.itemStates = new Map(); render(); }, { className: 'secondary', dataset: { control: 'expand-all' }, disabled: items.length === 0 }),
            actionButton('全部折叠', () => { view.expandAll = 'hidden'; view.itemStates = new Map(); render(); }, { className: 'secondary', dataset: { control: 'collapse-all' }, disabled: items.length === 0 }),
            actionButton('复制提示词', () => { void run(copyCurrent); }, { className: 'secondary', dataset: { control: 'copy-prompt' }, disabled: !snapshot }),
            actionButton('下载 .txt', () => { void run(downloadCurrent); }, { className: 'primary', dataset: { control: 'download-prompt' }, disabled: !snapshot || view.exporting }),
        ));
    }

    function renderItems(root, snapshot) {
        const searching = view.query.trim().length > 0;
        const matched = filterItems(snapshot.items, { source: view.filterSource, query: view.query });
        const filtered = matched.slice(0, RESULT_LIMIT);
        root.append(h('div', { className: 'prompt-list-heading' },
            h('strong', { text: `显示 ${filtered.length} / ${snapshot.items.length} 条条目` }),
            h('span', { text: `共 ${sumTokens(filtered)} tokens` }),
        ));
        if (searching && matched.length > filtered.length) {
            root.append(h('p', { className: 'prompt-item-hint', text:
                `匹配 ${matched.length} 条，仅显示前 ${RESULT_LIMIT} 条，请缩小搜索范围。` }));
        }
        if (filtered.length === 0) {
            root.append(callout(snapshot.items.length === 0 ? '这一轮没有任何组装条目。' : '没有符合筛选或搜索条件的条目。'));
            return;
        }
        root.append(h('div', { className: 'prompt-list' }, filtered.map(item => {
            const key = itemKey(snapshot.kind, item);
            const explicit = view.itemStates.get(key);
            const state = searching ? 'full' : itemState(view, key);
            const content = stringifyContent(item.content);
            const body = h('div', { className: `prompt-item-body${state === 'preview' ? ' preview' : ''}` });
            let excerpt = content;
            let truncated = false;
            if (explicit !== 'expanded') {
                if (state === 'preview' && content.length > PREVIEW_CHARS) {
                    excerpt = content.slice(0, PREVIEW_CHARS);
                    truncated = true;
                }
                else if (state === 'full' && searching && content.length > SEARCH_SNIPPET_CHARS) {
                    excerpt = contentExcerpt(content, view.query, SEARCH_SNIPPET_CHARS);
                    truncated = true;
                }
                else if (state === 'full' && content.length > FULL_CHARS) {
                    excerpt = content.slice(0, FULL_CHARS);
                    truncated = true;
                }
            }
            if (state !== 'hidden') {
                if (content) {
                    body.append(highlightedText(excerpt, view.query));
                }
                else {
                    body.append(h('span', { className: 'prompt-empty-content', text: '（无正文）' }));
                }
                if (item.worldEntryRefs.length) {
                    const refs = item.worldEntryRefs
                        .map(index => snapshot.worldEntries[index])
                        .filter(Boolean);
                    if (refs.length)
                        body.append(h('p', { className: 'prompt-item-hint', text: `聚合了 ${refs.length} 条世界书条目，见下方“本次激活的世界书条目”。` }));
                }
            }
            const toggleButton = searching ? null : actionButton(state === 'full' ? '收起' : '展开', () => {
                const next = state === 'full' ? 'preview' : 'full';
                if (view.expandAll !== null) {
                    for (const other of filtered)
                        view.itemStates.set(itemKey(snapshot.kind, other), view.expandAll);
                    view.expandAll = null;
                }
                view.itemStates.set(key, next);
                render();
            }, { className: 'secondary', dataset: { control: `item-toggle:${key}` } });
            const expandFull = truncated && state !== 'hidden'
                ? actionButton('展开全文', () => { view.itemStates.set(key, 'expanded'); render(); }, {
                    className: 'secondary', dataset: { control: `item-expand-full:${key}` },
                })
                : null;
            return h('article', { className: 'prompt-item', dataset: { source: item.source } },
                h('header', {},
                    h('div', { className: 'prompt-item-title' },
                        h('span', { className: 'prompt-item-order', text: `#${item.order + 1}` }),
                        sourceBadge(item.source),
                        h('strong', { text: item.label }),
                        item.name ? h('span', { className: 'prompt-item-name', text: item.name }) : null,
                        h('span', { className: 'prompt-item-role', text: item.role }),
                    ),
                    h('div', { className: 'prompt-item-actions' },
                        h('span', { className: 'prompt-item-tokens', text: item.tokens === null ? '-' : `${item.tokens} t` }),
                        toggleButton,
                        expandFull,
                    ),
                ),
                state === 'hidden' ? null : body,
            );
        })));
    }

    function renderWorldPanel(root, snapshot) {
        if (!snapshot.worldEntries.length)
            return;
        const entries = snapshot.worldEntries.map(worldEntryLine);
        root.append(h('details', { className: 'prompt-world-panel' },
            h('summary', { text: `本次激活的世界书条目（${snapshot.worldEntries.length}）` }),
            h('div', { className: 'prompt-world-list' }, entries),
        ));
    }

    function renderPredictionForm(root) {
        const info = runtime.state.info;
        const disabled = !view.enabled || runtime.state.busy || runtime.state.generating
            || (info && !info.promptManagerReady) || (info && info.mainApi && info.mainApi !== 'openai');
        const textarea = h('textarea', {
            className: 'prompt-prediction-input',
            value: view.input,
            rows: 3,
            placeholder: '输入假设的用户消息，预测会组装成什么提示词',
            dataset: { control: 'prediction-input' },
            attrs: { 'aria-label': '假设的用户消息' },
        });
        textarea.addEventListener('input', () => { view.input = textarea.value; });
        textarea.addEventListener('compositionend', () => { view.input = textarea.value; });
        root.append(h('section', { className: 'prompt-prediction' },
            textarea,
            h('div', { className: 'prompt-prediction-actions' },
                actionButton(runtime.state.busy ? '正在预测……' : '预测', () => {
                    void run(async () => {
                        await runtime.predict(view.input);
                    });
                }, { className: 'primary', dataset: { control: 'predict-submit' }, disabled }),
            ),
            h('p', { className: 'prompt-prediction-hint', text: '预测通过宿主 dry-run 组装，会短暂占用宿主输入框并发出一轮 dry-run 事件，完成后立即还原；固定按普通聊天补全组装。' }),
        ));
    }

    function renderResults() {
        if (!resultsHost)
            return;
        const snapshot = currentSnapshot();
        resultsHost.replaceChildren();
        if (snapshot)
            renderItems(resultsHost, snapshot);
    }

    function render() {
        if (disposed)
            return;
        const captured = captureFocus(target);
        if (captured)
            pendingFocus = captured;
        const canRestore = captured || target.ownerDocument.activeElement === target.ownerDocument.body;
        const focusSnapshot = canRestore ? pendingFocus : null;
        const worldPanelOpen = target.querySelector('.prompt-world-panel')?.open ?? false;
        const resultsScroll = target.querySelector('.prompt-results')?.scrollTop ?? 0;
        const pageScroll = target.parentElement?.scrollTop;
        const prevTab = view.renderedTab;
        const prevSnapshotKey = view.snapshotKey;
        const root = h('section', { className: 'feature-page prompt-viewer-page' });
        renderHeader(root);
        if (!view.enabled) {
            renderStatus(root);
            target.replaceChildren(root);
            if (restoreFocus(target, focusSnapshot))
                pendingFocus = null;
            if (pageScroll !== undefined)
                target.parentElement.scrollTop = pageScroll;
            return;
        }
        const snapshot = currentSnapshot();
        const snapshotKey = snapshot ? `${snapshot.kind}:${snapshot.capturedAtMs}` : null;
        if (snapshotKey !== view.snapshotKey) {
            view.snapshotKey = snapshotKey;
            view.expandAll = null;
            view.itemStates = new Map();
        }
        view.renderedTab = view.tab;
        view.settings = runtime.state.settings;
        renderStatus(root);
        renderModelBar(root);
        renderSnapshotMeta(root, snapshot);
        renderTabs(root);
        if (snapshot) {
            renderToolbar(root, snapshot);
            renderWorldPanel(root, snapshot);
            resultsHost = h('div', { className: 'prompt-results' });
            renderItems(resultsHost, snapshot);
            root.append(resultsHost);
        }
        else {
            resultsHost = null;
            root.append(callout(view.tab === 'prediction'
                ? '输入一段假设的用户消息后点击“预测”。'
                : '尚未捕获正文轮次；在宿主中发送一条消息后再查看。'));
        }
        if (view.tab === 'prediction')
            renderPredictionForm(root);
        target.replaceChildren(root);
        const sameContext = prevTab === view.tab && prevSnapshotKey === view.snapshotKey;
        if (sameContext) {
            const worldPanel = target.querySelector('.prompt-world-panel');
            if (worldPanel && worldPanelOpen)
                worldPanel.open = true;
            if (resultsHost)
                resultsHost.scrollTop = resultsScroll;
        }
        if (restoreFocus(target, focusSnapshot))
            pendingFocus = null;
        if (pageScroll !== undefined)
            target.parentElement.scrollTop = pageScroll;
    }

    const onCompositionStart = () => { composing = true; };
    const onCompositionEnd = () => {
        composing = false;
        if (pendingRender) {
            pendingRender = false;
            render();
        }
    };
    target.addEventListener('compositionstart', onCompositionStart);
    target.addEventListener('compositionend', onCompositionEnd);

    const unsubscribe = runtime.subscribe(() => {
        if (composing) {
            pendingRender = true;
            return;
        }
        render();
    });
    render();
    if (view.enabled)
        void runtime.refreshInfo();
    return () => {
        disposed = true;
        notices.dispose();
        cancelPendingQuery();
        target.removeEventListener('compositionstart', onCompositionStart);
        target.removeEventListener('compositionend', onCompositionEnd);
        unsubscribe();
        target.replaceChildren();
    };
}
