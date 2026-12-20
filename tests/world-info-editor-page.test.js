import { describe, expect, it, vi } from 'vitest';
import { mountWorldInfoEditorPage } from '../src/features/world-info-editor/WorldInfoEditorPage.js';
import { WorldInfoEditorRuntime } from '../src/features/world-info-editor/runtime.js';

function createEntryMap(count, special = {}) {
    const entries = {};
    for (let uid = 1; uid <= count; uid++) {
        entries[uid] = {
            uid, comment: special[uid] ?? `条目 ${uid}`, key: [], keysecondary: [],
            selective: false, content: `正文 ${uid}`, constant: false, disable: false,
            order: uid, position: 0,
        };
    }
    return entries;
}

function createMockHost() {
    const store = {
        MyLore: {
            entries: {
                1: { uid: 1, comment: '帝国圣殿骑士团', key: ['骑士', '圣殿'], keysecondary: ['高文'], selective: true, content: '骑士团背景设定正文', constant: true, disable: false, order: 100 },
                2: { uid: 2, comment: '皇家大图书馆', key: ['图书馆'], keysecondary: [], selective: false, content: '图书馆藏书', constant: false, disable: true, order: 120 },
            },
        },
    };
    const handlers = new Map();
    return {
        listWorldInfoNames: vi.fn(() => ['MyLore']),
        activeWorldInfoBindings: vi.fn(() => [{ name: 'MyLore', source: 'chat' }]),
        loadWorldInfoFresh: vi.fn(async name => structuredClone(store[name] ?? null)),
        saveWorldInfo: vi.fn(async (name, data) => { store[name] = structuredClone(data); }),
        globalGet: vi.fn(async () => undefined),
        globalSet: vi.fn(async () => undefined),
        globalDelete: vi.fn(async () => undefined),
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
        _store: store,
    };
}

