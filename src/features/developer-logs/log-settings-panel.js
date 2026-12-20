import { actionButton, callout, h } from '../../ui/dom.js';
import { createSettingsForm } from './settings-form.js';

export function createLogSettingsPanel({ draft, maxMiB, onEdit, onReset, onSave, onClear }) {
    const privacyWarning = h('div');
    let fullShown;
    const settings = createSettingsForm({ draft, maxMiB, onEdit });
    const used = h('span');
    const sessionCount = h('span');
    const hostCapture = h('span', { text: '宿主 console 捕获：请在宿主设置中查看' });
    const element = h('section', {
        className: 'log-settings-panel',
        attrs: { role: 'tabpanel', 'aria-label': '日志会话与设置' },
    },
        privacyWarning,
        settings.element,
        h('div', { className: 'log-summary' }, used, sessionCount, hostCapture),
        h('div', { className: 'actions' },
            actionButton('重置设置', onReset, { className: 'secondary', dataset: { control: 'reset-settings' } }),
            actionButton('保存设置', onSave, { className: 'primary', dataset: { control: 'save-settings' } }),
        ),
        h('div', { className: 'log-session-settings' },
            h('p', { text: '清空日志会永久删除 TT-Toolkit 的全部日志会话。' }),
            actionButton('清空日志', onClear, { className: 'danger-button', dataset: { control: 'clear' } }),
        ),
    );
    return {
        element,
        apply(settingsDraft, capacity) {
            settings.apply(settingsDraft, capacity);
        },
        renderStatus({ privacyMode, usedText, sessionCountText }) {
            const full = privacyMode === 'full';
            if (full !== fullShown) {
                fullShown = full;
                privacyWarning.replaceChildren(...(full ? [callout('完整模式会记录相关聊天正文、规则和 before/after，导出文件可能包含敏感内容。', 'danger')] : []));
            }
            if (used.textContent !== usedText)
                used.textContent = usedText;
            if (sessionCount.textContent !== sessionCountText)
                sessionCount.textContent = sessionCountText;
        },
    };
}
