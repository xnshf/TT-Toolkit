import { describe, expect, it, vi } from 'vitest';
import { resolveFeatures } from '../src/kernel/features.js';
describe('feature loader', () => {
    it('refuses to load a feature when a required host capability is missing', async () => {
        const load = vi.fn(async () => ({ mount: vi.fn(), activate: vi.fn(), deactivate: vi.fn() }));
        const host = { missingCapabilities: required => required.filter(id => id === 'chat-context') };
        const [feature] = resolveFeatures({ host }, [{
            id: 'test-feature',
            category: { id: 'category', label: 'Category', order: 1 },
            label: 'Test',
            description: 'Test feature',
            icon: 'T',
            order: 1,
            requires: ['chat-context', 'chat-api'],
            load,
        }]);
        expect(feature.missingCapabilities()).toEqual(['chat-context']);
        await expect(feature.activate()).rejects.toMatchObject({
            code: 'HOST_CAPABILITY_MISSING',
            context: { capabilities: ['chat-context'] },
            message: expect.stringContaining('聊天上下文'),
        });
        expect(load).not.toHaveBeenCalled();
    });

    it('keeps implementation unloaded until activation and reuses the loaded instance', async () => {
        const activate = vi.fn(async () => undefined);
        const deactivate = vi.fn(async () => undefined);
        const mount = vi.fn(async () => undefined);
        const load = vi.fn(async () => ({ mount, activate, deactivate }));
        const registration = {
            id: 'test-feature',
            category: { id: 'category', label: 'Category', order: 1 },
            label: 'Test',
            description: 'Test feature',
            icon: 'T',
            order: 1,
            load,
        };
        const [feature] = resolveFeatures({}, [registration]);
        expect(load).not.toHaveBeenCalled();
        await feature?.mount(document.createElement('div'), {});
        await feature?.activate();
        await feature?.deactivate();
        await feature?.activate();
        expect(load).toHaveBeenCalledTimes(1);
        expect(mount).toHaveBeenCalledTimes(1);
        expect(activate).toHaveBeenCalledTimes(2);
        expect(deactivate).toHaveBeenCalledTimes(1);
    });

    it('logs load failures at warn level and allows retrying activation', async () => {
        const log = { warn: vi.fn(), error: vi.fn() };
        const logger = { scoped: vi.fn(() => log) };
        const loadError = new Error('private loader detail');
        const load = vi.fn()
            .mockRejectedValueOnce(loadError)
            .mockResolvedValueOnce({ mount: vi.fn(), activate: vi.fn(async () => undefined), deactivate: vi.fn(async () => undefined) });
        const [feature] = resolveFeatures({ logger }, [{
            id: 'test-feature',
            category: { id: 'category', label: 'Category', order: 1 },
            label: 'Test',
            description: 'Test feature',
            icon: 'T',
            order: 1,
            load,
        }]);
        await expect(feature.activate()).rejects.toBe(loadError);
        expect(logger.scoped).toHaveBeenCalledWith({ featureId: 'system', source: 'feature-loader' });
        expect(log.warn).toHaveBeenCalledWith('feature.load_failed', {
            data: expect.objectContaining({ featureId: 'test-feature', operation: 'feature.load', kind: 'Error' }),
            sensitive: { error: loadError },
        });
        expect(log.error).not.toHaveBeenCalled();
        await feature.activate();
        expect(load).toHaveBeenCalledTimes(2);
    });

    it('logs mount failures at warn level without treating them as fatal', async () => {
        const log = { warn: vi.fn(), error: vi.fn() };
        const logger = { scoped: vi.fn(() => log) };
        const mountError = new Error('private mount detail');
        const [feature] = resolveFeatures({ logger }, [{
            id: 'test-feature',
            category: { id: 'category', label: 'Category', order: 1 },
            label: 'Test',
            description: 'Test feature',
            icon: 'T',
            order: 1,
            load: async () => ({
                mount: vi.fn(async () => { throw mountError; }),
                activate: vi.fn(async () => undefined),
                deactivate: vi.fn(async () => undefined),
            }),
        }]);
        await expect(feature.mount(document.createElement('div'), {})).rejects.toBe(mountError);
        expect(log.warn).toHaveBeenCalledWith('feature.load_failed', {
            data: expect.objectContaining({ featureId: 'test-feature', operation: 'feature.mount', kind: 'Error' }),
            sensitive: { error: mountError },
        });
        expect(log.error).not.toHaveBeenCalled();
    });
});
