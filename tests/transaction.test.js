import { describe, expect, it, vi } from 'vitest';
import { buildOperationPlan } from '../src/features/chat-cleaner/plan.js';
import { createDefaultProgress, createDefaultSettings } from '../src/features/chat-cleaner/schema.js';
import { commitOperation as commitWithHost } from '../src/features/chat-cleaner/transaction.js';
import { ToolkitError } from '../src/kernel/errors.js';
import { chatMethods } from '../src/kernel/host-chat.js';
const commitOperation = (host, plan) => commitWithHost({
    isGenerationInProgress: () => false,
    refreshChangedMessages: vi.fn(async () => ({ mode: 'rerender', count: 1 })),
    ...host,
}, plan);
const identity = { stableId: 'chat-1', label: 'Test chat', ref: {} };
function fixture() {
    const message = {
        is_user: false,
        mes: 'b<x>2</x>',
        swipes: ['a<x>1</x>', 'b<x>2</x>'],
        swipe_id: 1,
        extra: { reasoning: 'r2', reasoning_type: 'parsed', reasoning_signature: 'keep', native: { opaque: true } },
        swipe_info: [
            { extra: { reasoning: 'r1', reasoning_duration: 3, reasoning_signature: 'keep' } },
            { extra: { reasoning: 'r2', reasoning_type: 'parsed', reasoning_signature: 'keep', native: { opaque: true } } },
        ],
    };
    const settings = createDefaultSettings();
    settings.assistant.rules.push({ id: 'r', enabled: true, start: '<x>', end: '</x>' });
    const plan = buildOperationPlan({ identity, messages: [structuredClone(message)] }, settings, { mode: 'manual', keep: 0, progress: createDefaultProgress() });
    return { message, plan };
}
describe('commit transaction', () => {
    it('applies minimal all-swipe changes and preserves unknown metadata', async () => {
        const { message, plan } = fixture();
        const refreshChangedMessages = vi.fn(async () => ({ mode: 'rerender', count: 1 }));
        const host = {
            assertIdentity: vi.fn(async () => undefined),
            context: { chat: [message] },
            saveCurrentChat: vi.fn(async () => undefined),
            refreshChangedMessages,
            reloadCurrentChat: vi.fn(async () => undefined),
        };
        await commitOperation(host, plan);
        expect(message.swipes).toEqual(['a', 'b']);
        expect(message.mes).toBe('b');
        expect(message.extra).toMatchObject({ reasoning: '', reasoning_signature: 'keep', native: { opaque: true } });
        expect(message.extra).not.toHaveProperty('reasoning_type');
        expect(host.saveCurrentChat).toHaveBeenCalledOnce();
        expect(refreshChangedMessages).toHaveBeenCalledExactlyOnceWith(plan.identity, [0]);
        expect(host.reloadCurrentChat).not.toHaveBeenCalled();
    });
    it('targets only changed floor indexes after saving instead of reloading the whole chat', async () => {
        const first = { is_user: true, mes: 'u<x>1</x>', extra: {} };
        const second = { is_user: false, mes: 'a<x>2</x>', extra: {} };
        const settings = createDefaultSettings();
        settings.assistant.rules.push({ id: 'r', enabled: true, start: '<x>', end: '</x>' });
        settings.user.enabled = true;
        settings.user.rules.push({ id: 'u', enabled: true, start: '<x>', end: '</x>' });
        const plan = buildOperationPlan({ identity, messages: [structuredClone(first), structuredClone(second)] }, settings,
            { mode: 'manual', keep: 0, progress: createDefaultProgress() });
        const order = [];
        const host = {
            assertIdentity: vi.fn(async () => undefined),
            context: { chat: [first, second] },
            saveCurrentChat: vi.fn(async () => { order.push('save'); }),
            refreshChangedMessages: vi.fn(async (_identity, indexes) => { order.push('refresh'); expect(indexes).toEqual([0, 1]); }),
            reloadCurrentChat: vi.fn(async () => { order.push('reload'); }),
        };
        await commitOperation(host, plan);
        expect(order).toEqual(['save', 'refresh']);
        expect(host.reloadCurrentChat).not.toHaveBeenCalled();
        expect(first.mes).toBe('u');
        expect(second.mes).toBe('a');
    });
    it('reports a failed targeted refresh as after-save incomplete without falling back to a whole-chat reload', async () => {
        const { message, plan } = fixture();
        const host = {
            assertIdentity: vi.fn(async () => undefined), context: { chat: [message] },
            saveCurrentChat: vi.fn(async () => undefined),
            refreshChangedMessages: vi.fn(async () => { throw new Error('private render fault'); }),
            reloadCurrentChat: vi.fn(async () => undefined),
        };
        await expect(commitOperation(host, plan)).rejects.toMatchObject({ code: 'CLEANER_REFRESH_FAILED' });
        expect(host.saveCurrentChat).toHaveBeenCalledOnce();
        expect(host.reloadCurrentChat).not.toHaveBeenCalled();
    });
    it('rejects edits made after preview before mutating anything', async () => {
        const { message, plan } = fixture();
        message.swipes[0] = 'edited';
        const before = structuredClone(message);
        const host = {
            assertIdentity: vi.fn(async () => undefined), context: { chat: [message] },
            saveCurrentChat: vi.fn(), reloadCurrentChat: vi.fn(),
        };
        await expect(commitOperation(host, plan)).rejects.toThrow(/已改变/);
        expect(message).toEqual(before);
        expect(host.saveCurrentChat).not.toHaveBeenCalled();
    });
    it('rejects a target whose semantic role changes after preview', async () => {
        const { message, plan } = fixture();
        message.is_user = true;
        const before = structuredClone(message);
        const host = {
            assertIdentity: vi.fn(async () => undefined), context: { chat: [message] },
            saveCurrentChat: vi.fn(), reloadCurrentChat: vi.fn(),
        };
        await expect(commitOperation(host, plan)).rejects.toThrow(/消息类型已改变/);
        expect(message).toEqual(before);
        expect(host.saveCurrentChat).not.toHaveBeenCalled();
    });
    it('rejects a newly explicit system marker on a hidden AI target before commit', async () => {
        const { message, plan } = fixture();
        message.is_system = true;
        message.extra.type = 'generic';
        const before = structuredClone(message);
        const host = {
            assertIdentity: vi.fn(async () => undefined), context: { chat: [message] },
            saveCurrentChat: vi.fn(), reloadCurrentChat: vi.fn(),
        };
        await expect(commitOperation(host, plan)).rejects.toThrow(/消息类型已改变/);
        expect(message).toEqual(before);
        expect(host.saveCurrentChat).not.toHaveBeenCalled();
    });
    it('commits a legacy character greeting marked as system at absolute floor zero', async () => {
        const greeting = { is_user: false, is_system: true, name: 'Char', mes: 'hello <x>remove</x>', extra: {} };
        const settings = createDefaultSettings();
        settings.deleteNativeReasoning = false;
        settings.assistant.rules.push({ id: 'r', enabled: true, start: '<x>', end: '</x>' });
        const characterIdentity = { stableId: 'chat-legacy', label: 'Legacy chat', ref: { kind: 'character' } };
        const plan = buildOperationPlan({ identity: characterIdentity, messages: [structuredClone(greeting)] }, settings, {
            mode: 'manual',
            keep: 0,
            progress: createDefaultProgress(),
        });
        const host = {
            assertIdentity: vi.fn(async () => undefined),
            context: { chat: [greeting] },
            saveCurrentChat: vi.fn(async () => undefined),
            reloadCurrentChat: vi.fn(async () => undefined),
        };

        await commitOperation(host, plan);

        expect(greeting.mes).toBe('hello ');
        expect(host.saveCurrentChat).toHaveBeenCalledOnce();
    });
    it('commits both stored swipe and expanded mes patches for a character greeting', async () => {
        const greeting = {
            is_user: false,
            is_system: true,
            name: 'Char',
            mes: 'Hello Alice <x>expanded</x>',
            swipes: ['Hello {{user}} <x>raw</x>'],
            swipe_id: 0,
            extra: {},
            swipe_info: [{ extra: {} }],
        };
        const settings = createDefaultSettings();
        settings.deleteNativeReasoning = false;
        settings.assistant.rules.push({ id: 'r', enabled: true, start: '<x>', end: '</x>' });
        const characterIdentity = { stableId: 'chat-greeting', label: 'Greeting chat', ref: { kind: 'character' } };
        const plan = buildOperationPlan({ identity: characterIdentity, messages: [structuredClone(greeting)] }, settings, {
            mode: 'manual',
            keep: 0,
            progress: createDefaultProgress(),
        });
        const host = {
            assertIdentity: vi.fn(async () => undefined),
            context: { chat: [greeting] },
            saveCurrentChat: vi.fn(async () => undefined),
            reloadCurrentChat: vi.fn(async () => undefined),
        };

        await commitOperation(host, plan);

        expect(greeting.swipes).toEqual(['Hello {{user}} ']);
        expect(greeting.mes).toBe('Hello Alice ');
        expect(host.saveCurrentChat).toHaveBeenCalledOnce();
    });
    it('clears other candidates after body/reasoning patches, preserving selected metadata', async () => {
        const { message } = fixture();
        const settings = createDefaultSettings();
        settings.clearSwipes = true;
        settings.assistant.rules.push({ id: 'r', enabled: true, start: '<x>', end: '</x>' });
        message.swipe_info[1].unknown = { keep: true };
        const plan = buildOperationPlan({ identity, messages: [structuredClone(message)] }, settings,
            { mode: 'manual', keep: 0, progress: createDefaultProgress() });
        const host = { assertIdentity: vi.fn(async () => undefined), context: { chat: [message], chatMetadata: {} },
            saveCurrentChat: vi.fn(async () => undefined), reloadCurrentChat: vi.fn(async () => undefined) };
        await commitOperation(host, plan);
        expect(message.swipes).toEqual(['b']);
        expect(message.swipe_id).toBe(0);
        expect(message.mes).toBe('b');
        expect(message.swipe_info).toHaveLength(1);
        expect(message.swipe_info[0]).toMatchObject({ unknown: { keep: true }, extra: { reasoning: '', reasoning_signature: 'keep' } });
        expect(message.extra.native).toEqual({ opaque: true });
        expect(host.context.chatMetadata.tainted).toBe(true);
        expect(host.assertIdentity).toHaveBeenCalledWith(identity.stableId, identity.ref);
        expect(host.saveCurrentChat).toHaveBeenCalledOnce();
    });
    it('rejects changes to selected index, candidate count, and metadata before deletion', async () => {
        for (const mutate of [message => { message.swipe_id = 0; }, message => message.swipes.push('new'),
            message => { message.swipe_info[0].unknown = 'changed'; }]) {
            const { message } = fixture();
            const settings = createDefaultSettings();
            settings.clearSwipes = true;
            const plan = buildOperationPlan({ identity, messages: [structuredClone(message)] }, settings,
                { mode: 'manual', keep: 0, progress: createDefaultProgress() });
            mutate(message);
            const before = structuredClone(message);
            const host = { assertIdentity: vi.fn(async () => undefined), context: { chat: [message], chatMetadata: {} },
                saveCurrentChat: vi.fn(), reloadCurrentChat: vi.fn() };
            await expect(commitOperation(host, plan)).rejects.toThrow(/已改变/);
            expect(message).toEqual(before);
            expect(host.saveCurrentChat).not.toHaveBeenCalled();
        }
    });
    it('preserves the stored greeting macro when clearing alternate greetings', async () => {
        const message = { is_user: false, mes: 'Hello Reader', swipes: ['other', 'Hello {{user}}'], swipe_id: 1, swipe_info: [{}, {}], extra: {} };
        const settings = createDefaultSettings();
        settings.clearSwipes = true;
        const identity = { stableId: 'greeting', ref: { kind: 'character' } };
        const plan = buildOperationPlan({ identity, messages: [structuredClone(message)] }, settings,
            { mode: 'manual', keep: 0, progress: createDefaultProgress() });
        const metadata = {};
        await commitOperation({ assertIdentity: async () => undefined, context: { chat: [message], chatMetadata: metadata },
            saveCurrentChat: async () => undefined, reloadCurrentChat: async () => undefined }, plan);
        expect(message.swipes).toEqual(['Hello {{user}}']);
        expect(message.mes).toBe('Hello Reader');
        expect(metadata.tainted).toBe(true);
    });

    it('taints the chat and prunes removed candidate agent states after saving', async () => {
        const message = {
            is_user: false, mes: 'selected', swipes: ['removed', 'selected'], swipe_id: 1,
            extra: { tauritavern: { agent: { persistStateId: 'state-current' } } },
            swipe_info: [
                { extra: { tauritavern: { agent: { persistStateId: ' state-old ' } } } },
                { extra: { tauritavern: { agent: { persistStateId: 'state-current' } } } },
            ],
        };
        const settings = createDefaultSettings();
        settings.clearSwipes = true;
        settings.deleteNativeReasoning = false;
        const plan = buildOperationPlan({ identity, messages: [structuredClone(message)] }, settings,
            { mode: 'manual', keep: 0, progress: createDefaultProgress() });
        expect(plan.changes[0].clearSwipesPatch.removedAgentStateIds).toEqual(['state-old']);
        expect(plan.stats.removedAgentStates).toBe(1);
        expect(plan.warnings.join()).toContain('关联 Agent 持久状态');
        const metadata = { existing: true };
        const order = [];
        const host = {
            assertIdentity: vi.fn(async () => undefined),
            context: { chat: [message], chatMetadata: metadata },
            saveCurrentChat: vi.fn(async () => { order.push('save'); expect(metadata.tainted).toBe(true); }),
            pruneChatAgentStates: vi.fn(async (value, ids) => {
                order.push('prune');
                expect(value).toBe(plan.identity);
                expect(ids).toEqual(['state-old']);
                return { outcome: 'pruned', candidateCount: ids.length, removedCount: 1 };
            }),
            refreshChangedMessages: vi.fn(async () => { order.push('refresh'); }),
            reloadCurrentChat: vi.fn(async () => { order.push('reload'); }),
        };
        const result = await commitOperation(host, plan);
        expect(order).toEqual(['save', 'prune', 'refresh']);
        expect(result.agentStateCleanup).toEqual({ outcome: 'pruned', candidateCount: 1, removedCount: 1 });
        expect(metadata.tainted).toBe(true);
        expect(message.swipes).toEqual(['selected']);
    });

    it('keeps the saved candidate deletion when agent state cleanup is unavailable or fails', async () => {
        for (const cleanup of [
            { outcome: 'group-unsupported', candidateCount: 1, removedCount: 0 },
            { outcome: 'failed', candidateCount: 1, removedCount: 0 },
        ]) {
            const message = {
                is_user: false, mes: 'selected', swipes: ['removed', 'selected'], swipe_id: 1,
                swipe_info: [{ extra: { tauritavern: { agent: { persistStateId: 'state-old' } } } }, { extra: {} }],
            };
            const settings = createDefaultSettings();
            settings.clearSwipes = true;
            settings.deleteNativeReasoning = false;
            const plan = buildOperationPlan({ identity, messages: [structuredClone(message)] }, settings,
                { mode: 'manual', keep: 0, progress: createDefaultProgress() });
            const log = { debug: vi.fn(), info: vi.fn(), warn: vi.fn() };
            const host = {
                chatAlias: () => 'chat-1',
                assertIdentity: async () => undefined, context: { chat: [message], chatMetadata: {} },
                saveCurrentChat: vi.fn(async () => undefined),
                pruneChatAgentStates: vi.fn(cleanup.outcome === 'failed' ? async () => { throw new Error('private-state-id'); } : async () => cleanup),
                refreshChangedMessages: vi.fn(async () => undefined),
                reloadCurrentChat: vi.fn(async () => undefined),
            };
            const result = await commitWithHost({ isGenerationInProgress: () => false, ...host }, plan, log);
            expect(result.agentStateCleanup).toEqual(cleanup);
            expect(host.saveCurrentChat).toHaveBeenCalledOnce();
            expect(host.refreshChangedMessages).toHaveBeenCalledOnce();
            expect(host.reloadCurrentChat).not.toHaveBeenCalled();
            expect(log.warn).toHaveBeenCalledWith('chat.agent_states_unpruned', { data: expect.objectContaining({
                reason: cleanup.outcome, candidateCount: 1, outcome: 'chat-saved-agent-state-may-remain',
            }) });
            expect(JSON.stringify(log.warn.mock.calls)).not.toContain('state-old');
        }
    });

    it('rejects candidate clearing without live chat metadata before mutating or saving', async () => {
        const { message } = fixture();
        const settings = createDefaultSettings();
        settings.clearSwipes = true;
        settings.deleteNativeReasoning = false;
        const plan = buildOperationPlan({ identity, messages: [structuredClone(message)] }, settings,
            { mode: 'manual', keep: 0, progress: createDefaultProgress() });
        const before = structuredClone(message);
        const host = {
            assertIdentity: vi.fn(async () => undefined), context: { chat: [message] },
            saveCurrentChat: vi.fn(), reloadCurrentChat: vi.fn(),
        };
        await expect(commitOperation(host, plan)).rejects.toMatchObject({ code: 'HOST_CHAT_METADATA_UNAVAILABLE' });
        expect(message).toEqual(before);
        expect(host.saveCurrentChat).not.toHaveBeenCalled();
        expect(host.reloadCurrentChat).not.toHaveBeenCalled();
    });

    it('does not mark tainted when only in-place fields change', async () => {
        const { message, plan } = fixture();
        const metadata = {};
        const host = {
            assertIdentity: vi.fn(async () => undefined), context: { chat: [message], chatMetadata: metadata },
            saveCurrentChat: vi.fn(async () => undefined), reloadCurrentChat: vi.fn(async () => undefined),
        };
        await commitOperation(host, plan);
        expect(metadata.tainted).toBeUndefined();
    });
    it('leaves canonical data unchanged when generation starts during identity validation', async () => {
        const { message, plan } = fixture();
        const before = structuredClone(message);
        let generating = false;
        const host = {
            isGenerationInProgress: () => generating,
            assertIdentity: async () => { generating = true; }, context: { chat: [message] },
            saveCurrentChat: vi.fn(), reloadCurrentChat: vi.fn(),
        };
        await expect(commitOperation(host, plan)).rejects.toMatchObject({ code: 'CLEANER_GENERATION_ACTIVE' });
        expect(message).toEqual(before);
        expect(host.saveCurrentChat).not.toHaveBeenCalled();
        expect(host.reloadCurrentChat).not.toHaveBeenCalled();
    });

    it.each([false, true])('never reloads a new generation after save dispatch (save rejected: %s)', async reject => {
        const { message, plan } = fixture();
        let generating = false;
        const host = {
            isGenerationInProgress: () => generating,
            assertIdentity: async () => undefined, context: { chat: [message] },
            saveCurrentChat: vi.fn(async () => {
                generating = true;
                if (reject)
                    throw new Error('disk');
            }), reloadCurrentChat: vi.fn(),
        };
        await expect(commitOperation(host, plan)).rejects.toMatchObject({ code: reject ? 'SAVE_FAILED' : 'CLEANER_GENERATION_AFTER_SAVE' });
        expect(host.saveCurrentChat).toHaveBeenCalledOnce();
        expect(host.reloadCurrentChat).not.toHaveBeenCalled();
    });

    it.each(['CHAT_CHANGED', 'COMMIT_CONFLICT'])('preserves %s from the save without requesting a reload', async code => {
        const { message, plan } = fixture();
        const conflict = new ToolkitError(code, 'Target changed');
        const host = {
            assertIdentity: async () => undefined, context: { chat: [message] },
            saveCurrentChat: vi.fn().mockRejectedValue(conflict), reloadCurrentChat: vi.fn(),
        };
        await expect(commitOperation(host, plan)).rejects.toBe(conflict);
        expect(host.reloadCurrentChat).not.toHaveBeenCalled();
    });

    it.each([false, true])('never reloads a different branch sharing the stable ID (save rejected: %s)', async reject => {
        const { message, plan } = fixture();
        const identity = { ...plan.identity, ref: { kind: 'character', characterId: 'char-1', fileName: 'original' } };
        let current = identity;
        const host = {
            identity: async () => current,
            assertIdentity: chatMethods.assertIdentity,
            context: { chat: [message] },
            saveCurrentChat: vi.fn(async () => {
                current = { ...identity, ref: { ...identity.ref, fileName: 'sibling' } };
                if (reject)
                    throw new Error('disk');
            }),
            reloadCurrentChat: vi.fn(),
        };
        await expect(commitOperation(host, { ...plan, identity })).rejects.toMatchObject(reject
            ? { code: 'SAVE_FAILED', message: expect.stringContaining('未尝试重载') }
            : { code: 'CHAT_CHANGED', message: expect.stringContaining('宿主已返回正文保存成功') });
        expect(host.reloadCurrentChat).not.toHaveBeenCalled();
    });

    it.each([false, true])('does not retry a failed recovery reload or targeted refresh (save rejected: %s)', async reject => {
        const { message, plan } = fixture();
        const host = {
            assertIdentity: async () => undefined, context: { chat: [message] },
            saveCurrentChat: reject ? vi.fn().mockRejectedValue(new Error('disk')) : vi.fn(),
            refreshChangedMessages: vi.fn().mockRejectedValue(new Error('render')),
            reloadCurrentChat: vi.fn().mockRejectedValue(new Error('read')),
        };
        await expect(commitOperation(host, plan)).rejects.toMatchObject(reject
            ? { code: 'SAVE_FAILED', message: expect.stringContaining('恢复重载也失败') }
            : { code: 'CLEANER_REFRESH_FAILED', message: expect.stringContaining('宿主已返回正文保存成功') });
        expect(host.saveCurrentChat).toHaveBeenCalledOnce();
        expect(host.reloadCurrentChat).toHaveBeenCalledTimes(reject ? 1 : 0);
        expect(host.refreshChangedMessages).toHaveBeenCalledTimes(reject ? 0 : 1);
    });

    it('reloads authoritative data when persistence fails', async () => {
        const { message, plan } = fixture();
        const host = {
            assertIdentity: vi.fn(async () => undefined), context: { chat: [message] },
            saveCurrentChat: vi.fn(async () => { throw new Error('disk'); }),
            reloadCurrentChat: vi.fn(async () => undefined),
        };
        await expect(commitOperation(host, plan)).rejects.toThrow(/保存失败/);
        expect(host.reloadCurrentChat).toHaveBeenCalledOnce();
    });
});
