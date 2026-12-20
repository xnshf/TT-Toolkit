import { errorKind, errorMessage, ToolkitError } from '../../kernel/errors.js';
import { sha256Hex } from '../../kernel/hash.js';
import { WORLD_INFO_LORE_LISTS, worldInfoSnapshotFailureData } from '../../kernel/world-info.js';
import { detectPromptTemplateEntry } from './dynamic-template.js';
import { createPresetSource, createWorldInfoSource, isAnalyzable, isConstantWorldInfoEntry, isUnsupported } from './sources.js';

const INCOMPLETE_REASONS = new Set(['prepare_failed', 'trigger_failed', 'macro_expand_failed']);

function pushIncomplete(incomplete, sourceType, item) {
    const reason = INCOMPLETE_REASONS.has(item?.reason) ? item.reason : 'unknown';
    const label = typeof item?.label === 'string' ? item.label.slice(0, 200) : '';
    incomplete.push({ sourceType: sourceType === 'world-info' ? 'world-info' : 'preset', reason, label });
}

// 从宿主读取预设与世界书正文，组装成本轮的来源快照。纯读取，不写任何状态。
async function collectPresetSources(host, sources, incomplete) {
    const raw = await host.getPromptConflictPresetSources();
    const presetInputs = Array.isArray(raw) ? raw : raw?.sources;
    if (!Array.isArray(presetInputs))
        throw new ToolkitError('PROMPT_CONFLICT_SOURCES_INVALID', '宿主预设来源收集结果结构无效，无法读取当前预设。');
    if (Array.isArray(raw?.incomplete)) {
        for (const item of raw.incomplete)
            pushIncomplete(incomplete, 'preset', item);
    }
    for (const input of presetInputs) {
        const identifierDigest = await sha256Hex(input.identifier);
        const contentDigest = await sha256Hex(input.content);
        const source = createPresetSource({
            identifierDigest,
            label: input.label,
            role: input.role,
            position: input.position,
            order: input.order,
            content: input.content,
            contentDigest,
        });
        source.dynamic = detectPromptTemplateEntry({ content: input.content, comment: '' }).detected;
        source.suppressedForCurrentChat = false;
        sources.push(source);
    }
}

async function collectWorldInfoSources(host, records, sources, incomplete, log) {
    const groups = await host.getMountedWorldInfoEntries();
    for (const listName of WORLD_INFO_LORE_LISTS) {
        for (const entry of groups[listName] ?? []) {
            if (!isConstantWorldInfoEntry(entry))
                continue;
            if (typeof host.expandPromptConflictSourceMacrosStrict !== 'function')
                throw new ToolkitError('HOST_EXPORT_MISSING', '宿主缺少冲突检测宏展开接口。');
            const worldDigest = await sha256Hex(String(entry.world ?? ''));
            const rawContent = String(entry.content ?? '');
            const rawContentDigest = await sha256Hex(rawContent);
            const label = String(entry.comment ?? `条目 ${String(entry.uid)}`);
            let expanded = rawContent;
            let unanalyzableReason = '';
            try {
                expanded = await host.expandPromptConflictSourceMacrosStrict(rawContent);
                if (typeof expanded !== 'string')
                    throw new ToolkitError('PROMPT_CONFLICT_MACRO_FAILED', '世界书条目宏展开结果无效，无法安全检测该条目。', { reason: 'invalid-result' });
            }
            catch (error) {
                log?.warn('prompt_conflict.macro_expand_failed', {
                    data: { sourceType: 'world-info', operation: 'snapshot.macro-expand', ...errorKind(error) },
                });
                unanalyzableReason = 'macro_expand_failed';
                pushIncomplete(incomplete, 'world-info', { reason: 'macro_expand_failed', label });
                expanded = rawContent;
            }
            const contentDigest = await sha256Hex(expanded);
            const source = createWorldInfoSource({
                worldDigest,
                uid: entry.uid,
                worldName: String(entry.world ?? ''),
                label,
                position: Number(entry.position ?? 0),
                order: Number(entry.order ?? 0),
                content: expanded,
                contentDigest,
                rawContentDigest,
            });
            source.dynamic = detectPromptTemplateEntry(entry).detected;
            if (unanalyzableReason)
                source.unanalyzableReason = unanalyzableReason;
            source.suppressedForCurrentChat = records.some(record =>
                record.worldDigest === worldDigest
                && typeof record.uid === typeof entry.uid
                && record.uid === entry.uid
                && record.contentDigest === rawContentDigest);
            sources.push(source);
        }
    }
}

export async function collectSources(host, records, log) {
    const sources = [];
    const incomplete = [];
    await collectPresetSources(host, sources, incomplete);
    await collectWorldInfoSources(host, records, sources, incomplete, log);
    return { sources, incomplete };
}

export function invalidateSourceSnapshot(runtime) {
    runtime.mutable.snapshot = null;
    runtime.mutable.selectedSourceIds = new Set();
    runtime.mutable.reportStale = Boolean(runtime.mutable.report);
    runtime.mutable.status = '';
}

export function recordSnapshotReadFailure(runtime, error) {
    runtime.mutable.error = errorMessage(error);
    const sourceFailure = worldInfoSnapshotFailureData(error);
    if (sourceFailure) {
        invalidateSourceSnapshot(runtime);
        runtime.log?.warn('snapshot.refresh_failed', { data: { operation: 'snapshot.refresh', ...sourceFailure,
            outcome: 'detection-blocked' } });
        return;
    }
    runtime.log?.error('snapshot.refresh_failed', {
        data: { operation: 'snapshot.refresh', ...errorKind(error) },
        sensitive: { error },
    });
}

// 沿用上一轮的勾选：仍然可检测且此前被勾选的保持勾选，新出现的可检测来源默认勾选。
export function applyPreviousSelection(sources, previous) {
    for (const source of sources)
        source.enabledForDetection = previous.get(source.sourceId) === true && isAnalyzable(source);
    for (const source of sources) {
        if (isAnalyzable(source) && !previous.has(source.sourceId))
            source.enabledForDetection = true;
    }
}

export function summarizeSources(sources) {
    return {
        analyzable: sources.filter(isAnalyzable).length,
        suppressed: sources.filter(source => source.suppressedForCurrentChat).length,
        unsupported: sources.filter(isUnsupported).length,
    };
}
