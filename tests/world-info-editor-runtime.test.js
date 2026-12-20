import { describe, expect, it, vi } from 'vitest';
import { WorldInfoEditorRuntime } from '../src/features/world-info-editor/runtime.js';
import { entryUidMismatch, normalizeEntryKey } from '../src/features/world-info-editor/schema.js';

function createMockHost(worlds = {}) {
    const dataStore = structuredClone(worlds);
    const globalStore = {};
    const handlers = new Map();
    return {
        listWorldInfoNames: vi.fn(() => Object.keys(dataStore)),
        activeWorldInfoBindings: vi.fn(() => [
            { name: 'LoreChat', source: 'chat' },
            { name: 'LoreChar', source: 'character' },
        ]),
        loadWorldInfoFresh: vi.fn(async name => structuredClone(dataStore[name] ?? null)),
        saveWorldInfo: vi.fn(async (name, data) => {
            dataStore[name] = structuredClone(data);
        }),
        globalGet: vi.fn(async key => structuredClone(globalStore[key])),
        globalSet: vi.fn(async (key, value) => { globalStore[key] = structuredClone(value); }),
        globalDelete: vi.fn(async key => { delete globalStore[key]; }),
        onHostEvent: vi.fn((name, handler) => {
            const list = handlers.get(name) ?? [];
            list.push(handler);
            handlers.set(name, list);
            return () => {
                const current = handlers.get(name) ?? [];
                const index = current.indexOf(handler);
                if (index >= 0) current.splice(index, 1);
            };
        }),
        emitHostEvent: (name, ...args) => {
            for (const handler of [...(handlers.get(name) ?? [])]) handler(...args);
        },
        _store: dataStore,
        _global: globalStore,
    };
}

