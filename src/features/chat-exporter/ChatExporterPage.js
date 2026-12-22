import { errorMessage } from '../../kernel/errors.js';
import { actionButton, callout, featureHeader, featureTabs, h, pagerBar } from '../../ui/dom.js';
import { captureFocus, restoreFocus } from '../../ui/focus-keep.js';
import { confirmDanger } from '../../ui/confirm.js';
import { createNoticeController, noticeBanner } from '../../ui/notice.js';
import { createActionRunner } from '../../ui/run-action.js';
import { unsavedChangesGuard } from '../../ui/leave-guard.js';
import { formatMessageBody } from './serialize.js';

const PAGE_SIZE = 20;
const TABS = [['export', '导出'], ['rules', '规则设置']];

function option(value, label, selected) {
    return h('option', { value, text: label, selected });
}

// 用 <label> 包裹标题与控件：可点击标题聚焦控件，控件也能从标题获得可访问名称。
function settingRow(title, description, control) {
    return h('label', { className: 'setting-row' },
        h('span', {}, h('strong', { text: title }), description ? h('small', { text: description }) : null),
        control,
    );
}

function excludedReasonLabel(reason) {
    const labels = {
        'system-type': '明确 system 楼层（extra.type 系统消息类型）',
        'system-ui': '明确 system 楼层（extra.uses_system_ui）',
        'tool-role': '明确 tool 楼层（role: tool）',
        'tool-invocations': '明确 tool 楼层（extra.tool_invocations）',
    };
    return labels[reason] ?? '明确 system/tool 楼层';
}

function excludedFloorText(item) {
    return `原始索引 ${item.absoluteIndex}：${excludedReasonLabel(item.reason)}`;
}

function statsGrid(plan) {
    const values = [
        ['历史楼层', plan.projectionStats.totalMessages],
        ['对话楼层', plan.projectionStats.conversationMessages],
        ['明确 system 排除', plan.projectionStats.excludedSystemMessages],
        ['tool 排除', plan.projectionStats.excludedToolMessages],
        ['范围内 system 排除', plan.stats.excludedInRangeSystemMessages],
        ['范围内 tool 排除', plan.stats.excludedInRangeToolMessages],
        ['范围内', plan.stats.rangedMessages],
        ['角色过滤后', plan.stats.roleFilteredMessages],
        ['最终导出', plan.stats.exportedMessages],
        ['跳过总数', plan.stats.skippedMessages],
        ['正文不可读跳过', plan.stats.unreadableSkippedMessages],
        ['规则跳过', plan.stats.ruleSkippedMessages],
        ['正文变化', plan.stats.changedMessages],
        ['警告', plan.stats.warningCount],
    ];
    return h('div', { className: 'exporter-stats' }, values.map(([label, value]) =>
        h('div', {}, h('span', { text: label }), h('strong', { text: String(value) }))));
}

