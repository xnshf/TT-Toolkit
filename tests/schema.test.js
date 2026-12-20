import { describe, expect, it } from 'vitest';
import { createDefaultProgress, createDefaultSettings, parseProgress, parseSettings } from '../src/features/chat-cleaner/schema.js';
describe('schemas', () => {
    it('uses safe first-install defaults', () => {
        const settings = createDefaultSettings();
        expect(settings.auto.enabled).toBe(false);
        expect(settings.auto.keepAssistant).toBe(5);
        expect(settings.auto.keepUser).toBe(5);
        expect(settings.deleteNativeReasoning).toBe(true);
        expect(settings.clearSwipes).toBe(false);
        expect(settings.user.enabled).toBe(false);
    });
    it('rejects unknown or damaged settings', () => {
        expect(() => parseSettings({ ...createDefaultSettings(), unknown: true })).toThrow(/未知字段/);
        expect(() => parseSettings({ ...createDefaultSettings(), schemaVersion: 2 })).toThrow(/不支持/);
    });
    it('explicitly upgrades known old v1 settings but rejects present invalid clearSwipes', () => {
        const legacy = createDefaultSettings();
        delete legacy.clearSwipes;
        expect(parseSettings(legacy).clearSwipes).toBe(false);
        expect(parseSettings({ ...legacy, clearSwipes: true }).clearSwipes).toBe(true);
        for (const clearSwipes of [undefined, null, 1, 'true'])
            expect(() => parseSettings({ ...legacy, clearSwipes })).toThrow(/布尔值/);
        delete legacy.user;
        expect(() => parseSettings(legacy)).toThrow(/缺失或未知字段/);
    });
    it('accepts missing progress and rejects non-object progress', () => {
        expect(parseProgress(undefined)).toEqual(createDefaultProgress());
        expect(() => parseProgress('bad')).toThrow(/必须是对象/);
    });
    it('accepts known v2 progress without cold retries and rejects invalid retry records', () => {
        const legacy = {
            schemaVersion: 2, stableChatId: 'chat-1', assistantThrough: 0, userThrough: -1,
            rulesFingerprint: 'fp', lastSuccessfulAt: null,
        };
        expect(parseProgress(legacy)).toEqual({ ...legacy, coldRetries: [] });
        const valid = [{ index: 0, role: 'assistant', fingerprint: 'abcd1234', attempts: 1 }];
        expect(parseProgress({ ...legacy, coldRetries: valid })).toEqual({ ...legacy, coldRetries: valid });
        expect(() => parseProgress({ ...legacy, coldRetries: null })).toThrow();
        expect(() => parseProgress({ ...legacy, coldRetries: {} })).toThrow();
        expect(() => parseProgress({ ...legacy, coldRetries: valid, unknown: true })).toThrow(/未知字段/);
        const invalidRecords = [
            [{ index: -1, role: 'assistant', fingerprint: 'abcd1234', attempts: 1 }],
            [{ index: 0, role: 'system', fingerprint: 'abcd1234', attempts: 1 }],
            [{ index: 0, role: 'assistant', fingerprint: '', attempts: 1 }],
            [{ index: 0, role: 'assistant', fingerprint: 'abcd1234', attempts: 0 }],
            [{ index: 0, role: 'assistant', fingerprint: 'abcd1234', attempts: 1, extra: true }],
            [...valid, { ...valid[0], attempts: 2 }],
        ];
        for (const coldRetries of invalidRecords)
            expect(() => parseProgress({ ...legacy, coldRetries })).toThrow();
    });
    it('rejects legacy v1 progress with a version message before key checks', () => {
        expect(() => parseProgress({
            schemaVersion: 1,
            stableChatId: null,
            assistantThrough: -1,
            userThrough: -1,
            rulesFingerprint: '',
            observedMessageCount: 0,
            tailAnchor: null,
            lastSuccessfulAt: null,
        })).toThrow(/不支持的聊天清洗进度版本/);
    });
});