describe('WorldInfoEditorPage', () => {
    it('mounts into DOM, displays header and handles master toggle', async () => {
        const target = document.createElement('div');
        const host = createMockHost();
        const runtime = new WorldInfoEditorRuntime(host);
        const setEnabled = vi.fn();

        const unmount = mountWorldInfoEditorPage(target, {
            runtime,
            enabled: false,
            setEnabled,
            closeWorkbench: vi.fn(),
        });

        // 默认未启用时渲染警告提示
        expect(target.textContent).toContain('功能尚未启用');
        expect(target.querySelector('.master-toggle input[type="checkbox"]').checked).toBe(false);

        // 模拟点击启用
        const toggle = target.querySelector('.master-toggle input[type="checkbox"]');
        toggle.checked = true;
        toggle.dispatchEvent(new Event('change'));

        expect(setEnabled).toHaveBeenCalledWith(true);
        unmount();
    });

    it('renders full dual-pane editor when enabled and allows field updates', async () => {
        const target = document.createElement('div');
        const host = createMockHost();
        const runtime = new WorldInfoEditorRuntime(host);

        const unmount = mountWorldInfoEditorPage(target, {
            runtime,
            enabled: true,
            setEnabled: vi.fn(),
            closeWorkbench: vi.fn(),
        });

        // 等待异步宿主读取完成
        await vi.waitFor(() => expect(target.querySelectorAll('.wie-card')).toHaveLength(2));

        // 验证顶栏世界书选择与统计
        const select = target.querySelector('.wie-select');
        expect(select).not.toBeNull();
        expect(target.textContent).toContain('共 2 条目');
        expect(target.textContent).toContain('1 常驻');

        // 验证卡片列表渲染
        const cards = target.querySelectorAll('.wie-card');
        expect(cards).toHaveLength(2);
        expect(cards[0].textContent).toContain('帝国圣殿骑士团');
        expect(cards[1].textContent).toContain('皇家大图书馆');

        // 验证当前选中的详情表单
        const commentInput = target.querySelector('.wie-form-row input[type="text"]');
        expect(commentInput).not.toBeNull();
        expect(commentInput.value).toBe('帝国圣殿骑士团');

        // 验证正文文本域
        const textarea = target.querySelector('.wie-textarea');
        expect(textarea).not.toBeNull();
        expect(textarea.value).toBe('骑士团背景设定正文');

        // 修改标题字段
        commentInput.value = '圣殿骑士团重编版';
        commentInput.dispatchEvent(new Event('input'));

        expect(runtime.state.currentDraft.comment).toBe('圣殿骑士团重编版');
        expect(runtime.state.dirty).toBe(true);

        // 点击保存按钮
        const saveBtn = Array.from(target.querySelectorAll('button')).find(b => b.textContent.includes('保存'));
        expect(saveBtn).toBeDefined();
        saveBtn.click();

        await vi.waitFor(() => expect(host.saveWorldInfo).toHaveBeenCalled());
        expect(runtime.state.dirty).toBe(false);

        unmount();
    });


    it('keeps the editor usable and deletes only confirmed malformed rows', async () => {
        const target = document.createElement('div');
        const host = createMockHost();
        const healthy = structuredClone(host._store.MyLore.entries);
        const malformed = JSON.parse('{"0":null,"3":"broken","03":["broken"]}');
        Object.assign(host._store.MyLore.entries, malformed);
        const runtime = new WorldInfoEditorRuntime(host);
        const unmount = mountWorldInfoEditorPage(target, { runtime, enabled: true, setEnabled: vi.fn() });
        try {
            const stats = () => target.querySelector('.wie-global-stats')?.textContent;
            await vi.waitFor(() => expect(stats()).toContain('共 5 条目'));
            expect(stats()).toContain('1 常驻');
            expect(target.querySelectorAll('.wie-card-broken')).toHaveLength(3);

            target.querySelector('.wie-card[data-uid="1"]').click();
            await vi.waitFor(() => expect(target.querySelector('input[aria-label="标题 / 注释"]')?.value).toBe(healthy[1].comment));

            const askToDelete = uid => {
                const row = target.querySelector(`.wie-card-broken[data-uid="${uid}"]`);
                expect(row?.textContent).toContain('结构异常');
                row.querySelector('button').click();
                const dialog = document.querySelector('dialog.ttk-confirm[open]');
                expect(dialog?.textContent).toContain(`#${uid}`);
                return dialog;
            };
            askToDelete('0').querySelector('button').click();
            expect(host.saveWorldInfo).not.toHaveBeenCalled();

            // “03” 与 “3” 都存在；确认前者不得误删后者。
            const remaining = { ...healthy, ...malformed };
            for (const uid of ['0', '03', '3']) {
                askToDelete(uid).querySelector('.danger-button').click();
                delete remaining[uid];
                await vi.waitFor(() => expect(stats()).toContain(`共 ${Object.keys(remaining).length} 条目`));
                expect(host._store.MyLore.entries).toEqual(remaining);
            }
            expect(target.querySelectorAll('.wie-card')).toHaveLength(2);
            expect(target.querySelectorAll('.wie-card-broken')).toHaveLength(0);
        }
        finally {
            document.querySelector('dialog.ttk-confirm')?.remove();
            unmount();
        }
    });

    it('rejects empty or out-of-range numbers instead of writing 0', async () => {
        const target = document.createElement('div');
        document.body.append(target);
        const host = createMockHost();
        const runtime = new WorldInfoEditorRuntime(host);
        const dispose = mountWorldInfoEditorPage(target, { runtime, enabled: true, setEnabled: vi.fn() });
        try {
            await vi.waitFor(() => expect(target.querySelectorAll('.wie-card')).toHaveLength(2));

            // Number('') === 0：清空排序输入框不能把条目静默改成 0。
            const order = target.querySelector('[data-field="order"]');
            expect(order.value).toBe('100');
            order.value = '';
            order.dispatchEvent(new Event('input'));
            expect(runtime.state.currentDraft.order).toBe(100);
            expect(runtime.state.dirty).toBe(false);

            // 失焦回退到最后一次合法值，避免界面停在空值。
            order.dispatchEvent(new Event('blur'));
            expect(order.value).toBe('100');

            // 超出范围的概率不进入草稿。
            const probability = target.querySelector('[data-field="probability"]');
            probability.value = '0';
            probability.dispatchEvent(new Event('input'));
            expect(probability.classList.contains('wie-input-invalid')).toBe(true);
            expect(runtime.state.currentDraft.probability).toBeUndefined();

            probability.value = '55';
            probability.dispatchEvent(new Event('input'));
            expect(runtime.state.currentDraft.probability).toBe(55);
        }
        finally {
            dispose();
            target.remove();
        }
    });

    it('preserves focus and caret through typing, search and an autosave notification', async () => {
        const target = document.createElement('div');
        document.body.append(target);
        const host = createMockHost();
        const runtime = new WorldInfoEditorRuntime(host);
        const dispose = mountWorldInfoEditorPage(target, { runtime, enabled: true, setEnabled: vi.fn() });
        try {
            await vi.waitFor(() => expect(target.querySelectorAll('.wie-card')).toHaveLength(2));
            const comment = target.querySelector('.wie-form-row input[type="text"]');
            comment.focus();
            comment.value = '新的标题';
            comment.setSelectionRange(2, 2);
            comment.dispatchEvent(new Event('input'));
            expect(target.querySelector('.wie-form-row input[type="text"]')).toBe(comment);
            expect(document.activeElement).toBe(comment);
            expect(comment.selectionStart).toBe(2);
            await runtime.saveCurrentDraft();
            expect(target.querySelector('.wie-form-row input[type="text"]')).toBe(comment);
            expect(document.activeElement).toBe(comment);
            vi.useFakeTimers();
            try {
                const search = target.querySelector('.wie-search-box input');
                search.focus();
                search.value = '图书馆';
                search.dispatchEvent(new Event('input'));
                expect(target.querySelector('.wie-search-box input')).toBe(search);
                expect(document.activeElement).toBe(search);
                await vi.advanceTimersByTimeAsync(250);
                expect(target.querySelectorAll('.wie-card')).toHaveLength(1);
            }
            finally { vi.useRealTimers(); }
        }
        finally { dispose(); target.remove(); }
    });

    it('uses searchField IME semantics in the world info editor search box and allows repeating a cleared query', async () => {
        const target = document.body.appendChild(document.createElement('div'));
        const host = createMockHost();
        const runtime = new WorldInfoEditorRuntime(host);
        const dispose = mountWorldInfoEditorPage(target, { runtime, enabled: true, setEnabled: vi.fn() });
        try {
            await vi.waitFor(() => expect(target.querySelectorAll('.wie-card')).toHaveLength(2));
            vi.useFakeTimers();
            const search = target.querySelector('.wie-search-box input');
            expect(search.type).toBe('search');

            search.focus();
            search.value = 'tushuguan';
            search.dispatchEvent(new InputEvent('input', { isComposing: true }));
            expect(runtime.state.searchQuery).toBe('');
            expect(target.querySelectorAll('.wie-card')).toHaveLength(2);

            search.value = '图书馆';
            search.dispatchEvent(new CompositionEvent('compositionend'));
            expect(runtime.state.searchQuery).toBe('图书馆');
            expect(target.querySelectorAll('.wie-card')).toHaveLength(2);
            await vi.advanceTimersByTimeAsync(250);
            expect(target.querySelectorAll('.wie-card')).toHaveLength(1);

            target.querySelector('.wie-search-clear').click();
            expect(runtime.state.searchQuery).toBe('');
            expect(target.querySelectorAll('.wie-card')).toHaveLength(2);

            search.value = '图书馆';
            search.dispatchEvent(new Event('input'));
            expect(runtime.state.searchQuery).toBe('图书馆');
            await vi.advanceTimersByTimeAsync(250);
            expect(target.querySelectorAll('.wie-card')).toHaveLength(1);
        }
        finally { vi.useRealTimers(); dispose(); target.remove(); }
    });

    it('pages a long entry list and updates the pager without rebuilding the whole book', async () => {
        const target = document.body.appendChild(document.createElement('div'));
        const host = createMockHost();
        host._store.MyLore.entries = createEntryMap(120);
        const runtime = new WorldInfoEditorRuntime(host);
        const dispose = mountWorldInfoEditorPage(target, { runtime, enabled: true, setEnabled: vi.fn() });
        try {
            await vi.waitFor(() => expect(target.querySelectorAll('.wie-card')).toHaveLength(50));
            const pager = () => target.querySelector('.wie-list-pane .pager');
            expect(pager()).not.toBeNull();
            expect(pager().hidden).toBe(false);
            expect(pager().textContent).toContain('1 / 3');
            expect(target.querySelector('.wie-card').dataset.uid).toBe('1');
            const buttons = () => [...pager().querySelectorAll('button')];
            expect(buttons()[0].disabled).toBe(true);
            expect(buttons()[1].disabled).toBe(false);

            buttons()[1].click();
            expect(target.querySelectorAll('.wie-card')).toHaveLength(50);
            expect(target.querySelector('.wie-card').dataset.uid).toBe('51');
            expect(pager().textContent).toContain('2 / 3');

            buttons()[1].click();
            expect(target.querySelectorAll('.wie-card')).toHaveLength(20);
            expect(target.querySelector('.wie-card').dataset.uid).toBe('101');
            expect(pager().textContent).toContain('3 / 3');
            expect(buttons()[1].disabled).toBe(true);
            expect(buttons()[0].disabled).toBe(false);

            buttons()[0].click();
            expect(target.querySelector('.wie-card').dataset.uid).toBe('51');
        }
        finally { dispose(); target.remove(); }
    });

    it('debounces search rebuilds and returns to the first page when the query changes', async () => {
        const target = document.body.appendChild(document.createElement('div'));
        const host = createMockHost();
        host._store.MyLore.entries = createEntryMap(60, { 55: '条目 55 特殊目标关键字' });
        const runtime = new WorldInfoEditorRuntime(host);
        const dispose = mountWorldInfoEditorPage(target, { runtime, enabled: true, setEnabled: vi.fn() });
        try {
            await vi.waitFor(() => expect(target.querySelectorAll('.wie-card')).toHaveLength(50));
            const pager = () => target.querySelector('.wie-list-pane .pager');
            const next = pager().querySelectorAll('button')[1];
            next.click();
            expect(target.querySelectorAll('.wie-card')).toHaveLength(10);
            expect(pager().textContent).toContain('2 / 2');

            vi.useFakeTimers();
            const filtered = vi.spyOn(runtime, 'getFilteredEntries');
            const search = target.querySelector('.wie-search-box input');
            search.focus();
            for (const value of ['特', '特殊', '特殊目标']) {
                search.value = value;
                search.dispatchEvent(new Event('input'));
            }
            expect(runtime.state.searchQuery).toBe('特殊目标');
            expect(filtered).not.toHaveBeenCalled();
            expect(target.querySelectorAll('.wie-card')).toHaveLength(10);

            await vi.advanceTimersByTimeAsync(250);
            expect(filtered).toHaveBeenCalledTimes(1);
            expect(target.querySelectorAll('.wie-card')).toHaveLength(1);
            expect(target.querySelector('.wie-card').textContent).toContain('特殊目标关键字');
            expect(pager().hidden).toBe(true);
        }
        finally { vi.useRealTimers(); dispose(); target.remove(); }
    });

    it('expires a notice without replacing a focused trigger-word input or losing its pending word', async () => {
        const target = document.body.appendChild(document.createElement('div'));
        const host = createMockHost();
        host.globalGet.mockRejectedValueOnce(new Error('读取设置失败'));
        const runtime = new WorldInfoEditorRuntime(host);
        const dispose = mountWorldInfoEditorPage(target, { runtime, enabled: true, setEnabled: vi.fn() });
        try {
            await vi.waitFor(() => expect(target.querySelectorAll('.wie-card')).toHaveLength(2));
            vi.useFakeTimers();
            [...target.querySelectorAll('button')].find(button => button.textContent === '重置世界书管理设置').click();
            await vi.advanceTimersByTimeAsync(0);
            expect(target.querySelector('.feature-notice')?.textContent).toContain('世界书管理设置已重置');

            const tag = target.querySelector('[aria-label="添加主要触发词"]');
            tag.focus();
            tag.value = '未成块的誓词';
            tag.setSelectionRange(2, 4);
            await vi.advanceTimersByTimeAsync(4500);

            expect(target.querySelector('.feature-notice')).toBeNull();
            expect(target.querySelector('[aria-label="添加主要触发词"]')).toBe(tag);
            expect(document.activeElement).toBe(tag);
            expect(tag.value).toBe('未成块的誓词');
            expect([tag.selectionStart, tag.selectionEnd]).toEqual([2, 4]);
            expect(runtime.state.currentDraft.key).not.toContain('未成块的誓词');
            tag.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter' }));
            expect(runtime.state.currentDraft.key).toContain('未成块的誓词');
        }
        finally { dispose(); vi.useRealTimers(); target.remove(); }
    });

    it('reports an async settings failure during editing without replacing the editor, but still disables explicitly', async () => {
        const target = document.body.appendChild(document.createElement('div'));
        const host = createMockHost();
        const runtime = new WorldInfoEditorRuntime(host);
        const write = Promise.withResolvers();
        const disable = Promise.withResolvers();
        host.globalSet.mockReturnValueOnce(write.promise);
        const setEnabled = vi.fn(() => disable.promise);
        const dispose = mountWorldInfoEditorPage(target, { runtime, enabled: true, setEnabled });
        try {
            await vi.waitFor(() => expect(target.querySelectorAll('.wie-card')).toHaveLength(2));
            const checkbox = target.querySelector('.wie-save-option input');
            checkbox.click();
            expect(checkbox.checked).toBe(false);

            const textarea = target.querySelector('.wie-textarea');
            textarea.focus();
            textarea.dispatchEvent(new CompositionEvent('compositionstart', { bubbles: true }));
            textarea.setSelectionRange(1, 3);
            write.reject(new Error('本次没有写入设置'));
            await vi.waitFor(() => expect(target.querySelector('.feature-notice')?.textContent).toContain('本次没有写入设置'));
            expect(target.querySelector('.wie-textarea')).toBe(textarea);
            expect(document.activeElement).toBe(textarea);
            expect([textarea.selectionStart, textarea.selectionEnd]).toEqual([1, 3]);
            expect(target.querySelector('.wie-save-option input').checked).toBe(true);
            textarea.dispatchEvent(new CompositionEvent('compositionend', { bubbles: true }));

            const toggle = target.querySelector('.master-toggle input');
            toggle.click();
            textarea.focus(); // Editing can resume before the disable operation finishes.
            disable.resolve();
            await vi.waitFor(() => expect(target.textContent).toContain('功能尚未启用'));
            expect(setEnabled).toHaveBeenCalledWith(false);
            expect(target.querySelector('.wie-textarea')).toBeNull();
        }
        finally { dispose(); target.remove(); }
    });

    it('switches active entry when clicking cards in list', async () => {
        const target = document.createElement('div');
        const host = createMockHost();
        const runtime = new WorldInfoEditorRuntime(host);

        const unmount = mountWorldInfoEditorPage(target, {
            runtime,
            enabled: true,
            setEnabled: vi.fn(),
            closeWorkbench: vi.fn(),
        });

        await vi.waitFor(() => expect(target.querySelectorAll('.wie-card')).toHaveLength(2));

        const cards = target.querySelectorAll('.wie-card');
        // 点击第二张卡片 (皇家大图书馆)
        cards[1].click();

        await vi.waitFor(() => expect(runtime.state.selectedUid).toBe(2));
        const commentInput = target.querySelector('.wie-form-row input[type="text"]');
        expect(commentInput.value).toBe('皇家大图书馆');

        unmount();
    });

    it('renders the user-macro save option in the top bar and persists toggles', async () => {        const target = document.createElement('div');
        const host = createMockHost();
        const runtime = new WorldInfoEditorRuntime(host);
        const unmount = mountWorldInfoEditorPage(target, { runtime, enabled: true, setEnabled: vi.fn() });
        try {
            await vi.waitFor(() => expect(target.querySelectorAll('.wie-card')).toHaveLength(2));
            const option = target.querySelector('.wie-save-option input[type="checkbox"]');
            expect(option).not.toBeNull();
            expect(option.checked).toBe(true);

            option.checked = false;
            option.dispatchEvent(new Event('change'));
            await vi.waitFor(() => expect(host.globalSet).toHaveBeenCalledWith('world-info-editor-settings-v1', { schemaVersion: 1, convertUserMacro: false }));
            expect(runtime.state.settings.convertUserMacro).toBe(false);
        }
        finally { unmount(); }
    });

    it.each([
        ['inline', '.wie-editor-wrap', '.wie-textarea'],
        ['fullscreen', '.wie-zen-overlay', '.wie-zen-textarea'],
    ])('preserves focus and selection when activating macros in the %s editor', async (mode, containerSelector, textareaSelector) => {
        const target = document.createElement('div');
        document.body.append(target);
        const host = createMockHost();
        const runtime = new WorldInfoEditorRuntime(host);
        const unmount = mountWorldInfoEditorPage(target, { runtime, enabled: true, setEnabled: vi.fn() });
        try {
            await vi.waitFor(() => expect(target.querySelectorAll('.wie-card')).toHaveLength(2));
            if (mode === 'fullscreen')
                [...target.querySelectorAll('button')].find(button => button.textContent.includes('全屏写作')).click();
            const textarea = target.querySelector(textareaSelector);
            textarea.focus();
            const macroKeys = [...target.querySelector(containerSelector).querySelectorAll('.wie-macro-key')];
            expect(macroKeys.map(key => key.textContent)).toEqual([
                '{{char}}', '{{user}}', '[[', ']]', '*动作*', '"对话"',
            ]);

            // 有选区时成对宏包裹选区，不冲掉原文，并保留选中。
            textarea.value = '骑士团誓言';
            textarea.setSelectionRange(0, 3);
            // Tab 等操作可先聚焦宏键；happy-dom 的 click() 不会自己迁移焦点。
            macroKeys[2].focus();
            expect(document.activeElement).toBe(macroKeys[2]);
            macroKeys[2].click();
            expect(target.querySelector(textareaSelector)).toBe(textarea);
            expect(document.activeElement).toBe(textarea);
            expect(textarea.value).toBe('[[骑士团]]誓言');
            expect(textarea.selectionStart).toBe(2);
            expect(textarea.selectionEnd).toBe(5);
            expect(runtime.state.currentDraft.content).toBe('[[骑士团]]誓言');

            // 无选区时按光标位置插入，并保留焦点。
            textarea.value = '正文';
            textarea.setSelectionRange(2, 2);
            macroKeys[0].click();
            expect(textarea.value).toBe('正文{{char}}');
            expect(textarea.selectionStart).toBe(textarea.value.length);
            expect(textarea.selectionEnd).toBe(textarea.value.length);
            expect(document.activeElement).toBe(textarea);
            expect(target.querySelector(textareaSelector)).toBe(textarea);
            expect(runtime.state.currentDraft.content).toBe('正文{{char}}');
        }
        finally { unmount(); target.remove(); }
    });

    it('commits a pending trigger word on blur without rebuilding the input', async () => {
        const target = document.createElement('div');
        document.body.append(target);
        const host = createMockHost();
        const runtime = new WorldInfoEditorRuntime(host);
        const unmount = mountWorldInfoEditorPage(target, { runtime, enabled: true, setEnabled: vi.fn() });
        try {
            await vi.waitFor(() => expect(target.querySelectorAll('.wie-card')).toHaveLength(2));
            const tagInput = target.querySelector('.wie-tag-box .wie-tag-input');
            tagInput.value = '誓约';
            // 手机输入法没有可靠的回车/逗号：失焦即成块，避免输入被静默丢弃。
            tagInput.focus();
            tagInput.dispatchEvent(new Event('blur'));
            expect(runtime.state.currentDraft.key).toEqual(['骑士', '圣殿', '誓约']);
            expect(tagInput.value).toBe('');
            expect(target.querySelector('.wie-tag-box .wie-tag-input')).toBe(tagInput);

            // 成块后只重建词条块，输入框与光标不被替换（移动端键盘不闪断）。
            tagInput.value = '骑士团';
            tagInput.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }));
            expect(runtime.state.currentDraft.key).toEqual(['骑士', '圣殿', '誓约', '骑士团']);
            expect(target.querySelector('.wie-tag-box .wie-tag-input')).toBe(tagInput);

            // 删除按钮只移除对应词条（主触发词 4 个 + 二级词 1 个）。
            const removeButtons = target.querySelectorAll('.wie-tag-list .wie-tag-remove');
            expect(removeButtons).toHaveLength(5);
            removeButtons[3].click();
            expect(runtime.state.currentDraft.key).toEqual(['骑士', '圣殿', '誓约']);
            expect(runtime.state.currentDraft.keysecondary).toEqual(['高文']);
            expect(target.querySelector('.wie-tag-box .wie-tag-input')).toBe(tagInput);
        }
        finally { unmount(); target.remove(); }
    });

    it('keeps the narrow save chip and recovery buttons in sync when autosave fails during typing', async () => {
        const target = document.createElement('div');
        document.body.append(target);
        const host = createMockHost();
        const runtime = new WorldInfoEditorRuntime(host);
        const unmount = mountWorldInfoEditorPage(target, { runtime, enabled: true, setEnabled: vi.fn() });
        try {
            await vi.waitFor(() => expect(target.querySelector('.wie-textarea')).not.toBeNull());
            const textarea = target.querySelector('.wie-textarea');
            textarea.focus();
            expect(document.activeElement).toBe(textarea);
            host.saveWorldInfo.mockRejectedValueOnce(new Error('write blocked'));
            textarea.value = 'draft while typing';
            textarea.dispatchEvent(new Event('input'));
            await runtime.saveCurrentDraft().catch(() => {});

            expect(document.activeElement).toBe(textarea);
            expect(target.querySelector('.wie-mobile-save').textContent).toContain('保存失败');
            const bar = target.querySelector('.wie-error-bar');
            expect(bar.classList.contains('hidden')).toBe(false);
            expect(bar.textContent).toContain('保存失败：write blocked');
            const retry = bar.querySelector('[data-control="retry-save"]');
            const reread = bar.querySelector('[data-control="reread-world"]');
            expect(retry.hidden).toBe(false);
            expect(reread.hidden).toBe(false);

            await runtime.saveCurrentDraft();
            expect(target.querySelector('.wie-mobile-save').textContent).toContain('已保存');
            expect(bar.classList.contains('hidden')).toBe(true);
            expect(retry.hidden).toBe(true);
            expect(reread.hidden).toBe(true);
            expect(document.activeElement).toBe(textarea);
        }
        finally {
            unmount();
            target.remove();
        }
    });

    it('exposes useProbability and disables the probability input when probability is off', async () => {
        const target = document.body.appendChild(document.createElement('div'));
        const host = createMockHost();
        host._store.MyLore.entries[1] = {
            uid: 1, comment: '关闭概率条目', key: [], keysecondary: [], selective: false,
            content: '正文', constant: false, disable: false, order: 100, probability: 42, useProbability: false,
        };
        const runtime = new WorldInfoEditorRuntime(host);
        const dispose = mountWorldInfoEditorPage(target, { runtime, enabled: true, setEnabled: vi.fn() });
        try {
            await vi.waitFor(() => expect(target.querySelector('[data-control="use-probability"]')).not.toBeNull());
            const toggle = target.querySelector('[data-control="use-probability"]');
            const probability = target.querySelector('[data-field="probability"]');
            expect(toggle.checked).toBe(false);
            expect(probability.disabled).toBe(true);
            expect(probability.title).toContain('概率未启用');
            expect(target.textContent).toContain('概率未启用');

            toggle.checked = true;
            toggle.dispatchEvent(new Event('change'));
            await vi.waitFor(() => expect(runtime.state.currentDraft.useProbability).toBe(true));
            const enabledProbability = target.querySelector('[data-field="probability"]');
            expect(enabledProbability.disabled).toBe(false);
            enabledProbability.value = '77';
            enabledProbability.dispatchEvent(new Event('input'));
            await runtime.saveCurrentDraft();
            expect(host._store.MyLore.entries[1]).toMatchObject({ useProbability: true, probability: 77 });
            expect(host._store.MyLore.entries[1]).not.toHaveProperty('groupWeight');
        }
        finally { dispose(); target.remove(); }
    });

    it('saves only useProbability when toggling probability off on a sparse entry', async () => {
        const target = document.body.appendChild(document.createElement('div'));
        const host = createMockHost();
        host._store.MyLore.entries[1] = {
            uid: 1, comment: '默认开启概率', key: [], keysecondary: [], selective: false,
            content: '正文', constant: false, disable: false, order: 100,
        };
        const runtime = new WorldInfoEditorRuntime(host);
        const dispose = mountWorldInfoEditorPage(target, { runtime, enabled: true, setEnabled: vi.fn() });
        try {
            await vi.waitFor(() => expect(target.querySelector('[data-control="use-probability"]')).not.toBeNull());
            const toggle = target.querySelector('[data-control="use-probability"]');
            expect(toggle.checked).toBe(true);
            expect(target.querySelector('[data-field="probability"]').disabled).toBe(false);
            toggle.checked = false;
            toggle.dispatchEvent(new Event('change'));
            await vi.waitFor(() => expect(runtime.state.currentDraft.useProbability).toBe(false));
            expect(target.querySelector('[data-field="probability"]').disabled).toBe(true);
            await runtime.saveCurrentDraft();
            expect(host._store.MyLore.entries[1].useProbability).toBe(false);
            expect(host._store.MyLore.entries[1]).not.toHaveProperty('probability');
            expect(host._store.MyLore.entries[1]).not.toHaveProperty('groupWeight');
        }
        finally { dispose(); target.remove(); }
    });

    it('updates source labels and shows a notice on CHAT_CHANGED without replacing a dirty draft', async () => {
        const target = document.body.appendChild(document.createElement('div'));
        const host = createMockHost();
        host.activeWorldInfoBindings.mockReturnValue([{ name: 'MyLore', source: 'character' }]);
        const runtime = new WorldInfoEditorRuntime(host);
        const dispose = mountWorldInfoEditorPage(target, { runtime, enabled: true, setEnabled: vi.fn() });
        try {
            await vi.waitFor(() => expect(target.querySelector('.wie-select option')?.textContent).toContain('[当前角色] MyLore'));
            runtime.updateDraftField('comment', '未保存的草稿标题');
            host.activeWorldInfoBindings.mockReturnValue([{ name: 'MyLore', source: 'chat' }]);
            host.emitHostEvent('CHAT_CHANGED');
            await vi.waitFor(() => expect(target.querySelector('.feature-notice')?.textContent).toContain('聊天已切换，来源标记已更新'));
            expect(target.querySelector('.wie-select option').textContent).toContain('[当前聊天] MyLore');
            expect(runtime.state.currentDraft.comment).toBe('未保存的草稿标题');
            expect(runtime.state.dirty).toBe(true);
        }
        finally { runtime.cancelTimer(); dispose(); target.remove(); }
    });

    it('saves a dirty draft before returning to the list on mobile', async () => {
        const target = document.createElement('div');
        document.body.append(target);
        const host = createMockHost();
        const runtime = new WorldInfoEditorRuntime(host);
        const unmount = mountWorldInfoEditorPage(target, { runtime, enabled: true, setEnabled: vi.fn() });
        try {
            await vi.waitFor(() => expect(target.querySelectorAll('.wie-card')).toHaveLength(2));
            runtime.updateDraftField('comment', '未保存的标题');
            expect(runtime.state.dirty).toBe(true);

            // 窄容器顶部栏的保存标记与详情头部同源，未保存时可见。
            const saveChip = target.querySelector('.wie-mobile-save');
            expect(saveChip.textContent).toContain('未保存修改');

            const backButton = [...target.querySelectorAll('button')].find(button => button.textContent.includes('返回列表'));
            backButton.click();
            await vi.waitFor(() => expect(host.saveWorldInfo).toHaveBeenCalled());
            expect(runtime.state.dirty).toBe(false);
            expect(host._store.MyLore.entries[1].comment).toBe('未保存的标题');
        }
        finally { unmount(); target.remove(); }
    });
});