describe('WorldInfoEditorRuntime', () => {
    it('initializes and selects world matching chat binding by default', async () => {
        const host = createMockHost({
            LoreGlobal: { entries: {} },
            LoreChat: {
                entries: {
                    1: { uid: 1, comment: '条目一', key: ['词一'], content: '正文一', constant: true },
                    2: { uid: 2, comment: '条目二', key: ['词二'], content: '正文二', disable: true },
                },
            },
        });
        const runtime = new WorldInfoEditorRuntime(host);
        await runtime.init();

        expect(runtime.state.selectedWorld).toBe('LoreChat');
        expect(runtime.state.selectedUid).toBe(1);
        expect(runtime.state.currentDraft?.comment).toBe('条目一');
        expect(runtime.state.dirty).toBe(false);
    });

    it('refreshes chat bindings and switches the preferred book on CHAT_CHANGED when no draft exists', async () => {
        const host = createMockHost({
            LoreA: { entries: { 1: { uid: 1, comment: 'A', content: 'a' } } },
            LoreB: { entries: { 1: { uid: 1, comment: 'B', content: 'b' } } },
        });
        host.activeWorldInfoBindings.mockReturnValue([{ name: 'LoreA', source: 'chat' }]);
        const runtime = new WorldInfoEditorRuntime(host);
        await runtime.init();
        expect(runtime.state.selectedWorld).toBe('LoreA');

        host.activeWorldInfoBindings.mockReturnValue([{ name: 'LoreB', source: 'chat' }]);
        host.emitHostEvent('CHAT_CHANGED');
        await runtime.chatChangedTask;
        expect(runtime.state.activeBindings).toEqual([{ name: 'LoreB', source: 'chat' }]);
        expect(runtime.state.selectedWorld).toBe('LoreB');
        expect(runtime.state.currentDraft.comment).toBe('B');
    });

    it('refreshes bindings on CHAT_CHANGED but keeps a dirty book, draft and emits a notice', async () => {
        const host = createMockHost({
            LoreA: { entries: { 1: { uid: 1, comment: 'A', content: 'a' } } },
            LoreB: { entries: { 1: { uid: 1, comment: 'B', content: 'b' } } },
        });
        host.activeWorldInfoBindings.mockReturnValue([{ name: 'LoreA', source: 'chat' }]);
        const runtime = new WorldInfoEditorRuntime(host);
        await runtime.init();
        runtime.updateDraftField('comment', '未保存草稿');
        const loadsBefore = host.loadWorldInfoFresh.mock.calls.length;

        host.activeWorldInfoBindings.mockReturnValue([{ name: 'LoreB', source: 'chat' }]);
        host.emitHostEvent('CHAT_CHANGED');
        await runtime.chatChangedTask;
        expect(runtime.state.activeBindings).toEqual([{ name: 'LoreB', source: 'chat' }]);
        expect(runtime.state.selectedWorld).toBe('LoreA');
        expect(runtime.state.currentDraft.comment).toBe('未保存草稿');
        expect(runtime.state.dirty).toBe(true);
        expect(runtime.state.chatChangedNotice).toContain('聊天已切换，来源标记已更新');
        expect(host.loadWorldInfoFresh).toHaveBeenCalledTimes(loadsBefore);
        expect(host.saveWorldInfo).not.toHaveBeenCalled();
        expect(runtime.takeChatChangedNotice()).toContain('聊天已切换，来源标记已更新');
        expect(runtime.state.chatChangedNotice).toBe('');
        runtime.cancelTimer();
    });

    it('bounds the autosave debounce with a maximum wait during continuous edits', async () => {
        vi.useFakeTimers();
        try {
            const host = createMockHost({
                TestWorld: { entries: { 1: { uid: 1, comment: '原始', content: '原始', key: [] } } },
            });
            host.activeWorldInfoBindings.mockReturnValue([{ name: 'TestWorld', source: 'chat' }]);
            const runtime = new WorldInfoEditorRuntime(host);
            await runtime.init();

            for (let i = 1; i <= 7; i++) {
                runtime.updateDraftField('content', `编辑${i}`);
                await vi.advanceTimersByTimeAsync(700);
            }
            expect(host.saveWorldInfo).not.toHaveBeenCalled();
            await vi.advanceTimersByTimeAsync(100);
            await vi.advanceTimersByTimeAsync(0);
            expect(host.saveWorldInfo).toHaveBeenCalledTimes(1);
            expect(host._store.TestWorld.entries[1].content).toBe('编辑7');
            expect(runtime.state.dirty).toBe(false);
        }
        finally {
            vi.useRealTimers();
        }
    });

    it('updates draft fields, tracks dirty state and auto-saves on debounce', async () => {
        vi.useFakeTimers();
        try {
            const host = createMockHost({
                TestWorld: {
                    entries: {
                        10: { uid: 10, comment: '原始标题', key: ['主词'], content: '原正文' },
                    },
                },
            });
            host.activeWorldInfoBindings.mockReturnValue([{ name: 'TestWorld', source: 'chat' }]);

            const runtime = new WorldInfoEditorRuntime(host);
            await runtime.init();

            runtime.updateDraftField('comment', '修改后标题');
            expect(runtime.state.dirty).toBe(true);
            expect(runtime.state.saveStatus).toBe('unsaved');
            expect(runtime.state.currentDraft.comment).toBe('修改后标题');

            // 尚未触发定时器前未写入
            expect(host.saveWorldInfo).not.toHaveBeenCalled();

            // 前进 1000ms 触发防抖自动保存
            await vi.advanceTimersByTimeAsync(1100);

            expect(host.saveWorldInfo).toHaveBeenCalledWith('TestWorld', expect.any(Object));
            expect(runtime.state.dirty).toBe(false);
            expect(runtime.state.saveStatus).toBe('saved_auto');
            expect(host._store.TestWorld.entries[10].comment).toBe('修改后标题');
        }
        finally {
            vi.useRealTimers();
        }
    });

    it('flushes unsaved draft immediately when manually saving or switching entries', async () => {
        const host = createMockHost({
            TestWorld: {
                entries: {
                    1: { uid: 1, comment: '条目一', key: [], content: '正文一' },
                    2: { uid: 2, comment: '条目二', key: [], content: '正文二' },
                },
            },
        });
        host.activeWorldInfoBindings.mockReturnValue([{ name: 'TestWorld', source: 'chat' }]);

        const runtime = new WorldInfoEditorRuntime(host);
        await runtime.init();

        runtime.updateDraftField('content', '新正文内容');
        expect(runtime.state.dirty).toBe(true);

        // 切换条目时应自动 flush 保存条目一
        await runtime.selectEntry(2);

        expect(host.saveWorldInfo).toHaveBeenCalledWith('TestWorld', expect.any(Object));
        expect(host._store.TestWorld.entries[1].content).toBe('新正文内容');
        expect(runtime.state.selectedUid).toBe(2);
        expect(runtime.state.dirty).toBe(false);
    });

    it('creates, duplicates, and deletes entries accurately', async () => {
        const host = createMockHost({
            TestWorld: {
                entries: {
                    0: { uid: 0, comment: '起始条目', key: ['词A'], content: '正文A', constant: false },
                },
            },
        });
        host.activeWorldInfoBindings.mockReturnValue([{ name: 'TestWorld', source: 'chat' }]);

        const runtime = new WorldInfoEditorRuntime(host);
        await runtime.init();

        // 创建新条目
        await runtime.createEntry();
        expect(runtime.state.selectedUid).toBe(1);
        expect(runtime.state.worldData.entries[1]).toBeDefined();

        // 复制条目 1
        await runtime.duplicateEntry(1);
        expect(runtime.state.selectedUid).toBe(2);
        expect(runtime.state.worldData.entries[2].comment).toContain('副本');

        // 删除条目 1
        await runtime.deleteEntry(1);
        expect(runtime.state.worldData.entries[1]).toBeUndefined();
        expect(Object.keys(runtime.state.worldData.entries)).toHaveLength(2);
    });

    it('toggles entry active status directly from list view', async () => {
        const host = createMockHost({
            TestWorld: {
                entries: {
                    5: { uid: 5, comment: '条目五', key: [], content: '', disable: false },
                },
            },
        });
        host.activeWorldInfoBindings.mockReturnValue([{ name: 'TestWorld', source: 'chat' }]);

        const runtime = new WorldInfoEditorRuntime(host);
        await runtime.init();

        await runtime.toggleEntryActive(5, false);
        expect(host._store.TestWorld.entries[5].disable).toBe(true);

        await runtime.toggleEntryActive(5, true);
        expect(host._store.TestWorld.entries[5].disable).toBe(false);
    });

    it('preserves the draft and refuses navigation after a failed write or external change', async () => {
        const host = createMockHost({ LoreChat: { entries: { 1: { uid: 1, comment: 'A', content: 'original' }, 2: { uid: 2, comment: 'B' } } } });
        const runtime = new WorldInfoEditorRuntime(host);
        await runtime.init();
        runtime.updateDraftField('content', 'draft');
        host.saveWorldInfo.mockRejectedValueOnce(new Error('disk failed'));
        await expect(runtime.selectEntry(2)).rejects.toThrow('disk failed');
        expect(runtime.state.selectedUid).toBe(1);
        expect(runtime.state.currentDraft.content).toBe('draft');
        expect(runtime.state.dirty).toBe(true);
        expect(runtime.state.saveStatus).toBe('error');
        // The failed write may have polluted host cache; fresh read remains authoritative.
        host._store.LoreChat.entries[2].comment = 'external edit';
        await expect(runtime.saveCurrentDraft()).rejects.toThrow(/世界书已被其它操作修改/);
        expect(runtime.state.dirty).toBe(true);
        expect(host._store.LoreChat.entries[1].content).toBe('original');
        runtime.cancelTimer();
    });

    it('keeps external fields intact and writes only changed fields', async () => {
        const host = createMockHost({ LoreChat: { extensions: { custom: { keep: true } }, entries: {
            1: { uid: 1, comment: 'A', key: ['x'], content: 'old', extensions: { vendor: 'untouched' } },
        } } });
        const runtime = new WorldInfoEditorRuntime(host);
        await runtime.init();
        runtime.updateDraftField('comment', 'new');
        await runtime.saveCurrentDraft();
        expect(host._store.LoreChat.entries[1].extensions).toEqual({ vendor: 'untouched' });
        expect(host._store.LoreChat.entries[1]).not.toHaveProperty('groupWeight');
        expect(host._store.LoreChat.extensions.custom.keep).toBe(true);
    });

    it('filters and sorts entries correctly', async () => {
        const host = createMockHost({
            TestWorld: {
                entries: {
                    1: { uid: 1, comment: '骑士团设定', key: ['骑士', '佩剑'], content: '帝国精锐武装', constant: true, disable: false, order: 100 },
                    2: { uid: 2, comment: '魔法学院', key: ['法师', '卷轴'], content: '古老学院', constant: false, disable: false, order: 50 },
                    3: { uid: 3, comment: '废弃矿道', key: ['矿石'], content: '危险区域', constant: false, disable: true, order: 200, position: 4, depth: 2 },
                },
            },
        });
        host.activeWorldInfoBindings.mockReturnValue([{ name: 'TestWorld', source: 'chat' }]);

        const runtime = new WorldInfoEditorRuntime(host);
        await runtime.init();

        // 默认按 order 排序：学院 (50) -> 骑士 (100) -> 矿道 (200)
        let list = runtime.getFilteredEntries();
        expect(list.map(e => e.uid)).toEqual([2, 1, 3]);

        // 搜索关键词 '卷轴'
        runtime.setSearchQuery('卷轴');
        list = runtime.getFilteredEntries();
        expect(list.map(e => e.uid)).toEqual([2]);

        // 清空搜索，过滤常驻条目
        runtime.setSearchQuery('');
        runtime.setFilter('constant');
        list = runtime.getFilteredEntries();
        expect(list.map(e => e.uid)).toEqual([1]);

        // 过滤已禁用条目
        runtime.setFilter('disabled');
        list = runtime.getFilteredEntries();
        expect(list.map(e => e.uid)).toEqual([3]);

        // 过滤深度注入
        runtime.setFilter('depth');
        list = runtime.getFilteredEntries();
        expect(list.map(e => e.uid)).toEqual([3]);

        // 统计数据验证
        const stats = runtime.getStats();
        expect(stats.total).toBe(3);
        expect(stats.constant).toBe(1);
        expect(stats.active).toBe(2);
        expect(stats.disabled).toBe(1);
        expect(stats.totalTokens).toBeGreaterThan(0);
    });

    it('converts standalone user words across the whole entry only on manual save', async () => {
        vi.useFakeTimers();
        try {
            const host = createMockHost({
                TestWorld: { entries: { 1: { uid: 1, comment: 'user 条目', key: ['user'], keysecondary: ['与user独处'], content: '与 user 独处' } } },
            });
            host.activeWorldInfoBindings.mockReturnValue([{ name: 'TestWorld', source: 'chat' }]);

            const runtime = new WorldInfoEditorRuntime(host);
            await runtime.init();

            runtime.updateDraftField('content', '与 user 独处');
            await vi.advanceTimersByTimeAsync(1100);
            // 自动保存不改写内容，user 原样写入。
            expect(host._store.TestWorld.entries[1].content).toBe('与 user 独处');
            expect(runtime.state.currentDraft.content).toBe('与 user 独处');

            await runtime.saveCurrentDraft({ isAuto: false });
            expect(host._store.TestWorld.entries[1].content).toBe('与 {{user}} 独处');
            expect(host._store.TestWorld.entries[1].comment).toBe('{{user}} 条目');
            expect(host._store.TestWorld.entries[1].key).toEqual(['{{user}}']);
            expect(host._store.TestWorld.entries[1].keysecondary).toEqual(['与{{user}}独处']);
            expect(runtime.state.currentDraft.content).toBe('与 {{user}} 独处');
            expect(runtime.state.lastConversionCount).toBe(4);
            expect(runtime.state.dirty).toBe(false);
        }
        finally {
            vi.useRealTimers();
        }
    });

    it('converts user words when manually saving an otherwise unmodified entry', async () => {
        const host = createMockHost({ TestWorld: { entries: { 1: { uid: 1, content: 'user 独自' } } } });
        host.activeWorldInfoBindings.mockReturnValue([{ name: 'TestWorld', source: 'chat' }]);

        const runtime = new WorldInfoEditorRuntime(host);
        await runtime.init();
        expect(runtime.state.dirty).toBe(false);

        await runtime.saveCurrentDraft({ isAuto: false });
        expect(host._store.TestWorld.entries[1].content).toBe('{{user}} 独自');
        expect(runtime.state.lastConversionCount).toBe(1);
    });

    it('skips user conversion when the functional toggle is off', async () => {
        const host = createMockHost({ TestWorld: { entries: { 1: { uid: 1, content: 'user 独自' } } } });
        host.activeWorldInfoBindings.mockReturnValue([{ name: 'TestWorld', source: 'chat' }]);
        host._global['world-info-editor-settings-v1'] = { schemaVersion: 1, convertUserMacro: false };

        const runtime = new WorldInfoEditorRuntime(host);
        await runtime.init();
        expect(runtime.state.settings.convertUserMacro).toBe(false);

        await runtime.saveCurrentDraft({ isAuto: false });
        expect(host._store.TestWorld.entries[1].content).toBe('user 独自');
        expect(runtime.state.lastConversionCount).toBe(0);
    });

    it('persists the toggle and falls back to defaults on a corrupted settings schema', async () => {
        const host = createMockHost({ TestWorld: { entries: {} } });
        host.activeWorldInfoBindings.mockReturnValue([{ name: 'TestWorld', source: 'chat' }]);
        host._global['world-info-editor-settings-v1'] = { schemaVersion: 1, convertUserMacro: 'yes' };

        const runtime = new WorldInfoEditorRuntime(host);
        await runtime.init();
        expect(runtime.state.settings.convertUserMacro).toBe(true);
        expect(runtime.state.settingsError).toContain('回退默认值');

        await runtime.setConvertUserMacro(false);
        expect(host._global['world-info-editor-settings-v1']).toEqual({ schemaVersion: 1, convertUserMacro: false });
        expect(runtime.state.settingsError).toBe('');
    });
});

