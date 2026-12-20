import { describe, expect, it, vi } from 'vitest';
import { mountChatCleanerPage } from '../src/features/chat-cleaner/ChatCleanerPage.js';
import { createDefaultSettings } from '../src/features/chat-cleaner/schema.js';

function button(target, text) {
    return [...target.querySelectorAll('button')].find(item => item.textContent === text);
}

function runtime() {
    const plan = {
        stats: {
            totalMessages: 2, eligibleMessages: 2, excludedSystemMessages: 0,
            excludedToolMessages: 0, hiddenEligibleMessages: 0, compactEligibleMessages: 0,
            scannedMessages: 2, changedMessages: 1, bodyRemovedChars: 4,
            reasoningRemovedChars: 0,
        },
        warnings: [],
        changes: [{
            messageIndex: 0,
            bodyPatches: [{ swipeIndex: 0, before: '<x>text</x>', after: 'text' }],
            reasoningPatches: [],
            emptySwipeIndexes: [],
        }],
    };
    const listeners = new Set();
    const cleaner = {
        state: {
            settings: createDefaultSettings(), currentPlan: plan, busy: false, stale: false,
            error: '', status: '清洗完成。', progress: null,
        },
        subscribe: vi.fn(listener => { listeners.add(listener); return () => listeners.delete(listener); }),
        emit: () => { for (const listener of listeners) listener(cleaner.state); },
        loadProgress: vi.fn(async () => undefined),
        previewManual: vi.fn(async () => plan),
        commitManual: vi.fn(async () => ({ persisted: true, localMirror: true })),
        saveSettings: vi.fn(async () => undefined),
        resetProgress: vi.fn(async () => ({ persisted: true, localMirror: true })),
        resetSettings: vi.fn(async () => undefined),
        clearError: vi.fn(),
    };
    return cleaner;
}

