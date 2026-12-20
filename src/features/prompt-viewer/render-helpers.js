import { h } from '../../ui/dom.js';
import { SOURCE_LABELS, TRIGGER_LABELS, WORLD_POSITION_LABELS } from './model.js';

function escapeRegex(value) {
    return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

export function highlightedText(text, query) {
    const fragment = document.createDocumentFragment();
    if (!query) {
        fragment.append(document.createTextNode(text));
        return fragment;
    }
    const matcher = new RegExp(escapeRegex(query), 'giu');
    let cursor = 0;
    for (const match of text.matchAll(matcher)) {
        const index = match.index ?? 0;
        if (index > cursor)
            fragment.append(document.createTextNode(text.slice(cursor, index)));
        fragment.append(h('mark', { text: match[0] }));
        cursor = index + match[0].length;
    }
    if (cursor < text.length)
        fragment.append(document.createTextNode(text.slice(cursor)));
    return fragment;
}

export function itemKey(kind, item) {
    return `${kind}:${item.order}:${item.identifier}`;
}

export function itemState(view, key) {
    const override = view.itemStates.get(key);
    if (override === 'expanded')
        return 'full';
    if (view.expandAll === 'full')
        return 'full';
    if (view.expandAll === 'hidden')
        return 'hidden';
    if (override)
        return override;
    return view.settings?.defaultCollapsed === false ? 'full' : 'preview';
}

export function sourceBadge(source) {
    return h('span', { className: `prompt-source-badge source-${source}`, text: SOURCE_LABELS[source] ?? source });
}

export function worldEntryLine(entry, index) {
    const position = WORLD_POSITION_LABELS[entry.position] ?? WORLD_POSITION_LABELS.unknown;
    const depth = entry.position === 'depth' && Number.isFinite(entry.depth) ? ` d${entry.depth}` : '';
    return h('div', { className: 'prompt-world-entry' },
        h('span', { className: 'prompt-world-index', text: `#${index + 1}` }),
        h('strong', { text: entry.comment || String(entry.uid) }),
        entry.world ? h('span', { className: 'prompt-world-book', text: entry.world }) : null,
        h('span', { className: 'prompt-world-position', text: `${position}${depth}` }),
        h('span', { className: 'prompt-world-trigger', text: TRIGGER_LABELS[entry.trigger] ?? entry.trigger }),
        entry.role ? h('span', { className: 'prompt-world-role', text: entry.role }) : null,
    );
}

export function modelParts(snapshot, info) {
    const model = snapshot?.model ?? (info ? { name: info.model, source: info.source } : null);
    const parts = [];
    parts.push(model?.name ? `模型：${model.name}` : '模型：未知');
    if (model?.source)
        parts.push(`来源：${model.source}`);
    const budget = snapshot?.tokenBudget ?? info?.tokenBudget ?? null;
    if (budget && Number.isFinite(budget.maxContext) && Number.isFinite(budget.maxTokens)) {
        const usable = budget.maxContext - budget.maxTokens;
        if (usable > 0)
            parts.push(`可用上下文：${usable} tokens`);
    }
    if (snapshot)
        parts.push(`本轮 token：${snapshot.tokenTotal}`);
    return parts;
}