// TauriTavern 的 serde_json 未启用 preserve_order：对象键在磁盘与响应里都被重排为字典序。
// 客户端自己构造的对象保留 JS 插入顺序，宿主往返一次就不再逐字节相同。
function sortKeys(value) {
    if (Array.isArray(value))
        return value.map(sortKeys);
    if (value && typeof value === 'object')
        return Object.fromEntries(Object.keys(value).sort().map(key => [key, sortKeys(value[key])]));
    return value;
}

function createKeyReorderingHost(worlds = {}) {
    const dataStore = structuredClone(worlds);
    return {
        listWorldInfoNames: vi.fn(() => Object.keys(dataStore)),
        activeWorldInfoBindings: vi.fn(() => [{ name: 'Lore', source: 'chat' }]),
        loadWorldInfoFresh: vi.fn(async name => structuredClone(sortKeys(dataStore[name] ?? null))),
        saveWorldInfo: vi.fn(async (name, data) => { dataStore[name] = structuredClone(sortKeys(data)); }),
        globalGet: vi.fn(async () => undefined),
        globalSet: vi.fn(async () => undefined),
        globalDelete: vi.fn(async () => undefined),
        _store: dataStore,
    };
}

describe('WorldInfoEditorRuntime host key ordering', () => {
    it('keeps saving after a created entry is edited again', async () => {
        const host = createKeyReorderingHost({ Lore: { entries: { 1: { uid: 1, comment: 'A', content: 'x' } } } });
        const runtime = new WorldInfoEditorRuntime(host);
        await runtime.init();

        await runtime.createEntry();
        const createdUid = runtime.state.selectedUid;
        runtime.updateDraftField('order', 101);
        await runtime.saveCurrentDraft();
        expect(host._store.Lore.entries[createdUid].order).toBe(101);

        runtime.updateDraftField('content', '正文');
        await runtime.saveCurrentDraft();
        expect(host._store.Lore.entries[createdUid].content).toBe('正文');
        expect(runtime.state.saveStatus).toBe('saved_manual');
        expect(runtime.state.dirty).toBe(false);
        runtime.cancelTimer();
    });

    it('keeps saving after a field absent from the stored entry is added', async () => {
        const host = createKeyReorderingHost({ Lore: { entries: { 1: { uid: 1, comment: 'A', content: 'x' } } } });
        const runtime = new WorldInfoEditorRuntime(host);
        await runtime.init();

        runtime.updateDraftField('matchWholeWords', true);
        await runtime.saveCurrentDraft();
        runtime.updateDraftField('content', '第二版');
        await runtime.saveCurrentDraft();

        expect(host._store.Lore.entries[1]).toMatchObject({ matchWholeWords: true, content: '第二版' });
        runtime.cancelTimer();
    });

    it('keeps the book-level extension fields intact across key reordering', async () => {
        const extension = { 'tt-toolkit': { worldInfoAiRouter: { schemaVersion: 2, enabled: true, entries: {} } } };
        const host = createKeyReorderingHost({ Lore: { extensions: extension, entries: { 1: { uid: 1, content: 'x' } } } });
        const runtime = new WorldInfoEditorRuntime(host);
        await runtime.init();

        runtime.updateDraftField('content', 'y');
        await runtime.saveCurrentDraft();

        expect(host._store.Lore.extensions).toEqual(extension);
        runtime.cancelTimer();
    });
});

