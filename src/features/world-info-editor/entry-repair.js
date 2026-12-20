import { ToolkitError } from '../../kernel/errors.js';
import { sameJsonValue } from '../../kernel/snapshot.js';
import { entryUidMismatch, isEditorEntry, normalizeEntryKey } from './schema.js';

// 条目对象里的 uid 字段与 entries 键不一致时，只允许按确认后的目标修复 uid。
export async function repairEntryUid(runtime, uid, { confirmedTarget } = {}) {
    const key = normalizeEntryKey(uid);
    if (runtime.state.selectedUid === null || String(key) !== String(runtime.state.selectedUid))
        await runtime.flush();
    else
        runtime.cancelTimer();
    let stage = 'validate-target';
    const checkTarget = (entries, world) => {
        if (!Object.hasOwn(entries, key))
            throw new ToolkitError('WORLD_INFO_ENTRY_MISSING', '条目不存在，请刷新列表。');
        const raw = entries[key];
        if (!isEditorEntry(raw))
            throw new ToolkitError('WORLD_INFO_ENTRY_INVALID', '该条目结构异常，无法通过 UID 修复；可删除后用外部工具修复世界书。');
        if (!entryUidMismatch(raw, key))
            throw new ToolkitError('WORLD_INFO_ENTRY_UID_MATCHES', '条目的 UID 已与键一致，无需修复；请刷新列表。');
        if (confirmedTarget && (confirmedTarget.world !== world || !sameJsonValue(confirmedTarget.value, raw)))
            throw new ToolkitError('WORLD_INFO_REPAIR_STALE', '确认后目标条目已变化，没有修复；请刷新并重新确认。');
    };
    try {
        checkTarget(runtime.state.worldData?.entries ?? {}, runtime.state.selectedWorld);
        stage = 'commit';
        await runtime.commit((data, name) => {
            checkTarget(data.entries, name);
            data.entries[key].uid = key;
        });
    }
    catch (error) {
        runtime.log?.warn('world_info.entry_repair_failed', {
            data: {
                operation: 'repair_entry_uid', stage,
                kind: error instanceof ToolkitError ? error.code : 'unknown',
                outcome: 'repair-not-confirmed', nextAction: 'reload-and-review',
            },
        });
        throw error;
    }
}
