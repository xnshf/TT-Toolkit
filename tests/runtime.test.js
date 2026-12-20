import { describe, expect, it, vi } from 'vitest';
import { ChatCleanerRuntime } from '../src/features/chat-cleaner/runtime.js';
import { createDefaultSettings } from '../src/features/chat-cleaner/schema.js';
import { ToolkitError } from '../src/kernel/errors.js';

function assistant(mes, reasoning = '') {
    const extra = reasoning ? { reasoning, reasoning_duration: 4, reasoning_signature: 'keep' } : {};
    return {
        is_user: false,
        is_system: false,
        name: 'Char',
        mes,
        swipes: [mes],
        swipe_id: 0,
        extra,
        swipe_info: [{ extra: structuredClone(extra) }],
    };
}

function user(mes) {
    return { is_user: true, is_system: false, name: 'User', mes };
}

function fakeHost(initialMessages, initialProgress = null) {
    const chat = structuredClone(initialMessages);
    let progress = initialProgress;
    const host = {
        identity: vi.fn(async () => ({ stableId: 'chat-1', label: 'Test chat', ref: { kind: 'character' } })),
        chatAlias: () => 'chat-1',
        globalGet: vi.fn(async () => null),
        globalSet: vi.fn(async () => undefined),
        globalDelete: vi.fn(async () => undefined),
        chatExtensionGet: vi.fn(async () => progress),
        beforeProgressWrite: async () => undefined,
        chatExtensionSet: vi.fn(async (_stableId, _namespace, value, { beforeWrite } = {}) => {
            await host.beforeProgressWrite();
            beforeWrite?.();
            progress = value;
            return { persisted: true, localMirror: true };
        }),
        isGenerationInProgress: vi.fn(() => false),
        onHostEvent: vi.fn((name, handler) => {
            if (name === 'GENERATION_STARTED') {
                host.emitGenerationStarted = handler;
                return () => { host.emitGenerationStarted = null; };
            }
            if (name === 'CHAT_CHANGED') {
                host.emitChatChanged = handler;
                return () => { host.emitChatChanged = null; };
            }
            throw new Error(`Unexpected event ${name}`);
        }),
        snapshot: vi.fn(async () => ({ identity: await host.identity(), messages: structuredClone(chat) })),
        onGenerationEnded: vi.fn((handler, onSkipped) => {
            host.emitGenerationEnded = handler;
            host.emitGenerationSkipped = onSkipped;
            return () => { host.emitGenerationEnded = null; };
        }),
        onChatMutated: vi.fn(handler => {
            host.emitChatMutated = handler;
            return () => { host.emitChatMutated = null; };
        }),
        context: { get chat() { return chat; }, chatMetadata: {} },
        assertIdentity: vi.fn(async () => undefined),
        saveCurrentChat: vi.fn(async () => undefined),
        refreshChangedMessages: vi.fn(async () => ({ mode: 'rerender', count: 1 })),
        reloadCurrentChat: vi.fn(async () => undefined),
        pruneChatAgentStates: vi.fn(async (_identity, ids) => ({ outcome: 'pruned', candidateCount: ids.length, removedCount: ids.length })),
    };
    return host;
}

function mockLogger() {
    return { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() };
}

async function makeRuntime(messages, overrides = {}) {
    const settings = createDefaultSettings();
    settings.auto.enabled = true;
    settings.auto.keepAssistant = 1;
    settings.auto.keepUser = 1;
    Object.assign(settings, overrides.settings ?? {});
    const host = fakeHost(messages);
    host.globalGet = vi.fn(async () => settings);
    const log = mockLogger();
    const runtime = new ChatCleanerRuntime(host, log);
    await runtime.initialize();
    await runtime.activate();
    return { host, log, runtime };
}