describe('WorldInfoEditorRuntime conflict recovery', () => {
    it('re-reads the book while keeping the draft, without writing it', async () => {
        const host = createMockHost({ LoreChat: { entries: { 1: { uid: 1, comment: 'A', content: 'original' } } } });
        const runtime = new WorldInfoEditorRuntime(host);
        await runtime.init();

        runtime.updateDraftField('content', 'draft');
        host._store.LoreChat.entries[1].content = 'external';
        await expect(runtime.saveCurrentDraft()).rejects.toThrow(/世界书已被其它操作修改/);
        expect(host.saveWorldInfo).not.toHaveBeenCalled();

        const result = await runtime.refreshWorlds({ keepDraft: true });
        expect(result.draftKept).toBe(true);
        expect(runtime.state.dirty).toBe(true);
        expect(runtime.state.currentDraft.content).toBe('draft');
        expect(runtime.state.worldData.entries[1].content).toBe('external');
        expect(host.saveWorldInfo).not.toHaveBeenCalled();
        runtime.cancelTimer();
    });

    it('writes the kept draft onto the refreshed baseline afterwards', async () => {
        const host = createMockHost({ LoreChat: { entries: { 1: { uid: 1, comment: 'A', content: 'original' } } } });
        const runtime = new WorldInfoEditorRuntime(host);
        await runtime.init();

        runtime.updateDraftField('content', 'draft');
        host._store.LoreChat.entries[1].content = 'external';
        await expect(runtime.saveCurrentDraft()).rejects.toThrow(/世界书已被其它操作修改/);
        await runtime.refreshWorlds({ keepDraft: true });
        await runtime.saveCurrentDraft();

        expect(host._store.LoreChat.entries[1].content).toBe('draft');
        expect(runtime.state.dirty).toBe(false);
        runtime.cancelTimer();
    });

    it('drops the draft back to the stored facts without writing', async () => {
        const host = createMockHost({ LoreChat: { entries: { 1: { uid: 1, content: 'original' } } } });
        const runtime = new WorldInfoEditorRuntime(host);
        await runtime.init();

        runtime.updateDraftField('content', 'draft');
        await runtime.discardDraft();

        expect(host.saveWorldInfo).not.toHaveBeenCalled();
        expect(runtime.state.dirty).toBe(false);
        expect(runtime.state.saveStatus).toBe('idle');
        expect(runtime.state.currentDraft.content).toBe('original');
        runtime.cancelTimer();
    });
});

