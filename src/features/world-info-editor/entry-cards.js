import { actionButton, h } from '../../ui/dom.js';
import { confirmDanger } from '../../ui/confirm.js';
import { estimateTokens, POSITION_OPTIONS } from './schema.js';

export const LIST_PAGE_SIZE = 50;

// 左侧条目卡片列表。结构异常的条目只禁用这一行的编辑，整本世界书仍可浏览。
export function createEntryCards({ runtime, view, target, runNavigating }) {
    function renderCards(list, pager = null) {
        const entries = runtime.getFilteredEntries();
        const pageCount = Math.max(1, Math.ceil(entries.length / LIST_PAGE_SIZE));
        const page = Math.min(Math.max(0, Number.isInteger(view.listPage) ? view.listPage : 0), pageCount - 1);
        view.listPage = page;
        const start = page * LIST_PAGE_SIZE;
        const visible = entries.slice(start, start + LIST_PAGE_SIZE);
        list.replaceChildren(...(visible.length
            ? visible.map(entry => renderEntryCard(entry))
            : [h('div', { className: 'wie-empty-hint', text: '未找到匹配的条目。' })]));
        if (pager) {
            pager.update(page, pageCount);
            pager.element.hidden = pageCount <= 1;
        }
    }

    function renderBrokenEntryCard(entry) {
        const key = entry.uid;
        const removeBtn = actionButton('删除', () => {
            void runNavigating(async () => {
                const confirmedTarget = {
                    world: runtime.state.selectedWorld,
                    value: runtime.state.worldData?.entries?.[key],
                };
                const confirmed = await confirmDanger(target.ownerDocument, {
                    title: `确认删除结构异常的条目 #${key}`,
                    message: '只会从世界书文件中移除这一条。删除无法撤销，如需保留原数据，请先自行备份世界书。',
                    confirmLabel: '删除条目',
                });
                if (confirmed)
                    await runtime.deleteEntry(key, { confirmedTarget });
            });
        }, { className: 'danger-button' });
        const repairBtn = entry.uidMismatch ? actionButton('修复 UID', () => {
            void runNavigating(async () => {
                const confirmedTarget = {
                    world: runtime.state.selectedWorld,
                    value: runtime.state.worldData?.entries?.[key],
                };
                const confirmed = await confirmDanger(target.ownerDocument, {
                    title: `确认修复条目 #${key} 的 UID`,
                    message: `条目在文件中的键为 #${key}，内部 uid 字段为 ${String(entry.entryUid)}。修复只会把内部 uid 改为与键一致，不修改其它字段。如需保留原数据，请先自行备份世界书。`,
                    confirmLabel: '修复 UID',
                    confirmClass: 'primary',
                });
                if (confirmed)
                    await runtime.repairEntryUid(key, { confirmedTarget });
            });
        }, { className: 'secondary' }) : null;
        return h('article', { className: 'wie-card wie-card-broken', dataset: { uid: String(key) } },
            h('div', { className: 'wie-card-head' },
                h('div', { className: 'wie-card-title-group' },
                    h('span', { className: 'wie-card-uid', text: `#${key}` }),
                    h('strong', { className: 'wie-card-title', text: entry.comment || '(未命名条目)' }),
                ),
                h('div', { style: 'display: flex; gap: 6px; flex-wrap: wrap;' }, repairBtn, removeBtn),
            ),
            h('div', { className: 'wie-card-keys' },
                entry.uidMismatch
                    ? h('span', { className: 'wie-tag', text: '结构异常（UID 不一致）' })
                    : h('span', { className: 'wie-tag', text: '结构异常，无法在编辑器中修改' }),
                entry.uidMismatch
                    ? h('span', { className: 'wie-tag', text: `内部 uid 字段：${String(entry.entryUid)}` })
                    : null,
            ),
        );
    }

    function renderEntryCard(entry) {
        const state = runtime.state;
        if (entry.broken)
            return renderBrokenEntryCard(entry);
        const isSelected = state.selectedUid !== null && String(state.selectedUid) === String(entry.uid);
        const isDisabled = entry.disable;

        const card = h('article', {
            className: `wie-card${isSelected ? ' active' : ''}${isDisabled ? ' disabled' : ''}`,
            dataset: { uid: String(entry.uid) },
        });

        // 迷你内联开关
        const switchInput = h('input', { type: 'checkbox', checked: !isDisabled, attrs: { 'aria-label': `启用条目 #${entry.uid}` } });
        switchInput.addEventListener('change', event => {
            event.stopPropagation();
            void runNavigating(async () => {
                await runtime.toggleEntryActive(entry.uid, switchInput.checked);
            });
        });
        const miniSwitch = h('label', { className: 'wie-mini-switch' },
            switchInput,
            h('span', { className: 'wie-mini-slider' }),
        );
        miniSwitch.addEventListener('click', e => e.stopPropagation());

        const head = h('div', { className: 'wie-card-head' },
            h('div', { className: 'wie-card-title-group' },
                h('span', { className: 'wie-card-uid', text: `#${entry.uid}` }),
                h('strong', { className: 'wie-card-title', text: entry.comment || '(未命名条目)' }),
            ),
            miniSwitch,
        );

        // 关键词预览
        const keysContainer = h('div', { className: 'wie-card-keys' });
        const primaryPreview = (entry.key || []).slice(0, 3);
        for (const k of primaryPreview) {
            keysContainer.append(h('span', { className: 'wie-tag', text: String(k) }));
        }
        if (entry.key && entry.key.length > 3) {
            keysContainer.append(h('span', { className: 'wie-tag', text: `+${entry.key.length - 3}` }));
        }
        if (entry.selective && entry.keysecondary && entry.keysecondary.length > 0) {
            keysContainer.append(h('span', { className: 'wie-tag secondary', text: `& ${entry.keysecondary[0]}` }));
        }

        // 底部徽章
        const badges = h('div', { className: 'wie-badges' });
        if (entry.hasImage) {
            badges.append(h('span', { className: 'wie-badge wie-badge-image', text: '图片' }));
        }
        else if (entry.imageInvalid) {
            badges.append(h('span', { className: 'wie-badge wie-badge-disabled', text: '图片异常' }));
        }
        if (entry.constant) {
            badges.append(h('span', { className: 'wie-badge wie-badge-constant', text: '常驻' }));
        }
        if (entry.position === 4) {
            badges.append(h('span', { className: 'wie-badge wie-badge-depth', text: `@D ${entry.depth ?? 4}` }));
        }
        else {
            const posOption = POSITION_OPTIONS.find(p => p.value === entry.position);
            badges.append(h('span', { className: 'wie-badge wie-badge-pos', text: posOption?.label?.split(' ')[0] ?? '位置' }));
        }
        if (isDisabled) {
            badges.append(h('span', { className: 'wie-badge wie-badge-disabled', text: '禁用' }));
        }

        const foot = h('div', { className: 'wie-card-foot' },
            badges,
            h('span', { text: `~${estimateTokens(entry.content)} T` }),
        );

        card.append(head, keysContainer, foot);
        card.addEventListener('click', () => {
            void runNavigating(async () => {
                await runtime.selectEntry(entry.uid);
                view.mobileSubView = 'edit';
            });
        });

        return card;
    }

    return { renderCards };
}