describe('auto clean runtime', () => {
    it('establishes the baseline on activation so the first generation can clean', async () => {
        const messages = [user('u1'), assistant('a1', 'thought 1'), user('u2'), assistant('a2', 'thought 2')];
        const { host, log, runtime } = await makeRuntime(messages);
        expect(runtime.state.progress?.rulesFingerprint).toBeTruthy();
        expect(host.chatExtensionSet).toHaveBeenCalledTimes(1);
        expect(host.saveCurrentChat).not.toHaveBeenCalled();
        expect(log.info).toHaveBeenCalledWith('auto.baseline_created', expect.objectContaining({
            data: expect.objectContaining({ trigger: 'activate' }),
        }));
        log.info.mockClear();

        host.context.chat.push(user('u3'), assistant('a3', 'thought 3'));
        await host.emitGenerationEnded(6);
        await runtime.queue;
        expect(log.info).toHaveBeenCalledWith('auto.committed', expect.anything());
        expect(host.context.chat[3].extra.reasoning).toBe('');
    });

    it('establishes a baseline when auto cleaning is saved on and when rules change', async () => {
        const settings = createDefaultSettings();
        settings.auto.enabled = false;
        const host = fakeHost([user('u1'), assistant('a1', 'thought 1')]);
        host.globalGet = vi.fn(async () => settings);
        const log = mockLogger();
        const runtime = new ChatCleanerRuntime(host, log);
        await runtime.initialize();
        await runtime.activate();
        expect(host.chatExtensionGet).not.toHaveBeenCalled();
        expect(host.chatExtensionSet).not.toHaveBeenCalled();

        const enabled = structuredClone(runtime.state.settings);
        enabled.auto = { enabled: true, keepAssistant: 1, keepUser: 1 };
        await runtime.saveSettings(enabled);
        expect(host.chatExtensionSet).toHaveBeenCalledTimes(1);
        expect(runtime.state.progress.rulesFingerprint).not.toBe('');
        expect(log.info).toHaveBeenCalledWith('auto.baseline_created', expect.objectContaining({
            data: expect.objectContaining({ trigger: 'settings' }),
        }));

        await runtime.saveSettings(structuredClone(runtime.state.settings));
        expect(host.chatExtensionSet).toHaveBeenCalledTimes(1);
        const changed = structuredClone(runtime.state.settings);
        changed.assistant.rules.push({ id: 'r', enabled: true, start: '<x>', end: '</x>' });
        await runtime.saveSettings(changed);
        expect(host.chatExtensionSet).toHaveBeenCalledTimes(2);
        expect(runtime.state.progress.rulesFingerprint).not.toBe('');
    });

    it('establishes a baseline after switching to a chat without progress', async () => {
        const { host, log, runtime } = await makeRuntime([user('u1'), assistant('a1')]);
        expect(host.chatExtensionSet).toHaveBeenCalledTimes(1);
        host.chatExtensionSet.mockClear();
        host.chatExtensionGet.mockResolvedValue(null);
        log.info.mockClear();
        host.emitChatChanged?.();
        await runtime.queue;
        expect(host.chatExtensionSet).toHaveBeenCalledTimes(1);
        expect(log.info).toHaveBeenCalledWith('auto.baseline_created', expect.objectContaining({
            data: expect.objectContaining({ trigger: 'chat-changed' }),
        }));
    });

    it('defers the activation baseline during generation and explains the fallback', async () => {
        const settings = createDefaultSettings();
        settings.auto.enabled = true;
        settings.auto.keepAssistant = 1;
        settings.auto.keepUser = 1;
        const host = fakeHost([user('u1'), assistant('a1', 'thought 1')]);
        host.globalGet = vi.fn(async () => settings);
        host.isGenerationInProgress.mockReturnValue(true);
        const log = mockLogger();
        const runtime = new ChatCleanerRuntime(host, log);
        await runtime.initialize();
        await runtime.activate();
        expect(host.chatExtensionSet).not.toHaveBeenCalled();
        expect(runtime.state.status).toContain('从下一条');
        expect(log.warn).not.toHaveBeenCalled();
    });

    it('keeps activation working without an open chat and defers the baseline', async () => {
        const settings = createDefaultSettings();
        settings.auto.enabled = true;
        const host = fakeHost([]);
        host.globalGet = vi.fn(async () => settings);
        host.snapshot.mockRejectedValue(new ToolkitError('NO_CHAT', '打开聊天后重试。'));
        const log = mockLogger();
        const runtime = new ChatCleanerRuntime(host, log);
        await runtime.initialize();
        await expect(runtime.activate()).resolves.toBeUndefined();
        expect(host.chatExtensionSet).not.toHaveBeenCalled();
        expect(runtime.state.status).toContain('没有可读取的聊天');
        expect(log.warn).not.toHaveBeenCalled();
    });

    it('runs when GENERATION_ENDED passes the host chat.length payload (off-by-one)', async () => {
        const messages = [user('u1'), assistant('a1', 'thought 1'), user('u2'), assistant('a2', 'thought 2')];
        const { host, log, runtime } = await makeRuntime(messages);
        expect(host.onGenerationEnded).toHaveBeenCalled();
        log.info.mockClear();

        host.context.chat.push(user('u3'), assistant('a3', 'thought 3'));
        await host.emitGenerationEnded(6);
        await runtime.queue;
        expect(log.info).toHaveBeenCalledWith('auto.committed', expect.anything());
        expect(log.debug).not.toHaveBeenCalledWith('auto.skipped', expect.anything());
        expect(runtime.mutable.progress.rulesFingerprint).not.toBe('');
    });

    it('abandons in-flight auto cleaning when a new generation starts, even before the host busy flag is set', async () => {
        const { host, log, runtime } = await makeRuntime([assistant('baseline'), assistant('old', 'keep until clean')]);
        await runtime.runAutomatic(2);
        host.context.chat.push(assistant('latest'));
        const original = structuredClone(host.context.chat);
        host.chatExtensionSet.mockClear();
        host.assertIdentity.mockImplementationOnce(async () => {
            host.emitGenerationStarted('normal', {}, false);
        });
        host.emitGenerationEnded(3);
        await vi.waitFor(() => expect(log.info).toHaveBeenCalledWith('auto.cancelled', expect.anything()));
        expect(host.context.chat).toEqual(original);
        expect(host.saveCurrentChat).not.toHaveBeenCalled();
        expect(host.reloadCurrentChat).not.toHaveBeenCalled();
        expect(host.chatExtensionSet).not.toHaveBeenCalled();
        await runtime.deactivate();
        expect(host.emitGenerationStarted).toBeNull();
        expect(host.emitGenerationEnded).toBeNull();
        expect(host.emitChatChanged).toBeNull();
        expect(host.emitChatMutated).toBeNull();
    });

    it('reports an unconfirmed end without saving the body or breakpoint', async () => {
        const { host, log, runtime } = await makeRuntime([assistant('body')]);
        host.chatExtensionSet.mockClear();
        host.emitGenerationSkipped('CLEANER_GENERATION_END_UNCONFIRMED');
        expect(runtime.state.status).toContain('手动预览');
        expect(host.saveCurrentChat).not.toHaveBeenCalled();
        expect(host.chatExtensionSet).not.toHaveBeenCalled();
        expect(log.warn).toHaveBeenCalledWith('auto.end_unconfirmed', { data: expect.objectContaining({ code: 'CLEANER_GENERATION_END_UNCONFIRMED' }) });
    });

    it('reports a saved manual breakpoint without showing it as the current chat after navigation', async () => {
        const { host, runtime } = await makeRuntime([assistant('body')]);
        host.chatExtensionSet.mockClear();
        const plan = await runtime.previewManual(0);
        host.chatExtensionSet.mockResolvedValueOnce({ persisted: true, localMirror: false });
        await expect(runtime.commitManual(false, plan)).resolves.toEqual({ persisted: true, localMirror: false });
        expect(runtime.state.progress).toBeNull();
        expect(runtime.state.currentPlan).toBeNull();
        expect(runtime.state.status).toMatch(/原聊天断点已保存.*未同步当前界面/);
        expect(host.chatExtensionSet).toHaveBeenCalledTimes(1);
    });

    it('leaves automatic baseline and progress-only manual writes unchanged during generation', async () => {
        const { host, runtime } = await makeRuntime([assistant('body')]);
        const progressBefore = structuredClone(runtime.state.progress);
        host.chatExtensionSet.mockClear();
        host.isGenerationInProgress.mockReturnValue(true);
        await runtime.runAutomatic(1);
        expect(host.chatExtensionSet).not.toHaveBeenCalled();
        const plan = await runtime.previewManual(0);
        expect(plan.changes).toHaveLength(0);
        host.isGenerationInProgress.mockReturnValue(false);
        host.beforeProgressWrite = async () => host.isGenerationInProgress.mockReturnValue(true);
        await expect(runtime.commitManual(false, plan)).rejects.toMatchObject({ code: 'CLEANER_GENERATION_ACTIVE' });
        expect(runtime.state.currentPlan).toBe(plan);
        expect(runtime.state.progress).toEqual(progressBefore);
        expect(host.saveCurrentChat).not.toHaveBeenCalled();
        expect(host.reloadCurrentChat).not.toHaveBeenCalled();
    });

    it('commits an incremental clean for the next generation', async () => {
        const messages = [user('u1'), assistant('a1', 'thought 1'), user('u2'), assistant('a2', 'thought 2')];
        const { host, log, runtime } = await makeRuntime(messages);
        log.info.mockClear();

        host.context.chat.push(user('u3'), assistant('a3', 'thought 3'));
        await host.emitGenerationEnded(6); // 增量清洗：负载 6，新消息索引 5
        await runtime.queue;
        expect(log.info).toHaveBeenCalledWith('auto.committed', expect.anything());

        expect(host.saveCurrentChat).toHaveBeenCalled();
        expect(host.refreshChangedMessages).toHaveBeenCalled();
        expect(host.reloadCurrentChat).not.toHaveBeenCalled();
        // 超出保留边界的旧楼层 reasoning 已被清空
        expect(host.context.chat[3].extra.reasoning).toBe('');
        expect(host.context.chat[3].swipe_info[0].extra.reasoning).toBe('');
        expect(runtime.mutable.progress.assistantThrough).toBe(3);
    });

    it('skips when the event payload resolves to a user message', async () => {
        const { host, log, runtime } = await makeRuntime([user('u1')]);
        const progressBefore = structuredClone(runtime.mutable.progress);
        log.info.mockClear();

        await host.emitGenerationEnded(1); // chat.length=1 → 目标为用户消息
        await runtime.queue;
        expect(log.debug).toHaveBeenCalledWith('auto.skipped', expect.anything());
        expect(log.info).not.toHaveBeenCalledWith('auto.baseline_created', expect.anything());
        expect(log.info).not.toHaveBeenCalledWith('auto.committed', expect.anything());
        expect(runtime.mutable.progress).toEqual(progressBefore);
    });

    it('runs for a hidden AI message without provenance and skips explicit system messages', async () => {
        const { host, log, runtime } = await makeRuntime([user('u1'), assistant('a1'), { is_system: true, mes: 'hidden AI' }]);
        log.info.mockClear();
        await host.emitGenerationEnded(3);
        await runtime.queue;
        expect(log.info).toHaveBeenCalledWith('auto.committed', expect.anything());
        expect(log.debug).not.toHaveBeenCalledWith('auto.skipped', expect.anything());
        expect(runtime.mutable.progress.assistantThrough).toBe(1);

        host.context.chat.push({ is_system: true, mes: 'system', extra: { type: 'generic' } });
        log.info.mockClear();
        log.debug.mockClear();
        await host.emitGenerationEnded(4);
        await runtime.queue;
        expect(log.debug).toHaveBeenCalledWith('auto.skipped', expect.anything());
        expect(log.info).not.toHaveBeenCalledWith('auto.committed', expect.anything());
    });

    it('hydrates only targeted cold floors and keeps all-swipe cleaning functional', async () => {
        const messages = [assistant('a<x>1</x>'), assistant('latest')];
        messages[0].swipes.push(null);
        messages[0].swipe_info.push(null);
        messages[0].tt_swipe_cold = { sourceId: 1, record: 1 };
        messages[1].tt_swipe_cold = { sourceId: 1, record: 2 };
        const { host, log, runtime } = await makeRuntime(messages);
        runtime.mutable.settings.assistant.rules.push({ id: 'r', enabled: true, start: '<x>', end: '</x>' });
        host.hydrateChatSwipes = vi.fn(async (_identity, index) => {
            host.context.chat[index].swipes[1] = 'b<x>2</x>';
            host.context.chat[index].swipe_info[1] = { extra: {} };
            delete host.context.chat[index].tt_swipe_cold;
        });
        const plan = await runtime.previewManual(1);
        expect(host.hydrateChatSwipes).toHaveBeenCalledOnce();
        expect(host.hydrateChatSwipes.mock.calls[0][1]).toBe(0);
        expect(plan.changes[0].bodyPatches.map(patch => patch.after)).toEqual(['a', 'b']);
        expect(plan.issues).toEqual([]);
        expect(log.warn).not.toHaveBeenCalledWith('message.degraded', expect.anything());
        await runtime.commitManual(false, plan);
        expect(host.context.chat[0].swipes).toEqual(['a', 'b']);
    });
    it('preserves failed cold candidates and logs actionable redacted warnings without blocking preview', async () => {
        const cold = { ...assistant('a<x>1</x>'), swipes: ['a<x>1</x>', null], swipe_info: [{ extra: {} }, null],
            tt_swipe_cold: { sourceId: 1, record: 1 } };
        const { host, log, runtime } = await makeRuntime([cold, assistant('safe', 'remove')], { settings: { clearSwipes: true } });
        runtime.mutable.settings.assistant.rules.push({ id: 'r', enabled: true, start: '<x>', end: '</x>' });
        host.hydrateChatSwipes = vi.fn(async () => { throw new Error('private-source-details'); });
        const plan = await runtime.previewManual(0);
        expect(plan.stats.changedMessages).toBe(2);
        expect(plan.stats.removedSwipes).toBe(0);
        expect(plan.nextProgress.assistantThrough).toBe(-1);
        expect(log.warn).toHaveBeenCalledWith('message.degraded', expect.objectContaining({ data: expect.objectContaining({
            messageIndex: 0, swipeIndex: 1, actualType: 'null', expected: 'string', reason: 'swipe-body-type-invalid',
            sourceLocation: 'chat-cleaner/plan.js:buildOperationPlan', outcome: 'field-preserved',
        }) }));
        expect(JSON.stringify(log.warn.mock.calls)).not.toMatch(/private-source-details|a<x>|sourceId/);
        expect(log.error).not.toHaveBeenCalled();
        await runtime.commitManual(false, plan);
        expect(host.context.chat[0].swipes).toEqual(['a', null]);
        expect(host.context.chat[0].tt_swipe_cold).toEqual({ sourceId: 1, record: 1 });
    });
    it('cancels a preview on identity change during hydration and clears old plans', async () => {
        const cold = { ...assistant('current'), tt_swipe_cold: { sourceId: 1, record: 1 } };
        const { host, log, runtime } = await makeRuntime([cold]);
        runtime.mutable.currentPlan = { old: true };
        host.hydrateChatSwipes = vi.fn(async () => { throw new ToolkitError('CHAT_CHANGED', 'chat changed'); });
        await expect(runtime.previewManual(0)).rejects.toThrow(/chat changed/);
        expect(runtime.state.currentPlan).toBeNull();
        expect(host.saveCurrentChat).not.toHaveBeenCalled();
        expect(log.warn).toHaveBeenCalledWith('operation.failed', expect.objectContaining({ data: expect.objectContaining({ reason: 'chat-changed' }) }));
        expect(log.error).not.toHaveBeenCalled();
    });
    it('rejects confirmation for a replaced preview', async () => {
        const { runtime, host } = await makeRuntime([assistant('body', 'reasoning')]);
        const old = await runtime.previewManual(0);
        await runtime.previewManual(0);
        await expect(runtime.commitManual(false, old)).rejects.toThrow(/计划已改变/);
        expect(host.saveCurrentChat).not.toHaveBeenCalled();
    });
    it('marks a manual preview stale on chat mutation and refuses to commit it', async () => {
        const { runtime, host, log } = await makeRuntime([assistant('body', 'reasoning')]);
        expect(host.onChatMutated).toHaveBeenCalledTimes(1);
        host.chatExtensionSet.mockClear();
        const plan = await runtime.previewManual(0);
        expect(runtime.state.stale).toBe(false);
        log.debug.mockClear();
        host.emitChatMutated({ type: 'MESSAGE_EDITED', args: [] });
        expect(runtime.state.stale).toBe(true);
        expect(runtime.state.status).toContain('重新扫描');
        expect(log.debug).toHaveBeenCalledWith('preview.marked_stale', { data: { eventType: 'MESSAGE_EDITED' } });
        await expect(runtime.commitManual(false, plan)).rejects.toMatchObject({ code: 'STALE_PLAN' });
        expect(host.saveCurrentChat).not.toHaveBeenCalled();
        expect(host.refreshChangedMessages).not.toHaveBeenCalled();
        expect(host.chatExtensionSet).not.toHaveBeenCalled();
    });
    it('clears stale state after rescanning and unsubscribes chat mutations on deactivate', async () => {
        const { runtime, host } = await makeRuntime([assistant('body', 'reasoning')]);
        await runtime.previewManual(0);
        host.emitChatMutated({ type: 'MESSAGE_DELETED', args: [] });
        expect(runtime.state.stale).toBe(true);
        const plan = await runtime.previewManual(0);
        expect(runtime.state.stale).toBe(false);
        await expect(runtime.commitManual(false, plan)).resolves.toMatchObject({ persisted: true });
        expect(runtime.state.currentPlan).toBeNull();
        expect(runtime.state.stale).toBe(false);
        await runtime.deactivate();
        expect(host.emitChatMutated).toBeNull();
    });
    it('reports a failed refresh separately and does not advance progress or leave a reusable preview', async () => {
        const { host, log, runtime } = await makeRuntime([assistant('a', 'thought')]);
        host.chatExtensionSet.mockClear();
        await runtime.previewManual(0);
        host.refreshChangedMessages.mockRejectedValue(new Error('private host error detail'));
        await expect(runtime.commitManual(false)).rejects.toMatchObject({ code: 'CLEANER_REFRESH_FAILED' });
        expect(host.reloadCurrentChat).not.toHaveBeenCalled();
        expect(host.chatExtensionSet).not.toHaveBeenCalled();
        expect(runtime.state.currentPlan).toBeNull();
        expect(runtime.state.error).toContain('宿主已返回正文保存成功');
        expect(runtime.state.error).not.toContain('private host error detail');
        expect(log.warn).toHaveBeenCalledWith('operation.failed', expect.objectContaining({ data: expect.objectContaining({
            code: 'CLEANER_REFRESH_FAILED', stage: 'chat.refresh', outcome: 'saved-without-completing',
        }) }));
    });
    it('automatically clears other candidates but retries anomalous floors without blocking healthy ones', async () => {
        const { runtime, host, log } = await makeRuntime([assistant('baseline')], { settings: { clearSwipes: true } });
        await runtime.runAutomatic(1);
        const bad = { ...assistant('broken'), swipes: ['broken', null], swipe_info: [{}, null], tt_swipe_cold: { sourceId: 1, record: 2 } };
        const good = { ...assistant('selected'), swipes: ['selected', 'old'], swipe_info: [{ extra: { keep: true } }, {}] };
        host.context.chat.push(bad, good, assistant('latest'));
        host.hydrateChatSwipes = vi.fn(async () => { throw new ToolkitError('SWIPE_LOAD_FAILED', 'load failed'); });
        await runtime.runAutomatic(4);
        expect(host.context.chat[2].swipes).toEqual(['selected']);
        expect(host.context.chat[1].swipes).toEqual(['broken', null]);
        expect(runtime.state.progress.assistantThrough).toBe(0);
        expect(runtime.state.status).toContain('局部警告');
        expect(log.error).not.toHaveBeenCalled();
        expect(host.saveCurrentChat).toHaveBeenCalledOnce();
    });
    it('bounds repeated cold-hydration retries, advances the watermark, and stops retrying the floor', async () => {
        const { runtime, host, log } = await makeRuntime([assistant('baseline')], { settings: { clearSwipes: true } });
        await runtime.runAutomatic(1);
        const bad = { ...assistant('broken'), swipes: ['broken', null], swipe_info: [{ extra: {} }, null],
            tt_swipe_cold: { sourceId: 1, record: 2 } };
        const good = { ...assistant('selected'), swipes: ['selected', 'old'], swipe_info: [{ extra: { keep: true } }, {}] };
        host.context.chat.push(bad, good, assistant('latest'));
        host.hydrateChatSwipes = vi.fn(async () => { throw new ToolkitError('SWIPE_LOAD_FAILED', 'load failed'); });
        await runtime.runAutomatic(4);
        expect(runtime.state.progress.coldRetries).toEqual([expect.objectContaining({ index: 1, role: 'assistant', attempts: 1 })]);
        await runtime.runAutomatic(4);
        expect(runtime.state.progress.coldRetries).toEqual([expect.objectContaining({ index: 1, attempts: 2 })]);
        expect(runtime.state.progress.assistantThrough).toBe(0);
        await runtime.runAutomatic(4);
        expect(host.hydrateChatSwipes).toHaveBeenCalledTimes(3);
        expect(runtime.state.progress.assistantThrough).toBe(2);
        expect(runtime.state.progress.coldRetries).toEqual([]);
        expect(runtime.state.status).toContain('已跳过');
        const warnCountBefore = log.warn.mock.calls.filter(([event]) => event === 'message.degraded').length;
        host.context.chat.push(user('u-next'), assistant('next'));
        await runtime.runAutomatic(6);
        expect(host.hydrateChatSwipes).toHaveBeenCalledTimes(3);
        expect(log.warn.mock.calls.filter(([event]) => event === 'message.degraded')).toHaveLength(warnCountBefore);
    });
    it('restarts cold-hydration retry attempts when the failed floor content changes', async () => {
        const { runtime, host } = await makeRuntime([assistant('baseline')], { settings: { clearSwipes: true } });
        await runtime.runAutomatic(1);
        const bad = { ...assistant('broken'), swipes: ['broken', null], swipe_info: [{ extra: {} }, null],
            tt_swipe_cold: { sourceId: 1, record: 2 } };
        const good = { ...assistant('selected'), swipes: ['selected', 'old'], swipe_info: [{ extra: { keep: true } }, {}] };
        host.context.chat.push(bad, good, assistant('latest'));
        host.hydrateChatSwipes = vi.fn(async () => { throw new ToolkitError('SWIPE_LOAD_FAILED', 'load failed'); });
        await runtime.runAutomatic(4);
        await runtime.runAutomatic(4);
        expect(runtime.state.progress.coldRetries).toEqual([expect.objectContaining({ index: 1, attempts: 2 })]);
        host.context.chat[1].mes = 'edited-broken';
        host.context.chat[1].swipes[0] = 'edited-broken';
        await runtime.runAutomatic(4);
        expect(runtime.state.progress.assistantThrough).toBe(0);
        expect(runtime.state.progress.coldRetries).toEqual([expect.objectContaining({ index: 1, attempts: 1 })]);
    });
    it('reports unsupported group-chat agent state cleanup while keeping the saved deletion and progress', async () => {
        const removed = assistant('selected');
        removed.swipes = ['old', 'selected'];
        removed.swipe_id = 1;
        removed.swipe_info = [
            { extra: { tauritavern: { agent: { persistStateId: 'state-old' } } } },
            { extra: {} },
        ];
        const { runtime, host, log } = await makeRuntime([removed], { settings: { clearSwipes: true } });
        host.identity.mockResolvedValue({ stableId: 'chat-group', label: 'Group chat', ref: { kind: 'group', chatId: 'group-1' } });
        host.chatExtensionGet.mockResolvedValue(null);
        host.chatExtensionSet.mockClear();
        host.pruneChatAgentStates.mockResolvedValue({ outcome: 'group-unsupported', candidateCount: 1, removedCount: 0 });
        const plan = await runtime.previewManual(0);
        expect(plan.stats.removedAgentStates).toBe(1);
        await runtime.commitManual(false, plan);
        expect(host.context.chat[0].swipes).toEqual(['selected']);
        expect(host.context.chatMetadata.tainted).toBe(true);
        expect(host.saveCurrentChat).toHaveBeenCalledOnce();
        expect(host.chatExtensionSet).toHaveBeenCalledTimes(1);
        expect(runtime.state.status).toContain('群聊关联的 Agent 持久状态');
        expect(runtime.state.status).toContain('残留');
        expect(runtime.state.error).toBe('');
        expect(log.info).toHaveBeenCalledWith('manual.committed', expect.objectContaining({
            data: expect.objectContaining({ agentStateOutcome: 'group-unsupported', agentStateCandidates: 1 }),
        }));
        expect(JSON.stringify(log.warn.mock.calls)).not.toContain('state-old');
    });
    it('skips empty-result floors during automatic cleaning, continues healthy floors, and advances without stalling', async () => {
        const { runtime, host, log } = await makeRuntime([user('u0'), assistant('a0')]);
        runtime.mutable.settings.assistant.rules.push({ id: 'r', enabled: true, start: '<x>', end: '</x>' });
        await runtime.runAutomatic(2);
        expect(runtime.mutable.progress.rulesFingerprint).not.toBe('');
        host.context.chat.push(user('u1'), assistant('<x>all</x>'), assistant('keep<x>drop</x>tail'), assistant('latest'));
        await runtime.runAutomatic(6);
        expect(host.context.chat[3].swipes).toEqual(['<x>all</x>']);
        expect(host.context.chat[4].swipes).toEqual(['keeptail']);
        expect(runtime.mutable.progress.assistantThrough).toBe(4);
        expect(runtime.mutable.status).toContain('楼层 3');
        expect(runtime.mutable.error).toBe('');
        expect(log.info).toHaveBeenCalledWith('auto.committed', expect.objectContaining({
            data: expect.objectContaining({ skippedEmptyMessages: 1, skippedEmptyIndexes: [3] }),
        }));
        expect(log.warn).not.toHaveBeenCalledWith('auto.failed', expect.anything());
        host.context.chat.push(user('u2'), assistant('second<x>drop</x>'), assistant('latest 2'));
        await runtime.runAutomatic(9);
        expect(host.context.chat[3].swipes).toEqual(['<x>all</x>']);
        expect(host.context.chat[7].swipes).toEqual(['second']);
    });
    it('rolls back a stale watermark after tail messages were deleted', async () => {
        const messages = [
            user('u1'), assistant('a1', 'thought 1'), user('u2'), assistant('a2', 'thought 2'),
            user('u3'), assistant('a3', 'thought 3'),
        ];
        const { host, log, runtime } = await makeRuntime(messages);

        // 删除尾部楼层后仅剩 3 条：assistant 断点 3 越界（chat.length=3）
        host.context.chat.splice(2);
        host.context.chat.push(assistant('new a', 'new thought'));
        await host.emitGenerationEnded(3);
        await runtime.queue;
        expect(log.warn).toHaveBeenCalledWith('auto.watermark_rolled_back', expect.anything());

        expect(runtime.mutable.status).toContain('已回滚越界清洗断点');
        expect(runtime.mutable.progress.assistantThrough).toBeLessThan(3);
    });
});