describe('WorldInfoEditorRuntime malformed entries', () => {
    it.each([[null], ['broken'], [['broken']]])('degrades a malformed first entry (%j) to one readable, deletable row', async broken => {
        const healthy = { uid: 2, comment: 'A', constant: true, content: '正文' };
        const disabled = { uid: 3, disable: true };
        const host = createMockHost({ LoreChat: { entries: { 1: broken, 2: healthy, 3: disabled } } });
        const runtime = new WorldInfoEditorRuntime(host);
        await runtime.init();

        expect(runtime.getStats()).toMatchObject({ total: 3, constant: 1, active: 1, disabled: 1, totalTokens: 2, imageCount: 0 });
        expect(runtime.state.currentDraft).toBeNull();
        expect(runtime.getFilteredEntries()).toContainEqual(expect.objectContaining({ uid: 1, broken: true }));
        runtime.setFilter('active');
        expect(runtime.getFilteredEntries().map(entry => entry.uid)).toEqual([2]);
        await expect(runtime.selectEntry(1)).rejects.toThrow(/结构异常/);

        await runtime.deleteEntry(1);
        expect(host._store.LoreChat.entries).toEqual({ 2: healthy, 3: disabled });
        expect(runtime.getStats().total).toBe(2);
    });

    it.each([
        { reload: false, code: 'WORLD_INFO_CHANGED' },
        { reload: true, code: 'WORLD_INFO_DELETE_STALE' },
    ])('keeps the externally replaced row after confirmation (reload=$reload)', async ({ reload, code }) => {
        const host = createMockHost({ LoreChat: { entries: { 1: null } } });
        const log = { warn: vi.fn() };
        const runtime = new WorldInfoEditorRuntime(host, log);
        await runtime.init();

        const confirmedTarget = { world: 'LoreChat', value: null };
        const replacement = { uid: 1, content: 'external change' };
        host._store.LoreChat.entries[1] = replacement;
        if (reload)
            await runtime.refreshWorlds();

        await expect(runtime.deleteEntry(1, { confirmedTarget })).rejects.toMatchObject({ code });
        expect(host.saveWorldInfo).not.toHaveBeenCalled();
        expect(host._store.LoreChat.entries[1]).toEqual(replacement);
        expect(log.warn).toHaveBeenCalledWith('world_info.entry_delete_failed', { data: {
            operation: 'delete_entry', stage: reload ? 'validate-target' : 'commit',
            kind: code, outcome: 'deletion-not-confirmed', nextAction: 'reload-and-review',
        } });
    });
});

