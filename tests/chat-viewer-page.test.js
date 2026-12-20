import { describe, expect, it, vi } from 'vitest';
import { buildChatViewModel } from '../src/features/chat-viewer/model.js';
import { highlightedText, mountChatViewerPage } from '../src/features/chat-viewer/ChatViewerPage.js';

const model = buildChatViewModel({
    identity: { stableId: 'chat-1', label: '当前聊天', ref: { kind: 'character' } },
    messages: [{ is_user: true, is_system: false, name: 'User', mes: '<img src=x> Alpha [one]' }],
});

function runtime() {
    const state = { active: true, busy: false, stale: false, model, status: '已读取', error: '' };
    return {
        state,
        subscribe: vi.fn(() => vi.fn()),
        refresh: vi.fn(async () => model),
        range: vi.fn(async () => ({ model, items: model.items })),
        search: vi.fn(async () => ({ model, items: model.items })),
        jump: vi.fn(async () => model.items[0]),
    };
}

describe('chat viewer page', () => {
    it('highlights literal matches as safe DOM text', () => {
        const target = document.createElement('div');
        target.append(highlightedText('<img src=x> Alpha [one]', 'alpha [one]'));
        expect(target.querySelector('img')).toBeNull();
        expect(target.querySelector('mark')?.textContent).toBe('Alpha [one]');
        expect(target.textContent).toBe('<img src=x> Alpha [one]');
    });

    it('searches in the iframe page and closes the workbench only after a successful jump', async () => {
        const target = document.createElement('div');
        const viewerRuntime = runtime();
        const closeWorkbench = vi.fn();
        const dispose = mountChatViewerPage(target, {
            enabled: true,
            runtime: viewerRuntime,
            closeWorkbench,
            setEnabled: vi.fn(async () => undefined),
        });
        await vi.waitFor(() => expect(target.querySelector('[data-absolute-index]')).not.toBeNull());

        [...target.querySelectorAll('button')].find(button => button.textContent === '正文搜索')?.click();
        const input = target.querySelector('input[aria-label="正文关键词"]');
        input.value = 'alpha [one]';
        input.dispatchEvent(new Event('input'));
        target.querySelector('[data-viewer-search]')?.click();
        await vi.waitFor(() => expect(target.querySelector('mark')?.textContent).toBe('Alpha [one]'));

        [...target.querySelectorAll('button')].find(button => button.textContent === '跳转')?.click();
        await vi.waitFor(() => expect(viewerRuntime.jump).toHaveBeenCalledOnce());
        expect(closeWorkbench).toHaveBeenCalledOnce();
        dispose();
    });

    it('shows an unreadable placeholder without blocking healthy cards or mislabeling swipe metadata', async () => {
        const target = document.createElement('div');
        const viewerRuntime = runtime();
        const degraded = buildChatViewModel({ identity: model.identity, messages: [null, { is_user: true, mes: 'healthy', swipes: ['healthy'], swipe_id: 5 }] });
        viewerRuntime.state.model = degraded;
        viewerRuntime.refresh = vi.fn(async () => degraded);
        const dispose = mountChatViewerPage(target, { enabled: true, runtime: viewerRuntime, closeWorkbench: vi.fn(), setEnabled: vi.fn() });
        await vi.waitFor(() => expect(target.querySelectorAll('[data-absolute-index]')).toHaveLength(2));
        const cards = target.querySelectorAll('[data-absolute-index]');
        expect(cards[0].textContent).toContain('原始索引 0');
        expect([...cards[0].querySelectorAll('button')].every(button => button.disabled)).toBe(true);
        expect(cards[1].textContent).toContain('healthy');
        expect(cards[1].textContent).toContain('swipe ?/1');
        expect([...cards[1].querySelectorAll('button')].find(button => button.textContent === '跳转').disabled).toBe(false);
        expect(target.textContent).toContain('搜索结果不包含这些楼层');
        dispose();
    });

    it('keeps the workbench open when the host jump fails', async () => {
        const target = document.createElement('div');
        const viewerRuntime = runtime();
        viewerRuntime.jump = vi.fn(async () => { throw new Error('jump failed'); });
        const closeWorkbench = vi.fn();
        const dispose = mountChatViewerPage(target, {
            enabled: true,
            runtime: viewerRuntime,
            closeWorkbench,
            setEnabled: vi.fn(async () => undefined),
        });
        await vi.waitFor(() => expect(target.querySelector('[data-absolute-index]')).not.toBeNull());
        [...target.querySelectorAll('button')].find(button => button.textContent === '跳转')?.click();
        await vi.waitFor(() => expect(target.textContent).toContain('jump failed'));
        expect(closeWorkbench).not.toHaveBeenCalled();
        dispose();
    });

    it('clamps a stale range and drops old results after refreshing a shrunken chat', async () => {
        const target = document.createElement('div');
        const initial = buildChatViewModel({
            identity: model.identity,
            messages: Array.from({ length: 5 }, (_, index) => ({ is_user: true, is_system: false, name: 'User', mes: `message ${index}` })),
        });
        const shrunk = buildChatViewModel({
            identity: model.identity,
            messages: Array.from({ length: 2 }, (_, index) => ({ is_user: true, is_system: false, name: 'User', mes: `message ${index}` })),
        });
        let current = initial;
        const viewerRuntime = runtime();
        viewerRuntime.state.model = initial;
        viewerRuntime.refresh = vi.fn(async () => {
            viewerRuntime.state.model = current;
            viewerRuntime.state.stale = false;
            viewerRuntime.state.status = `已读取 ${current.items.length} 个对话楼层`;
            return current;
        });
        const dispose = mountChatViewerPage(target, {
            enabled: true,
            runtime: viewerRuntime,
            closeWorkbench: vi.fn(),
            setEnabled: vi.fn(async () => undefined),
        });
        await vi.waitFor(() => expect(target.querySelectorAll('[data-absolute-index]')).toHaveLength(5));

        current = shrunk;
        [...target.querySelectorAll('button')].find(button => button.textContent === '刷新当前聊天')?.click();
        await vi.waitFor(() => expect(target.querySelectorAll('[data-absolute-index]')).toHaveLength(2));
        expect(target.textContent).not.toContain('楼层范围必须满足');
        expect(target.querySelector('[data-control="range-start"]').value).toBe('1');
        expect(target.querySelector('[data-control="range-end"]').value).toBe('2');
        expect(target.textContent).not.toContain('message 2');
        dispose();
    });

    it('falls back to the default range when the stored start is beyond the refreshed chat', async () => {
        const target = document.createElement('div');
        const initial = buildChatViewModel({
            identity: model.identity,
            messages: Array.from({ length: 5 }, (_, index) => ({ is_user: true, is_system: false, name: 'User', mes: `message ${index}` })),
        });
        const shrunk = buildChatViewModel({
            identity: model.identity,
            messages: [{ is_user: true, is_system: false, name: 'User', mes: 'message 0' }],
        });
        let current = initial;
        const viewerRuntime = runtime();
        viewerRuntime.state.model = initial;
        viewerRuntime.refresh = vi.fn(async () => {
            viewerRuntime.state.model = current;
            viewerRuntime.state.stale = false;
            return current;
        });
        const dispose = mountChatViewerPage(target, {
            enabled: true,
            runtime: viewerRuntime,
            closeWorkbench: vi.fn(),
            setEnabled: vi.fn(async () => undefined),
        });
        await vi.waitFor(() => expect(target.querySelectorAll('[data-absolute-index]')).toHaveLength(5));

        const start = target.querySelector('[data-control="range-start"]');
        const end = target.querySelector('[data-control="range-end"]');
        start.value = '4';
        start.dispatchEvent(new Event('input'));
        end.value = '5';
        end.dispatchEvent(new Event('input'));
        current = shrunk;
        [...target.querySelectorAll('button')].find(button => button.textContent === '刷新当前聊天')?.click();
        await vi.waitFor(() => expect(target.querySelectorAll('[data-absolute-index]')).toHaveLength(1));
        expect(target.textContent).not.toContain('楼层范围必须满足');
        expect(target.querySelector('[data-control="range-start"]').value).toBe('1');
        expect(target.querySelector('[data-control="range-end"]').value).toBe('1');
        dispose();
    });

    it('clears the stored range after a refresh returns an empty chat', async () => {
        const target = document.createElement('div');
        const initial = buildChatViewModel({
            identity: model.identity,
            messages: [{ is_user: true, is_system: false, name: 'User', mes: 'message 0' }],
        });
        const empty = buildChatViewModel({ identity: model.identity, messages: [] });
        let current = initial;
        const viewerRuntime = runtime();
        viewerRuntime.state.model = initial;
        viewerRuntime.refresh = vi.fn(async () => {
            viewerRuntime.state.model = current;
            viewerRuntime.state.stale = false;
            return current;
        });
        const dispose = mountChatViewerPage(target, {
            enabled: true,
            runtime: viewerRuntime,
            closeWorkbench: vi.fn(),
            setEnabled: vi.fn(async () => undefined),
        });
        await vi.waitFor(() => expect(target.querySelectorAll('[data-absolute-index]')).toHaveLength(1));

        current = empty;
        [...target.querySelectorAll('button')].find(button => button.textContent === '刷新当前聊天')?.click();
        await vi.waitFor(() => expect(target.querySelectorAll('[data-absolute-index]')).toHaveLength(0));
        expect(target.textContent).not.toContain('楼层范围必须满足');
        expect(target.querySelector('[data-control="range-start"]').value).toBe('');
        expect(target.querySelector('[data-control="range-end"]').value).toBe('');
        dispose();
    });

    it('preserves search input focus, caret and scroll position after running search', async () => {
        const wrapper = document.createElement('div');
        const target = document.createElement('div');
        wrapper.append(target);
        document.body.append(wrapper);
        const viewerRuntime = runtime();
        const dispose = mountChatViewerPage(target, {
            enabled: true,
            runtime: viewerRuntime,
            closeWorkbench: vi.fn(),
            setEnabled: vi.fn(async () => undefined),
        });
        await vi.waitFor(() => expect(target.querySelector('[data-absolute-index]')).not.toBeNull());

        [...target.querySelectorAll('button')].find(button => button.textContent === '正文搜索')?.click();
        wrapper.scrollTop = 64;
        const input = target.querySelector('input[aria-label="正文关键词"]');
        input.focus();
        input.value = 'alpha';
        input.dispatchEvent(new Event('input'));
        input.setSelectionRange(1, 4);
        input.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter' }));

        await vi.waitFor(() => expect(target.querySelector('mark')?.textContent).toBe('Alpha'));
        const nextInput = target.querySelector('input[aria-label="正文关键词"]');
        expect(document.activeElement).toBe(nextInput);
        expect([nextInput.selectionStart, nextInput.selectionEnd]).toEqual([1, 4]);
        expect(wrapper.scrollTop).toBe(64);
        dispose();
        wrapper.remove();
    });
});