describe('chat cleaner high-risk actions', () => {
    it('shows a default-off candidate clearing control with save before options', async () => {
        const cleaner = runtime();
        const target = document.createElement('div');
        mountChatCleanerPage(target, { runtime: cleaner, enabled: true, setEnabled: vi.fn() });
        button(target, '规则设置').click();
        const input = [...target.querySelectorAll('input[type="checkbox"]')]
            .find(node => node.parentElement?.textContent.includes('清除其它 swipes'));
        expect(input.checked).toBe(false);
        expect(input.parentElement.textContent).toContain('手动和自动');
        const save = button(target, '保存规则');
        expect(save.compareDocumentPosition(input) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
        input.checked = true;
        input.dispatchEvent(new Event('change'));
        button(target, '保存规则').click();
        await vi.waitFor(() => expect(cleaner.saveSettings).toHaveBeenCalledWith(expect.objectContaining({ clearSwipes: true })));
    });
    it('shows candidate-only changes and every warning before confirmation', async () => {
        const cleaner = runtime();
        cleaner.state.currentPlan.stats.removedSwipes = 2;
        cleaner.state.currentPlan.stats.removedAgentStates = 1;
        cleaner.state.currentPlan.changes[0].bodyPatches = [];
        cleaner.state.currentPlan.changes[0].clearSwipesPatch = { currentSwipe: 1, removedCount: 2, removedAgentStateIds: ['state-old'] };
        cleaner.state.currentPlan.warnings = Array.from({ length: 7 }, (_, index) => `楼层 ${index}：异常保留`);
        const target = document.createElement('div');
        mountChatCleanerPage(target, { runtime: cleaner, enabled: true, setEnabled: vi.fn() });
        button(target, '扫描并预览').click();
        await vi.waitFor(() => expect(button(target, '永久提交清洗').disabled).toBe(false));
        expect(target.textContent).toContain('清除 2 个候选');
        expect(target.textContent).toContain('楼层 6：异常保留');
        button(target, '永久提交清洗').click();
        await vi.waitFor(() => expect(document.body.textContent).toContain('将删除 2 个其它候选及其 swipe_info'));
        expect(document.body.textContent).toContain('将请求宿主清理 1 个关联的 Agent 持久状态');
        expect(document.body.textContent).toContain('不会发送 MESSAGE_SWIPE_DELETED 事件');
        expect(document.body.textContent).toContain('请先自行备份');
        button(document.body, '确认永久提交').click();
        await vi.waitFor(() => expect(cleaner.commitManual).toHaveBeenCalledWith(false, cleaner.state.currentPlan));
    });
    it('disables commit and prompts a rescan when the chat mutates after preview', async () => {
        const cleaner = runtime();
        const target = document.createElement('div');
        mountChatCleanerPage(target, { runtime: cleaner, enabled: true, setEnabled: vi.fn() });
        button(target, '扫描并预览').click();
        await vi.waitFor(() => expect(button(target, '永久提交清洗').disabled).toBe(false));

        cleaner.state.stale = true;
        cleaner.emit();

        expect(button(target, '永久提交清洗').disabled).toBe(true);
        expect(target.textContent).toContain('聊天已发生变化');
        expect(target.textContent).toContain('重新扫描');
    });

    it('keeps commit above the preview and invalidates it when scan inputs change', async () => {
        const cleaner = runtime();
        const target = document.createElement('div');
        document.body.append(target);
        mountChatCleanerPage(target, { runtime: cleaner, enabled: true, setEnabled: vi.fn() });

        button(target, '扫描并预览').click();
        await vi.waitFor(() => expect(button(target, '永久提交清洗').disabled).toBe(false));
        const commit = button(target, '永久提交清洗');
        const firstPreviewRow = [...target.querySelectorAll('button')].find(node => node.textContent.startsWith('楼层 '));
        expect(commit.compareDocumentPosition(firstPreviewRow) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();

        const keep = target.querySelector('.number-input');
        keep.value = '2';
        keep.dispatchEvent(new Event('input'));
        keep.dispatchEvent(new Event('change'));
        expect(button(target, '永久提交清洗').disabled).toBe(true);
        expect(target.textContent).toContain('请重新扫描后再永久提交');
    });

    it('does not read chat progress while disabled and loads it after enabling', async () => {
        const cleaner = runtime();
        const target = document.createElement('div');
        const setEnabled = vi.fn(async () => undefined);
        const dispose = mountChatCleanerPage(target, { runtime: cleaner, enabled: false, setEnabled });
        try {
            expect(cleaner.loadProgress).not.toHaveBeenCalled();
            expect(target.textContent).toContain('启用前不会读取聊天');
            button(target, '运行状态').click();
            expect(target.textContent).toContain('功能启用后读取');
            expect(button(target, '重置当前聊天断点').disabled).toBe(true);

            const master = target.querySelector('[data-control="master"]');
            master.checked = true;
            master.dispatchEvent(new Event('change'));
            await vi.waitFor(() => expect(cleaner.loadProgress).toHaveBeenCalledOnce());
        }
        finally {
            dispose();
        }
    });

    it('labels empty message bodies and empty swipe candidates separately in confirmation', async () => {
        const cleaner = runtime();
        const plan = cleaner.state.currentPlan;
        plan.changes = [
            { messageIndex: 0, bodyPatches: [{ swipeIndex: null, before: '<x>all</x>', after: '' }], reasoningPatches: [], emptySwipeIndexes: [null] },
            { messageIndex: 1, bodyPatches: [{ swipeIndex: 1, before: '<x>all</x>', after: '' }], reasoningPatches: [], emptySwipeIndexes: [1] },
        ];
        plan.stats.changedMessages = 2;
        const target = document.createElement('div');
        document.body.append(target);
        const dispose = mountChatCleanerPage(target, { runtime: cleaner, enabled: true, setEnabled: vi.fn() });
        try {
            button(target, '扫描并预览').click();
            await vi.waitFor(() => expect(button(target, '永久提交清洗').disabled).toBe(false));
            expect(target.textContent).toContain('楼层 0 的消息正文将变为空字符串');
            expect(target.textContent).toContain('楼层 1 候选 2 将变为空字符串');

            button(target, '永久提交清洗').click();
            await vi.waitFor(() => expect(document.body.textContent).toContain('确认保存空正文与空候选'));
            expect(document.body.textContent).toContain('本次将保存为空字符串');
            expect(document.body.textContent).not.toContain('空 swipe');
            button(document.body, '确认永久提交').click();
            await vi.waitFor(() => expect(cleaner.commitManual).toHaveBeenCalledWith(true, plan));
        }
        finally {
            dispose();
            target.remove();
        }
    });

    it('keeps focus, caret and scroll when a save notice expires during rule editing', async () => {
        vi.useFakeTimers();
        const wrapper = document.createElement('div');
        const target = document.createElement('div');
        wrapper.append(target);
        document.body.append(wrapper);
        const cleaner = runtime();
        const dispose = mountChatCleanerPage(target, { runtime: cleaner, enabled: true, setEnabled: vi.fn() });
        try {
            button(target, '规则设置').click();
            button(target, '添加字面规则').click();
            button(target, '保存规则').click();
            await vi.advanceTimersByTimeAsync(0);
            expect(target.querySelector('.feature-notice')?.textContent).toContain('设置已保存');

            wrapper.scrollTop = 80;
            const start = target.querySelector('input[placeholder="开始标记（可单独使用）"]');
            start.focus();
            start.value = '<think>';
            start.dispatchEvent(new Event('input'));
            start.setSelectionRange(1, 6);

            await vi.advanceTimersByTimeAsync(4500);

            const nextStart = target.querySelector('input[placeholder="开始标记（可单独使用）"]');
            expect(target.querySelector('.feature-notice')).toBeNull();
            expect(document.activeElement).toBe(nextStart);
            expect([nextStart.selectionStart, nextStart.selectionEnd]).toEqual([1, 6]);
            expect(wrapper.scrollTop).toBe(80);
        }
        finally {
            dispose();
            vi.useRealTimers();
            wrapper.remove();
        }
    });
});