describe('WorldInfoEditorRuntime authoritative entry keys', () => {
    it('normalizes only canonical numeric keys and detects uid field mismatches', () => {
        expect(normalizeEntryKey('7')).toBe(7);
        expect(normalizeEntryKey(7)).toBe(7);
        expect(normalizeEntryKey('03')).toBe('03');
        expect(entryUidMismatch({ uid: 7 }, 5)).toBe(true);
        expect(entryUidMismatch({ uid: 5 }, 5)).toBe(false);
        expect(entryUidMismatch({ uid: '03' }, '03')).toBe(false);
        expect(entryUidMismatch({ uid: 3 }, '03')).toBe(true);
        expect(entryUidMismatch({}, 5)).toBe(false);
    });

    it('locates uid-mismatched entries by key instead of their internal uid', async () => {
        const host = createMockHost({ LoreChat: { entries: {
            5: { uid: 7, comment: '错位条目', content: 'five' },
            7: { uid: 7, comment: '正常条目', content: 'seven' },
        } } });
        const runtime = new WorldInfoEditorRuntime(host);
        await runtime.init();

        expect(runtime.state.selectedUid).toBeNull();
        expect(runtime.state.currentDraft).toBeNull();
        const items = runtime.getFilteredEntries();
        expect(items.find(item => String(item.uid) === '5')).toMatchObject({
            uid: 5, broken: true, uidMismatch: true, entryUid: 7, comment: '错位条目',
        });
        expect(items.find(item => String(item.uid) === '7')).toMatchObject({ uid: 7, broken: false, uidMismatch: false });

        await expect(runtime.selectEntry(5)).rejects.toMatchObject({ code: 'WORLD_INFO_ENTRY_INVALID' });
        await expect(runtime.toggleEntryActive(5, false)).rejects.toMatchObject({ code: 'WORLD_INFO_ENTRY_INVALID' });
        await runtime.selectEntry(7);
        expect(runtime.state.currentDraft.comment).toBe('正常条目');

        await runtime.deleteEntry(5);
        expect(host._store.LoreChat.entries).not.toHaveProperty('5');
        expect(host._store.LoreChat.entries[7]).toMatchObject({ uid: 7, comment: '正常条目' });
    });

    it('repairs only the uid field after confirmation and refuses a stale target', async () => {
        const host = createMockHost({ LoreChat: { entries: {
            7: { uid: 5, comment: '错位条目', content: 'original', extensions: { vendor: 'keep' } },
        } } });
        const log = { warn: vi.fn() };
        const runtime = new WorldInfoEditorRuntime(host, log);
        await runtime.init();

        const staleTarget = { world: 'LoreChat', value: structuredClone(host._store.LoreChat.entries[7]) };
        host._store.LoreChat.entries[7] = { ...structuredClone(host._store.LoreChat.entries[7]), comment: '外部修改' };
        await runtime.refreshWorlds();
        await expect(runtime.repairEntryUid(7, { confirmedTarget: staleTarget })).rejects.toMatchObject({ code: 'WORLD_INFO_REPAIR_STALE' });
        expect(host.saveWorldInfo).not.toHaveBeenCalled();
        expect(host._store.LoreChat.entries[7].uid).toBe(5);
        expect(log.warn).toHaveBeenCalledWith('world_info.entry_repair_failed', { data: {
            operation: 'repair_entry_uid', stage: 'validate-target', kind: 'WORLD_INFO_REPAIR_STALE',
            outcome: 'repair-not-confirmed', nextAction: 'reload-and-review',
        } });

        const freshTarget = { world: 'LoreChat', value: structuredClone(host._store.LoreChat.entries[7]) };
        await runtime.repairEntryUid(7, { confirmedTarget: freshTarget });
        expect(host._store.LoreChat.entries[7]).toEqual({ ...freshTarget.value, uid: 7 });
        expect(runtime.getFilteredEntries()).toEqual([expect.objectContaining({ uid: 7, broken: false, uidMismatch: false })]);
        await runtime.selectEntry(7);
        expect(runtime.state.currentDraft.uid).toBe(7);
    });

    it('keeps non-canonical string keys distinct from numeric keys when selecting and saving', async () => {
        const host = createMockHost({ LoreChat: { entries: {
            '03': { uid: '03', comment: '前导零条目', content: 'old' },
            3: { uid: 3, comment: '数字三', content: 'keep' },
        } } });
        const runtime = new WorldInfoEditorRuntime(host);
        await runtime.init();

        const items = runtime.getFilteredEntries();
        expect(items.map(item => item.uid)).toEqual(expect.arrayContaining(['03', 3]));
        expect(items.find(item => String(item.uid) === '03')).toMatchObject({ broken: false, uidMismatch: false });
        await runtime.selectEntry('03');
        expect(runtime.state.selectedUid).toBe('03');
        expect(runtime.state.currentDraft.comment).toBe('前导零条目');

        runtime.updateDraftField('content', 'new');
        await runtime.saveCurrentDraft();
        expect(host._store.LoreChat.entries['03'].content).toBe('new');
        expect(host._store.LoreChat.entries[3].content).toBe('keep');
    });
});