function createRuleRow(role, group, kind, rule, index, render, dirty) {
    const rules = group[kind === 'include' ? 'includeRules' : 'excludeRules'];
    const name = kind === 'include' ? '正选' : '反选';
    const ruleKey = `rule-${role}-${kind}-${rule.id ?? index}`;
    const enabled = h('input', { type: 'checkbox', checked: rule.enabled, dataset: { control: `${ruleKey}-enabled` }, attrs: { 'aria-label': `启用第 ${index + 1} 条${name}规则` } });
    const start = h('input', { value: rule.start, placeholder: '开始标记', dataset: { control: `${ruleKey}-start` }, attrs: { 'aria-label': `第 ${index + 1} 条${name}规则的开始标记` } });
    const end = h('input', { value: rule.end, placeholder: kind === 'include' ? '结束标记（必填）' : '结束标记（可单独使用）', dataset: { control: `${ruleKey}-end` }, attrs: { 'aria-label': `第 ${index + 1} 条${name}规则的结束标记` } });
    enabled.addEventListener('change', () => { rule.enabled = enabled.checked; dirty(); });
    start.addEventListener('input', () => { rule.start = start.value; dirty(); });
    start.addEventListener('compositionend', () => { rule.start = start.value; dirty(); });
    end.addEventListener('input', () => { rule.end = end.value; dirty(); });
    end.addEventListener('compositionend', () => { rule.end = end.value; dirty(); });
    return h('div', { className: 'exporter-rule-row' },
        enabled, start, end,
        actionButton('↑', () => {
            if (index > 0) {
                const [moved] = rules.splice(index, 1);
                rules.splice(index - 1, 0, moved);
                dirty();
                render();
            }
        }, { ariaLabel: `上移第 ${index + 1} 条${name}规则`, dataset: { control: `${ruleKey}-up` }, disabled: index === 0 }),
        actionButton('↓', () => {
            if (index + 1 < rules.length) {
                const [moved] = rules.splice(index, 1);
                rules.splice(index + 1, 0, moved);
                dirty();
                render();
            }
        }, { ariaLabel: `下移第 ${index + 1} 条${name}规则`, dataset: { control: `${ruleKey}-down` }, disabled: index + 1 >= rules.length }),
        actionButton('删除', () => { rules.splice(index, 1); dirty(); render(); }, { ariaLabel: `删除第 ${index + 1} 条${name}规则`, dataset: { control: `${ruleKey}-delete` } }),
    );
}