describe('WorldInfoEditorPage image separation', () => {
    it('leaves image management to the independent feature', async () => {
        const target = document.createElement('div');
        const runtime = new WorldInfoEditorRuntime(createMockHost());
        const unmount = mountWorldInfoEditorPage(target, { runtime, enabled: true, setEnabled: vi.fn() });
        try {
            await vi.waitFor(() => expect(target.querySelectorAll('.wie-card')).toHaveLength(2));
            expect(target.textContent).not.toContain('条目图片');
            expect(target.querySelector('input[type=file]')).toBeNull();
        } finally { unmount(); }
    });
});

describe('WorldInfoEditorPage authoritative entry keys', () => {
    it('shows uid-mismatched entries as anomalous by key and repairs them only after confirmation', async () => {
        const target = document.body.appendChild(document.createElement('div'));
        const host = createMockHost();
        host._store.MyLore.entries = {
            5: { uid: 7, comment: '错位条目', content: 'five', key: [], keysecondary: [], selective: false, disable: false, constant: false, order: 100 },
            7: { uid: 7, comment: '正常条目', content: 'seven', key: [], keysecondary: [], selective: false, disable: false, constant: false, order: 100 },
        };
        const runtime = new WorldInfoEditorRuntime(host);
        const unmount = mountWorldInfoEditorPage(target, { runtime, enabled: true, setEnabled: vi.fn() });
        try {
            await vi.waitFor(() => expect(target.querySelectorAll('.wie-card')).toHaveLength(2));
            const bad = target.querySelector('.wie-card-broken[data-uid="5"]');
            expect(bad).not.toBeNull();
            expect(bad.textContent).toContain('#5');
            expect(bad.textContent).toContain('结构异常（UID 不一致）');
            const good = target.querySelector('.wie-card[data-uid="7"]');
            expect(good.classList.contains('wie-card-broken')).toBe(false);

            good.click();
            await vi.waitFor(() => expect(target.querySelector('input[aria-label="标题 / 注释"]')?.value).toBe('正常条目'));

            const repairButton = () => [...target.querySelectorAll('.wie-card-broken[data-uid="5"] button')]
                .find(button => button.textContent.includes('修复 UID'));
            repairButton().click();
            let dialog = document.querySelector('dialog.ttk-confirm[open]');
            expect(dialog?.textContent).toContain('#5');
            dialog.querySelector('button').click();
            await vi.waitFor(() => expect(document.querySelector('dialog.ttk-confirm[open]')).toBeNull());
            expect(host.saveWorldInfo).not.toHaveBeenCalled();
            expect(host._store.MyLore.entries[5].uid).toBe(7);

            repairButton().click();
            dialog = document.querySelector('dialog.ttk-confirm[open]');
            [...dialog.querySelectorAll('button')].find(button => button.textContent === '修复 UID').click();
            await vi.waitFor(() => expect(host._store.MyLore.entries[5].uid).toBe(5));
            expect(host._store.MyLore.entries[7].uid).toBe(7);
            await vi.waitFor(() => expect(target.querySelector('.wie-card-broken')).toBeNull());
            expect(target.querySelector('.wie-card[data-uid="5"]').textContent).not.toContain('结构异常');
            expect(runtime.getStats()).toMatchObject({ total: 2, active: 2 });
            target.querySelector('.wie-card[data-uid="5"]').click();
            await vi.waitFor(() => expect(target.querySelector('input[aria-label="标题 / 注释"]')?.value).toBe('错位条目'));
        }
        finally {
            document.querySelector('dialog.ttk-confirm')?.remove();
            unmount();
            target.remove();
        }
    });

    it('deletes a uid-mismatched entry by its original key without touching the internal uid target', async () => {
        const target = document.body.appendChild(document.createElement('div'));
        const host = createMockHost();
        host._store.MyLore.entries = {
            5: { uid: 6, comment: '错位待删', content: 'five', key: [], keysecondary: [], selective: false, disable: false, constant: false, order: 100 },
            6: { uid: 6, comment: '正常保留', content: 'six', key: [], keysecondary: [], selective: false, disable: false, constant: false, order: 100 },
        };
        const runtime = new WorldInfoEditorRuntime(host);
        const unmount = mountWorldInfoEditorPage(target, { runtime, enabled: true, setEnabled: vi.fn() });
        try {
            await vi.waitFor(() => expect(target.querySelectorAll('.wie-card')).toHaveLength(2));
            const bad = target.querySelector('.wie-card-broken[data-uid="5"]');
            expect(bad).not.toBeNull();
            expect(bad.textContent).toContain('结构异常（UID 不一致）');
            bad.querySelector('.danger-button').click();
            const dialog = document.querySelector('dialog.ttk-confirm[open]');
            expect(dialog?.textContent).toContain('#5');
            dialog.querySelector('.danger-button').click();
            await vi.waitFor(() => expect(host._store.MyLore.entries).not.toHaveProperty('5'));
            expect(host._store.MyLore.entries[6]).toEqual({ uid: 6, comment: '正常保留', content: 'six', key: [], keysecondary: [], selective: false, disable: false, constant: false, order: 100 });
            await vi.waitFor(() => expect(target.querySelectorAll('.wie-card')).toHaveLength(1));
            expect(target.querySelector('.wie-card[data-uid="6"]').classList.contains('wie-card-broken')).toBe(false);
        }
        finally {
            document.querySelector('dialog.ttk-confirm')?.remove();
            unmount();
            target.remove();
        }
    });
});