describe('WorldInfoEditorRuntime stats cache', () => {
    it('reuses stats for unchanged book data and refreshes after mutation or world switch', async () => {
        const host = createMockHost({
            LoreChat: { entries: { 1: { uid: 1, comment: 'A', constant: true, content: '正文' } } },
            LoreChar: { entries: {
                2: { uid: 2, comment: 'B', content: '另一本一' },
                3: { uid: 3, comment: 'C', content: '另一本二' },
            } },
        });
        const runtime = new WorldInfoEditorRuntime(host);
        await runtime.init();

        const originalEntries = runtime.state.worldData.entries;
        let traversals = 0;
        runtime.state.worldData.entries = new Proxy(originalEntries, {
            ownKeys(target) {
                traversals += 1;
                return Reflect.ownKeys(target);
            },
        });

        expect(runtime.getStats()).toMatchObject({ total: 1, constant: 1, active: 1 });
        const afterFirst = traversals;
        expect(afterFirst).toBeGreaterThan(0);
        runtime.getStats();
        runtime.getStats();
        expect(traversals).toBe(afterFirst);

        await runtime.toggleEntryActive(1, false);
        expect(runtime.getStats()).toMatchObject({ total: 1, constant: 1, active: 0, disabled: 1 });

        await runtime.selectWorld('LoreChar');
        expect(runtime.getStats()).toMatchObject({ total: 2, constant: 0, active: 2, disabled: 0 });
    });
});

