import { actionButton, callout, h } from '../../ui/dom.js';

export function option(value, text, selected = false) {
    return h('option', { value, text, selected });
}

export function setText(element, text) {
    if (element.textContent !== text)
        element.textContent = text;
}

// 使用锚点保持原有 grid 布局，仅替换发生变化的提示，不移动相邻控件。
export function slot(document) {
    const anchor = document.createComment('log-slot');
    let nodes = [];
    let shown;
    return {
        anchor,
        update(key, build) {
            if (key === shown)
                return;
            shown = key;
            nodes.forEach(node => node.remove());
            nodes = build().filter(Boolean);
            anchor.before(...nodes);
        },
    };
}

export function logActionStatus(notice) {
    if (!notice)
        return null;
    const kind = notice.kind;
    return h('div', {
        className: `log-action-status ${kind}`,
        text: notice.text,
        attrs: { role: 'status', 'aria-live': kind === 'error' ? 'assertive' : 'polite' },
    });
}

export function runtimeWarningNodes(issues, onRetry) {
    return issues.map(issue => {
        const node = callout(issue.message, issue.kind);
        if (!issue.retry)
            return node;
        const retry = actionButton('重新探测', () => {
            retry.disabled = true;
            void onRetry().finally(() => {
                if (retry.isConnected)
                    retry.disabled = false;
            });
        }, { className: 'secondary', dataset: { control: 'retry-host-logs' } });
        node.append(retry);
        return node;
    });
}

export function optionUpdater(select, emptyLabel) {
    let previousOptions;
    return (options, selected) => {
        const key = JSON.stringify(options);
        if (previousOptions !== key) {
            previousOptions = key;
            select.replaceChildren(option('', emptyLabel), ...options.map(([value, label]) => option(value, label)));
        }
        const value = options.some(([value]) => value === selected) ? selected : '';
        if (select.value !== value)
            select.value = value;
    };
}
