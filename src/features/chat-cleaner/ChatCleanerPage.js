import { actionButton, callout, featureHeader, featureTabs, h, pagerBar } from '../../ui/dom.js';
import { captureFocus, restoreFocus } from '../../ui/focus-keep.js';
import { errorMessage } from '../../kernel/errors.js';
import { createNoticeController, noticeBanner } from '../../ui/notice.js';
import { confirmDanger } from '../../ui/confirm.js';
import { unsavedChangesGuard } from '../../ui/leave-guard.js';
import { createActionRunner } from '../../ui/run-action.js';

const PAGE_SIZE = 20;
const TABS = [['manual', '手动清洗'], ['rules', '规则设置'], ['auto', '自动清洗'], ['status', '运行状态']];

// 用 <label> 包裹标题与控件：可点击标题聚焦控件，控件也能从标题获得可访问名称。
function settingRow(title, description, control) {
    return h('label', { className: 'setting-row' },
        h('span', {}, h('strong', { text: title }), description ? h('small', { text: description }) : null),
        control,
    );
}

function emptyDisclosures(plan) {
    const bodies = [];
    const candidates = [];
    for (const change of plan?.changes ?? []) {
        for (const swipeIndex of change.emptySwipeIndexes ?? []) {
            if (swipeIndex === null)
                bodies.push(change.messageIndex);
            else
                candidates.push({ messageIndex: change.messageIndex, swipeIndex });
        }
    }
    return { bodies, candidates };
}

function emptySummary({ bodies, candidates }) {
    const parts = [];
    if (bodies.length)
        parts.push(`楼层 ${bodies.join('、')} 的消息正文将变为空字符串`);
    if (candidates.length)
        parts.push(`${candidates.map(item => `楼层 ${item.messageIndex} 候选 ${item.swipeIndex + 1}`).join('、')} 将变为空字符串`);
    return parts;
}

function emptyConfirmTitle({ bodies, candidates }) {
    if (bodies.length && candidates.length)
        return '确认保存空正文与空候选';
    return bodies.length ? '确认保存空消息正文' : '确认保存空候选';
}

function flattenPlan(plan) {
    const items = [];
    for (const change of plan?.changes ?? []) {
        for (const patch of change.bodyPatches) {
            items.push({
                key: `${change.messageIndex}:${String(patch.swipeIndex)}`,
                change,
                swipeIndex: patch.swipeIndex,
                before: patch.before,
                after: patch.after,
            });
        }
        if (change.clearSwipesPatch) {
            items.push({ key: `${change.messageIndex}:swipes`, change, swipeIndex: null,
                before: `[其它候选 ${change.clearSwipesPatch.removedCount} 个及其 swipe_info]`,
                after: '[仅保留当前候选，编号重置为 0]', removedSwipes: change.clearSwipesPatch.removedCount });
        }
        if (!change.bodyPatches.length && change.reasoningPatches.length) {
            items.push({
                key: `${change.messageIndex}:reasoning`,
                change,
                swipeIndex: null,
                before: '[原生 reasoning]',
                after: '[已清空]',
            });
        }
    }
    return items;
}