export function mountChatExporterPage(target, props) {
    const runtime = props.runtime;
    const view = {
        enabled: props.enabled,
        tab: 'export',
        title: '聊天记录',
        rangeStart: '',
        rangeEnd: '',
        rangeIdentity: null,
        draft: structuredClone(runtime.state.settings),
        dirty: false,
        page: 0,
        exporting: false,
    };
    let disposed = false;
    let pendingFocus = null;
    let composing = false;
    let pendingRender = false;
    const requestRender = () => {
        if (composing) {
            pendingRender = true;
            return;
        }
        render();
    };
    const notices = createNoticeController(requestRender);

    // 规则与本次导出设置都是未落盘的草稿；离开前必须问一次。
    props.setLeaveGuard?.(unsavedChangesGuard(target.ownerDocument, {
        isDirty: () => view.dirty,
        title: '有未保存的导出设置',
        message: '导出规则或本次导出设置的改动尚未保存，继续离开不会写入。已生成的预览会失效，聊天不会被改动。',
    }));

    function markDirty() {
        view.dirty = true;
    }

    function adoptModel(model, reset = false) {
        if (reset || view.rangeIdentity !== model.identity.stableId || !view.rangeStart || !view.rangeEnd) {
            view.rangeStart = model.items.length ? '1' : '';
            view.rangeEnd = model.items.length ? String(model.items.length) : '';
            view.rangeIdentity = model.identity.stableId;
        }
    }

    const run = createActionRunner({
        notices,
        failureKind: 'warning',
        render: () => render(),
    });

    async function download(confirmed, plan) {
        if (view.exporting)
            return;
        view.exporting = true;
        render();
        try {
            const payload = await runtime.prepareDownload(view.title, confirmed, plan);
            const result = await props.exportFile(payload.content, payload.filename, payload.format === 'markdown' ? 'text/markdown;charset=utf-8' : 'text/plain;charset=utf-8');
            runtime.downloaded(payload, result);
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
            eyebrow: '聊天数据',
            title: '聊天导出',
            description: '将当前聊天整理为 Markdown 或纯文本文档，不保留原始聊天结构。',
            toggle: {
                checked: view.enabled,
                control: 'master',
                onChange: next => {
                    void run(async () => {
                        await props.setEnabled(next);
                        view.enabled = next;
                        if (next) {
                            const model = await runtime.refresh();
                            adoptModel(model, true);
                        }
                        else {
                            view.rangeIdentity = null;
                            view.rangeStart = '';
                            view.rangeEnd = '';
                        }
                    });
                },
            },
        }));
        root.append(featureTabs(TABS, {
            active: view.tab,
            onSelect: id => {
                view.tab = id;
                view.page = 0;
                render();
            },
        }));
        if (!view.enabled)
            root.append(callout('功能尚未启用。可以先配置规则；启用前不会读取聊天或订阅聊天变化事件。', 'warning'));
        const notice = noticeBanner(notices.current, () => notices.clear(true));
        if (notice)
            root.append(notice);
        if (runtime.state.error)
            root.append(callout(runtime.state.error, 'warning'));
        if (runtime.state.stale)
            root.append(callout('当前聊天已变化，原预览已失效，请重新生成。', 'warning'));
        if (view.dirty && runtime.state.currentPlan)
            root.append(callout('导出设置已有未预览的更改，请重新生成预览。', 'warning'));
    }

    function renderExportControls(root, model) {
        const title = h('input', { value: view.title, placeholder: '聊天记录', maxlength: 120, dataset: { control: 'export-title' } });
        title.addEventListener('input', () => { view.title = title.value; });
        title.addEventListener('compositionend', () => { view.title = title.value; });
        const format = h('select', { dataset: { control: 'export-format' } },
            option('markdown', 'Markdown (.md)', view.draft.format === 'markdown'),
            option('text', '纯文本 (.txt)', view.draft.format === 'text'),
        );
        format.addEventListener('change', () => { view.draft.format = format.value; markDirty(); });
        const roleFilter = h('select', { dataset: { control: 'export-role-filter' } },
            option('all', '全部消息', view.draft.roleFilter === 'all'),
            option('assistant', '仅 AI', view.draft.roleFilter === 'assistant'),
            option('user', '仅用户', view.draft.roleFilter === 'user'),
        );
        roleFilter.addEventListener('change', () => { view.draft.roleFilter = roleFilter.value; markDirty(); });
        const anonymous = h('input', { type: 'checkbox', checked: view.draft.anonymous, dataset: { control: 'export-anonymous' } });
        anonymous.addEventListener('change', () => { view.draft.anonymous = anonymous.checked; markDirty(); });
        const start = h('input', { className: 'number-input', type: 'number', min: 1, max: model?.items.length || 1, value: view.rangeStart, dataset: { control: 'range-start' } });
        const end = h('input', { className: 'number-input', type: 'number', min: 1, max: model?.items.length || 1, value: view.rangeEnd, dataset: { control: 'range-end' } });
        start.addEventListener('input', () => { view.rangeStart = start.value; markDirty(); });
        end.addEventListener('input', () => { view.rangeEnd = end.value; markDirty(); });
        root.append(h('section', { className: 'page-section exporter-controls' },
            settingRow('文档标题', '仅用于本次文档和文件名，不写入持久设置。', title),
            settingRow('文件格式', 'Markdown 为默认格式；正文结构标记会被转义，纯文本原样输出。', format),
            settingRow('角色过滤', '过滤发生在规则处理之前。', roleFilter),
            settingRow('匿名说话者', '只把角色标签改为“用户/助手”，绝不替换正文。', anonymous),
            h('div', { className: 'exporter-range' },
                h('label', {}, h('span', { text: '起始对话楼层' }), start),
                h('span', { text: '至' }),
                h('label', {}, h('span', { text: '截止对话楼层' }), end),
            ),
            h('div', { className: 'actions' },
                actionButton('刷新当前聊天', () => {
                    void run(async () => {
                        const refreshed = await runtime.refresh();
                        adoptModel(refreshed, true);
                        view.dirty = false;
                    });
                }, { className: 'secondary', dataset: { control: 'refresh-chat' }, disabled: runtime.state.busy || !view.enabled }),
                actionButton('生成导出预览', () => {
                    void run(async () => {
                        await runtime.saveSettings(structuredClone(view.draft));
                        view.draft = structuredClone(runtime.state.settings);
                        await runtime.preview(Number(view.rangeStart), Number(view.rangeEnd));
                        view.dirty = false;
                        view.page = 0;
                    });
                }, { className: 'primary', dataset: { control: 'generate-preview' }, disabled: runtime.state.busy || !view.enabled || !model?.items.length }),
            ),
        ));
    }

    function renderPreview(root) {
        const plan = runtime.state.currentPlan;
        if (!plan) {
            root.append(callout('必须先生成预览，确认最终正文后才能下载。'));
            return;
        }
        root.append(statsGrid(plan));
        if (plan.warnings.length)
            root.append(callout(plan.warnings.map(item => item.message).join('\n'), 'warning'));
        if (plan.excludedInRange?.length) {
            root.append(h('details', { className: 'callout warning', open: true },
                h('summary', { text: `所选范围内有 ${plan.excludedInRange.length} 个被排除的 system/tool 楼层（不写入文件）` }),
                h('ul', {}, plan.excludedInRange.map(item => h('li', { text: excludedFloorText(item) }))),
            ));
        }
        root.append(h('div', { className: 'feature-action-bar' },
            h('span', { text: `已预览 ${plan.stats.exportedMessages} 条消息；保存不会修改聊天。` }),
            actionButton('保存文档', () => {
                void run(async () => {
                    if (plan.requiresConfirmation) {
                        const excluded = plan.excludedInRange ?? [];
                        const excludedMessage = excluded.length
                            ? ` 所选范围内另有 ${excluded.length} 个明确 system/tool 楼层被排除（不写入文件）：${excluded.map(excludedFloorText).join('；')}。`
                            : '';
                        const confirmed = await confirmDanger(target.ownerDocument, {
                            title: '确认跳过有风险的消息',
                            message: `预览包含 ${plan.stats.warningCount} 条警告，将跳过 ${plan.stats.skippedMessages} 条消息，其中 ${plan.stats.unreadableSkippedMessages} 条正文不可读。${excludedMessage}导出文件可能不完整，但不会修改原聊天。此文档不是聊天备份；需要完整记录时请先自行通过宿主备份。确定按当前预览继续保存吗？`,
                            details: excluded.map(excludedFloorText),
                            confirmLabel: '确认并保存',
                            confirmClass: 'primary',
                        });
                        if (!confirmed)
                            return;
                    }
                    await download(plan.requiresConfirmation, plan);
                });
            }, { className: 'primary', dataset: { control: 'save-document' }, disabled: runtime.state.busy || runtime.state.stale || view.dirty || view.exporting }),
        ));
        const pageCount = Math.max(1, Math.ceil(plan.entries.length / PAGE_SIZE));
        view.page = Math.min(view.page, pageCount - 1);
        const entries = plan.entries.slice(view.page * PAGE_SIZE, (view.page + 1) * PAGE_SIZE);
        root.append(h('div', { className: 'exporter-preview-list' }, entries.map(entry => {
            const outputText = entry.included ? formatMessageBody(entry.text, plan.settings.format) : entry.originalText;
            const changed = entry.included && entry.originalText !== outputText;
            const status = !entry.included ? '将跳过' : !changed ? '原样' : entry.originalText !== entry.text ? '已处理' : '已转义';
            return h('article', { className: `exporter-preview-card${entry.included ? '' : ' skipped'}` },
                h('header', {},
                    h('strong', { text: `对话楼层 ${entry.conversationIndex} · ${entry.role === 'unknown' ? '角色未知' : entry.role === 'assistant' ? 'AI' : '用户'}` }),
                    h('span', { text: status }),
                ),
                changed
                    ? h('div', { className: 'exporter-diff' }, h('pre', { text: entry.originalText }), h('pre', { text: outputText }))
                    : h('pre', { text: !entry.readable ? entry.issues.find(issue => issue.code !== 'MESSAGE_SWIPE_INVALID').message : outputText }),
            );
        })));
        root.append(pagerBar({
            page: view.page,
            pageCount,
            onPrevious: () => { view.page -= 1; render(); },
            onNext: () => { view.page += 1; render(); },
        }));
    }

    function renderExport(root) {
        const model = runtime.state.model;
        root.append(h('div', { className: 'exporter-toolbar' }, h('span', { text: runtime.state.status })));
        renderExportControls(root, model);
        if (model?.issues?.length) {
            root.append(h('details', {},
                h('summary', { text: `聊天中有 ${model.issues.length} 项异常；不阻塞其它消息，展开查看楼层与原因` }),
                callout(model.issues.map(issue => issue.message).join('\n'), 'warning'),
            ));
        }
        if (model)
            renderPreview(root);
    }

    function renderRuleGroup(root, role) {
        const group = view.draft[role];
        const label = role === 'assistant' ? 'AI 正文' : '用户正文';
        const strategy = h('select', { dataset: { control: `strategy-${role}` } },
            option('none', '不处理', group.strategy === 'none'),
            option('include', '正选提取', group.strategy === 'include'),
            option('exclude', '反选删除', group.strategy === 'exclude'),
            option('combined', '组合处理（先反选后正选）', group.strategy === 'combined'),
        );
        strategy.addEventListener('change', () => { group.strategy = strategy.value; markDirty(); });
        const box = h('section', { className: 'exporter-role-group' },
            h('div', { className: 'exporter-role-heading' },
                h('div', {}, h('h3', { text: label }), h('small', { text: '同一角色每次只会执行一种策略。' })),
                strategy,
            ),
        );
        for (const [kind, title, description] of [
            ['include', '正选规则', '只保留完整标记内部；开始和结束标记都必填。组合处理会移除内部完整的正选标记。'],
            ['exclude', '反选规则', '删除标记及其内部；允许单边标记。'],
        ]) {
            const rules = group[kind === 'include' ? 'includeRules' : 'excludeRules'];
            box.append(h('div', { className: 'exporter-rule-bank' },
                h('header', {}, h('strong', { text: title }), h('small', { text: description })),
                ...rules.map((rule, index) => createRuleRow(role, group, kind, rule, index, render, markDirty)),
                actionButton(`添加${title}`, () => {
                    rules.push({ id: crypto.randomUUID(), enabled: true, start: '', end: '' });
                    markDirty();
                    render();
                }, { className: 'secondary', dataset: { control: `add-rule-${role}-${kind}` } }),
            ));
        }
        root.append(box);
    }

    function renderRules(root) {
        const section = h('div', { className: 'page-section' });
        section.append(h('div', { className: 'feature-action-bar' },
            h('span', { text: '复制现有清洗规则，或保存当前导出规则。' }),
            actionButton('复制聊天清洗反选规则', () => {
                void run(async () => {
                    await runtime.copyCleanerRules();
                    view.draft = structuredClone(runtime.state.settings);
                    view.dirty = false;
                    notices.show(runtime.state.status, 'success');
                });
            }, { className: 'secondary', dataset: { control: 'copy-cleaner-rules' }, disabled: runtime.state.busy }),
            actionButton('保存规则设置', () => {
                void run(async () => {
                    await runtime.saveSettings(structuredClone(view.draft));
                    view.draft = structuredClone(runtime.state.settings);
                    view.dirty = false;
                    notices.show('聊天导出规则已保存。', 'success');
                });
            }, { className: 'primary', dataset: { control: 'save-rules' }, disabled: runtime.state.busy }),
        ));
        renderRuleGroup(section, 'assistant');
        renderRuleGroup(section, 'user');
        root.append(section);
    }

    function render() {
        if (disposed)
            return;
        const captured = captureFocus(target);
        if (captured)
            pendingFocus = captured;
        const canRestore = captured || target.ownerDocument.activeElement === target.ownerDocument.body;
        const focusSnapshot = canRestore ? pendingFocus : null;
        const pageScroll = target.parentElement?.scrollTop;
        const root = h('section', { className: 'feature-page chat-exporter-page' });
        renderHeader(root);
        if (view.tab === 'rules')
            renderRules(root);
        else if (view.enabled)
            renderExport(root);
        target.replaceChildren(root);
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

    const unsubscribe = runtime.subscribe(requestRender);
    render();
    if (view.enabled) {
        void run(async () => {
            const model = await runtime.refresh();
            adoptModel(model, true);
        });
    }
    return () => {
        disposed = true;
        notices.dispose();
        target.removeEventListener('compositionstart', onCompositionStart);
        target.removeEventListener('compositionend', onCompositionEnd);
        unsubscribe();
        target.replaceChildren();
    };
}