export function mountChatCleanerPage(target, props) {
    const runtime = props.runtime;
    const view = {
        enabled: props.enabled,
        tab: 'manual',
        keep: 0,
        page: 0,
        expanded: null,
        draft: structuredClone(runtime.state.settings),
        previewKeep: null,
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
    const loadProgressIfEnabled = () => {
        if (!view.enabled)
            return;
        void runtime.loadProgress().catch(() => undefined);
    };

    // 规则草稿只在点“保存规则”时落盘；关闭工作台或切功能前必须问一次。
    props.setLeaveGuard?.(unsavedChangesGuard(target.ownerDocument, {
        isDirty: () => JSON.stringify(view.draft) !== JSON.stringify(runtime.state.settings),
        title: '有未保存的清洗设置',
        message: '规则或自动清洗的改动尚未保存，继续离开不会写入。已保存的设置、世界书和聊天都不受本次离开影响。',
    }));

    const run = createActionRunner({
        notices,
        render: () => render(),
    });

    function renderHeader(root) {
        root.append(featureHeader({
            eyebrow: '聊天数据',
            title: '聊天清洗',
            description: '永久移除明确匹配区段与原生 reasoning，可选择仅保留当前 swipe。',
            toggle: {
                checked: view.enabled,
                control: 'master',
                onChange: next => {
                    void run(async () => {
                        await props.setEnabled(next);
                        view.enabled = next;
                        loadProgressIfEnabled();
                    });
                },
            },
        }));
        root.append(featureTabs(TABS, {
            active: view.tab,
            onSelect: id => {
                view.tab = id;
                render();
            },
        }));
        if (!view.enabled)
            root.append(callout('功能尚未启用。可以先配置规则；启用前不会读取聊天、执行清洗或订阅生成事件。', 'warning'));
        const notice = noticeBanner(notices.current, () => notices.clear(true));
        if (notice)
            root.append(notice);
        if (runtime.state.error)
            root.append(callout(runtime.state.error, 'danger'));
    }

    function renderManual(root) {
        const section = h('div', { className: 'page-section' });
        const keep = h('input', { className: 'number-input', type: 'number', min: 0, step: 1, value: view.keep, dataset: { control: 'manual-keep' } });
        keep.addEventListener('input', () => { view.keep = Number(keep.value); });
        keep.addEventListener('change', render);
        section.append(
            settingRow('分别保留最新消息', 'AI 与用户分别保留 M 条；0 表示扫描全部可处理历史。', keep),
            h('div', { className: 'actions' }, actionButton('扫描并预览', () => {
                void run(async () => {
                    await runtime.previewManual(view.keep);
                    view.page = 0;
                    view.expanded = null;
                    view.previewKeep = view.keep;
                });
            }, { className: 'primary', dataset: { control: 'scan-preview' }, disabled: !view.enabled || runtime.state.busy })),
        );
        const plan = runtime.state.currentPlan;
        if (plan) {
            section.append(h('div', { className: 'stats-grid' }, [
                ['历史楼层', plan.stats.totalMessages],
                ['可处理楼层', plan.stats.eligibleMessages],
                ['明确 system 排除', plan.stats.excludedSystemMessages],
                ['tool 排除', plan.stats.excludedToolMessages],
                ['隐藏纳入', plan.stats.hiddenEligibleMessages],
                ['紧凑纳入', plan.stats.compactEligibleMessages],
                ['扫描楼层', plan.stats.scannedMessages],
                ['修改楼层', plan.stats.changedMessages],
                ['正文删除', plan.stats.bodyRemovedChars],
                ['思考删除', plan.stats.reasoningRemovedChars],
                ['其它候选清除', plan.stats.removedSwipes ?? 0],
                ...(plan.stats.removedAgentStates ? [['关联 Agent 状态', plan.stats.removedAgentStates]] : []),
                ['局部异常楼层', plan.stats.degradedMessages ?? 0],
            ].map(([label, value]) => h('div', {}, h('span', { text: label }), h('strong', { text: String(value) })))));
            if (plan.warnings.length) {
                section.append(h('details', { className: 'callout warning', open: true },
                    h('summary', { text: `预览警告（${plan.warnings.length} 条，请核对局部遗漏及候选清除）` }),
                    h('ul', {}, plan.warnings.map(message => h('li', { text: message }))),
                ));
            }
            const empty = emptyDisclosures(plan);
            const emptyParts = emptySummary(empty);
            const hasEmpty = emptyParts.length > 0;
            const removedSwipes = plan.stats.removedSwipes ?? 0;
            const removedAgentStates = plan.stats.removedAgentStates ?? 0;
            if (hasEmpty)
                section.append(callout(`本次将保存为空字符串：${emptyParts.join('；')}。提交时需要额外危险确认。`, 'danger'));
            const flattened = flattenPlan(plan);
            const pageCount = Math.max(1, Math.ceil(flattened.length / PAGE_SIZE));
            const chatStale = Boolean(runtime.state.stale);
            const stale = chatStale || view.previewKeep !== view.keep;
            if (chatStale)
                section.append(callout('当前聊天已发生变化；请重新扫描并预览后再永久提交。', 'warning'));
            else if (stale)
                section.append(callout('保留数量已变化；请重新扫描后再永久提交。', 'warning'));
            section.append(h('div', { className: 'feature-action-bar' },
                h('span', { text: `本次将修改 ${plan.stats.changedMessages} 个楼层；提交后无法由插件撤销。` }),
                actionButton('永久提交清洗', () => {
                    void run(async () => {
                        const confirmed = await confirmDanger(target.ownerDocument, {
                            title: hasEmpty ? emptyConfirmTitle(empty) : '确认永久清洗',
                            message: `将永久写回当前聊天。${hasEmpty ? `本次将保存为空字符串：${emptyParts.join('；')}。` : ''}${removedSwipes ? `将删除 ${removedSwipes} 个其它候选及其 swipe_info，仅保留当前候选。${removedAgentStates ? `将请求宿主清理 ${removedAgentStates} 个关联的 Agent 持久状态（群聊暂不支持）。` : ''}本工具不会发送 MESSAGE_SWIPE_DELETED 事件。` : ''}${plan.warnings.length ? `有 ${plan.warnings.length} 条警告，请核对上述局部遗漏后继续。` : ''}插件不提供备份或撤销，请先自行备份；删除内容只能从你自己的备份恢复。确定继续吗？`,
                            confirmLabel: '确认永久提交',
                        });
                        if (!confirmed)
                            return;
                        const result = await runtime.commitManual(hasEmpty, plan);
                        view.previewKeep = null;
                        notices.show(runtime.state.status, result.localMirror ? 'success' : 'warning');
                    });
                }, { className: 'danger-button', dataset: { control: 'commit-clean' }, disabled: stale || runtime.state.busy || plan.changes.length === 0 }),
            ));
            view.page = Math.min(view.page, pageCount - 1);
            const visible = flattened.slice(view.page * PAGE_SIZE, (view.page + 1) * PAGE_SIZE);
            section.append(h('div', { className: 'preview-list' }, visible.map(item => {
                const row = actionButton('', () => {
                    view.expanded = view.expanded === item.key ? null : item.key;
                    render();
                }, { className: 'preview-row', dataset: { control: `preview-row:${item.key}` } });
                row.append(
                    h('span', { text: `楼层 ${item.change.messageIndex} · ${item.swipeIndex === null ? '当前正文/思考' : `swipe ${item.swipeIndex + 1}`}` }),
                    h('b', { text: item.removedSwipes ? `清除 ${item.removedSwipes} 个候选` : `-${item.before.length - item.after.length} 字符` }),
                );
                if (view.expanded === item.key)
                    row.append(h('div', { className: 'diff-grid' }, h('pre', { text: item.before }), h('pre', { text: item.after })));
                return row;
            })));
            section.append(pagerBar({
                page: view.page,
                pageCount,
                onPrevious: () => { view.page -= 1; render(); },
                onNext: () => { view.page += 1; render(); },
            }));
        }
        root.append(section);
    }

    function renderRules(root) {
        const section = h('div', { className: 'page-section' });
        const reasoning = h('input', { type: 'checkbox', checked: view.draft.deleteNativeReasoning, dataset: { control: 'delete-reasoning' } });
        reasoning.addEventListener('change', () => { view.draft.deleteNativeReasoning = reasoning.checked; });
        const clearSwipes = h('input', { type: 'checkbox', checked: view.draft.clearSwipes, dataset: { control: 'clear-swipes' } });
        clearSwipes.addEventListener('change', () => { view.draft.clearSwipes = clearSwipes.checked; });
        section.append(h('div', { className: 'feature-action-bar' },
            h('span', { text: '保存正文、reasoning 与候选清洗设置。' }),
            actionButton('保存规则', () => {
                void run(async () => {
                    await runtime.saveSettings(structuredClone(view.draft));
                    notices.show('设置已保存。自动清洗已启用时会立即按当前聊天更新基线。', 'success');
                });
            }, { className: 'primary', dataset: { control: 'save-rules' }, disabled: runtime.state.busy })));
        section.append(
            settingRow('删除原生 reasoning', '按酒馆原生行为清空明文及展示状态，保留 signature、native 与未知字段。', reasoning),
            settingRow('清除其它 swipes（仅保留当前候选）', '默认关闭；适用于手动和自动清洗范围内的 AI/用户楼层，不受正文规则开关影响。永久删除其它候选及其 swipe_info，并标记聊天已修改、清理关联 Agent 持久状态（群聊暂不支持），当前正文保留，编号重置为 0；不发送 MESSAGE_SWIPE_DELETED 事件。请先自行备份，插件无法撤销。', clearSwipes),
        );
        for (const groupName of ['assistant', 'user']) {
            const group = view.draft[groupName];
            const enabled = h('input', { type: 'checkbox', checked: group.enabled, dataset: { control: `group-${groupName}-enabled` } });
            enabled.addEventListener('change', () => { group.enabled = enabled.checked; });
            const box = h('div', { className: 'rule-group' },
                h('div', { className: 'rule-heading' },
                    h('div', {}, h('h3', { text: groupName === 'assistant' ? 'AI 正文规则' : '用户正文规则' }), h('small', { text: '与另一角色完全独立，按列表顺序执行。' })),
                    h('label', {}, enabled, ' 启用'),
                ),
            );
            group.rules.forEach((rule, index) => {
                const ruleName = groupName === 'assistant' ? 'AI 正文' : '用户正文';
                const ruleKey = `rule-${groupName}-${rule.id ?? index}`;
                const ruleEnabled = h('input', { type: 'checkbox', checked: rule.enabled, dataset: { control: `${ruleKey}-enabled` }, attrs: { 'aria-label': `启用第 ${index + 1} 条${ruleName}规则` } });
                ruleEnabled.addEventListener('change', () => { rule.enabled = ruleEnabled.checked; });
                const start = h('input', { value: rule.start, placeholder: '开始标记（可单独使用）', dataset: { control: `${ruleKey}-start` }, attrs: { 'aria-label': `第 ${index + 1} 条${ruleName}规则的开始标记` } });
                start.addEventListener('input', () => { rule.start = start.value; });
                start.addEventListener('compositionend', () => { rule.start = start.value; });
                const end = h('input', { value: rule.end, placeholder: '结束标记（可单独使用）', dataset: { control: `${ruleKey}-end` }, attrs: { 'aria-label': `第 ${index + 1} 条${ruleName}规则的结束标记` } });
                end.addEventListener('input', () => { rule.end = end.value; });
                end.addEventListener('compositionend', () => { rule.end = end.value; });
                const row = h('div', { className: 'rule-row' },
                    ruleEnabled, start, end,
                    actionButton('↑', () => {
                        if (index > 0) {
                            const [moved] = group.rules.splice(index, 1);
                            group.rules.splice(index - 1, 0, moved);
                            render();
                        }
                    }, { ariaLabel: `上移第 ${index + 1} 条${ruleName}规则`, dataset: { control: `${ruleKey}-up` }, disabled: index === 0 }),
                    actionButton('↓', () => {
                        if (index + 1 < group.rules.length) {
                            const [moved] = group.rules.splice(index, 1);
                            group.rules.splice(index + 1, 0, moved);
                            render();
                        }
                    }, { ariaLabel: `下移第 ${index + 1} 条${ruleName}规则`, dataset: { control: `${ruleKey}-down` }, disabled: index + 1 >= group.rules.length }),
                    actionButton('删除', () => { group.rules.splice(index, 1); render(); }, { ariaLabel: `删除第 ${index + 1} 条${ruleName}规则`, dataset: { control: `${ruleKey}-delete` } }),
                );
                if (!rule.start || !rule.end)
                    row.append(h('small', { className: 'risk', text: '单边规则会删除到正文边界，请仔细预览。' }));
                box.append(row);
            });
            box.append(actionButton('添加字面规则', () => {
                group.rules.push({ id: crypto.randomUUID(), enabled: true, start: '', end: '' });
                render();
            }, { className: 'secondary', dataset: { control: `add-rule-${groupName}` } }));
            section.append(box);
        }
        root.append(section);
    }

    function renderAuto(root) {
        const section = h('div', { className: 'page-section' });
        const enabled = h('input', { type: 'checkbox', checked: view.draft.auto.enabled, dataset: { control: 'auto-enabled' } });
        enabled.addEventListener('change', () => { view.draft.auto.enabled = enabled.checked; });
        const keepAssistant = h('input', { className: 'number-input', type: 'number', min: 1, value: view.draft.auto.keepAssistant, dataset: { control: 'auto-keep-assistant' } });
        keepAssistant.addEventListener('input', () => { view.draft.auto.keepAssistant = Number(keepAssistant.value); });
        const keepUser = h('input', { className: 'number-input', type: 'number', min: 1, value: view.draft.auto.keepUser, dataset: { control: 'auto-keep-user' } });
        keepUser.addEventListener('input', () => { view.draft.auto.keepUser = Number(keepUser.value); });
        section.append(h('div', { className: 'feature-action-bar' },
            h('span', { text: '保存自动清洗开关与保留数量。' }),
            actionButton('保存自动清洗设置', () => {
                void run(async () => {
                    await runtime.saveSettings(structuredClone(view.draft));
                    notices.show('设置已保存。自动清洗已启用时会立即按当前聊天更新基线。', 'success');
                });
            }, { className: 'primary', dataset: { control: 'save-auto' }, disabled: runtime.state.busy })));
        section.append(
            settingRow('生成结束后自动增量清洗', '启用或规则变化时立即建立当前聊天基线，不回扫旧历史；生成期间无法建立时会提示，并从下一次生成结束建立基线。', enabled),
            settingRow('保留最新 AI 消息', '', keepAssistant),
            settingRow('保留最新用户消息', '', keepUser),
        );
        root.append(section);
    }

    function renderStatus(root) {
        const progress = runtime.state.progress;
        root.append(h('div', { className: 'page-section' },
            h('div', { className: 'status-card' }, h('strong', { text: '最近状态' }), h('p', { text: runtime.state.status })),
            h('div', { className: 'status-card' }, h('strong', { text: '当前聊天断点（绝对索引）' }), h('p', {
                text: !view.enabled ? '功能启用后读取当前聊天断点。' : progress ? `AI 已处理至 ${progress.assistantThrough} · 用户已处理至 ${progress.userThrough} · ${progress.lastSuccessfulAt ?? '尚未成功清洗'}` : '尚未读取。',
            })),
            h('div', { className: 'actions' },
                actionButton('重置当前聊天断点', () => { void run(async () => {
                    const result = await runtime.resetProgress();
                    notices.show(runtime.state.status, result.localMirror ? 'success' : 'warning');
                }); }, { className: 'secondary', dataset: { control: 'reset-progress' }, disabled: !view.enabled }),
                actionButton('重置清洗设置', () => { void run(async () => { await runtime.resetSettings(); view.draft = structuredClone(runtime.state.settings); notices.show('聊天清洗设置已重置。', 'success'); }); }, { className: 'secondary', dataset: { control: 'reset-settings' } }),
            ),
        ));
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
        const root = h('section', { className: 'feature-page' });
        renderHeader(root);
        if (view.tab === 'manual')
            renderManual(root);
        else if (view.tab === 'rules')
            renderRules(root);
        else if (view.tab === 'auto')
            renderAuto(root);
        else
            renderStatus(root);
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
    loadProgressIfEnabled();
    return () => {
        notices.dispose();
        disposed = true;
        target.removeEventListener('compositionstart', onCompositionStart);
        target.removeEventListener('compositionend', onCompositionEnd);
        unsubscribe();
        target.replaceChildren();
    };
}
