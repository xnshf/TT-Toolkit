import { describe, expect, it, vi } from 'vitest';
import { mountModelSettingsPage } from '../src/features/model-settings/ModelSettingsPage.js';
import { ModelSettingsRuntime } from '../src/features/model-settings/runtime.js';

function runtime() {
    const state = {
        settings: {
            schemaVersion: 1,
            activePresetId: 'one',
            presets: [{ id: 'one', name: 'Primary', apiUrl: 'https://api.example.invalid/v1', model: 'model-a', apiKey: 'secret-key' }],
        },
        issues: [],
        busy: false,
        loaded: true,
        status: '',
        error: '',
    };
    return {
        state,
        subscribe: vi.fn(() => () => undefined),
        protectDraft: vi.fn(),
        load: vi.fn(async () => undefined),
        save: vi.fn(async value => { state.settings = structuredClone(value); }),
        fetchModels: vi.fn(async () => ['model-b', 'model-a']),
        testConnection: vi.fn(async () => ({ modelCount: 2 })),
        probeCapability: vi.fn(async () => 'json_object'),
        reset: vi.fn(async () => { state.settings = { schemaVersion: 1, activePresetId: null, presets: [] }; state.damaged = false; state.loaded = true; state.error = ''; state.issues = []; }),
    };
}

function mockLogger() {
    const scopedLog = { fail: vi.fn(), info: vi.fn(), warn: vi.fn() };
    return { protectValues: vi.fn(), scoped: vi.fn(() => scopedLog), scopedLog };
}

describe('model settings page', () => {
    it('offers retry instead of an empty editable document when loading fails', async () => {
        const target = document.createElement('div');
        const host = {
            globalGet: vi.fn().mockRejectedValueOnce(new Error('storage down')).mockResolvedValue(runtime().state.settings),
            globalSet: vi.fn(),
        };
        const logger = { protectValues: vi.fn(), scoped: () => ({ fail: vi.fn() }) };
        const dispose = mountModelSettingsPage(target, { runtime: new ModelSettingsRuntime(host, logger) });
        const button = label => [...target.querySelectorAll('button')].find(node => node.textContent === label);
        await vi.waitFor(() => expect(button('重新加载')).toBeDefined());
        expect(button('添加预设').disabled).toBe(true);
        expect(button('保存模型预设').disabled).toBe(true);
        expect(button('重置模型预设').disabled).toBe(true);
        expect(target.textContent).not.toContain('尚无模型预设');
        button('重新加载').click();
        await vi.waitFor(() => expect(button('保存模型预设').disabled).toBe(false));
        expect(target.querySelector('input[type=password]').value).toBe('secret-key');
        expect(host.globalSet).not.toHaveBeenCalled();
        dispose();
    });

    it('places save/reset actions before cards and saves the chosen System One protocol', async () => {
        const target = document.createElement('div');
        const modelRuntime = runtime();
        mountModelSettingsPage(target, { runtime: modelRuntime });
        await Promise.resolve();
        const save = [...target.querySelectorAll('button')].find(button => button.textContent === '保存模型预设');
        const protocol = target.querySelector('select[aria-label="服务协议"]');
        expect(save.compareDocumentPosition(protocol) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
        expect(protocol.value).toBe('openai');
        protocol.value = 'systemone';
        protocol.dispatchEvent(new Event('change'));
        expect(target.textContent).toContain('不发送付费判断');
        [...target.querySelectorAll('button')].find(button => button.textContent === '保存模型预设').click();
        await vi.waitFor(() => expect(modelRuntime.save).toHaveBeenCalledOnce());
        expect(modelRuntime.save.mock.calls[0][0].presets[0].protocol).toBe('systemone');
    });

    it('requires explicit confirmation to reset damaged data and offers cancellation', async () => {
        const target = document.createElement('div');
        const modelRuntime = runtime();
        modelRuntime.state.damaged = true;
        modelRuntime.state.loaded = false;
        modelRuntime.state.error = '损坏的模型预设';
        mountModelSettingsPage(target, { runtime: modelRuntime });
        await Promise.resolve();
        const button = text => [...target.querySelectorAll('button')].find(button => button.textContent === text);
        expect(button('保存模型预设').disabled).toBe(true);
        button('重置损坏的模型预设').click();
        expect(target.textContent).toContain('无法撤销');
        expect(modelRuntime.reset).not.toHaveBeenCalled();
        button('取消重置').click();
        expect(button('确认清除模型预设')).toBeUndefined();
        button('重置损坏的模型预设').click();
        button('确认清除模型预设').click();
        await vi.waitFor(() => expect(modelRuntime.reset).toHaveBeenCalledOnce());
        await vi.waitFor(() => expect(target.querySelectorAll('select[aria-label="服务协议"]')).toHaveLength(0));
    });
    it('masks persisted keys by default and can reveal them explicitly', async () => {
        const target = document.createElement('div');
        const modelRuntime = runtime();
        const dispose = mountModelSettingsPage(target, { runtime: modelRuntime });
        await Promise.resolve();
        const key = target.querySelector('input[autocomplete="new-password"]');
        expect(key?.type).toBe('password');
        expect(key?.value).toBe('secret-key');
        const show = [...target.querySelectorAll('button')].find(button => button.textContent === '显示');
        show?.click();
        expect(target.querySelector('input[autocomplete="new-password"]')?.type).toBe('text');
        dispose();
    });

    it('adds multiple presets and saves URL/model/key as one settings document', async () => {
        const target = document.createElement('div');
        const modelRuntime = runtime();
        mountModelSettingsPage(target, { runtime: modelRuntime });
        await Promise.resolve();
        [...target.querySelectorAll('button')].find(button => button.textContent === '添加预设')?.click();
        expect(target.querySelectorAll('select[aria-label="服务协议"]')).toHaveLength(2);
        [...target.querySelectorAll('button')].find(button => button.textContent === '保存模型预设')?.click();
        await vi.waitFor(() => expect(modelRuntime.save).toHaveBeenCalledOnce());
        expect(modelRuntime.save.mock.calls[0][0].presets).toHaveLength(2);
    });

    it('fetches model names for a preset and exposes them as model input suggestions', async () => {
        const target = document.createElement('div');
        const modelRuntime = runtime();
        mountModelSettingsPage(target, { runtime: modelRuntime });
        await Promise.resolve();

        [...target.querySelectorAll('button')].find(button => button.textContent === '获取模型')?.click();
        await vi.waitFor(() => expect(modelRuntime.fetchModels).toHaveBeenCalledOnce());
        await vi.waitFor(() => expect(target.querySelectorAll('datalist option')).toHaveLength(2));

        expect(modelRuntime.fetchModels).toHaveBeenCalledWith(expect.objectContaining({
            apiUrl: 'https://api.example.invalid/v1',
            model: 'model-a',
            apiKey: 'secret-key',
        }));
        expect([...target.querySelectorAll('datalist option')].map(option => option.value)).toEqual(['model-b', 'model-a']);
        expect(target.textContent).toContain('已从服务端获取 2 个模型名称');
    });

    it('tests preset connectivity through the runtime', async () => {
        const target = document.createElement('div');
        const modelRuntime = runtime();
        mountModelSettingsPage(target, { runtime: modelRuntime });
        await Promise.resolve();

        [...target.querySelectorAll('button')].find(button => button.textContent === '测试连接')?.click();
        await vi.waitFor(() => expect(modelRuntime.testConnection).toHaveBeenCalledOnce());

        expect(modelRuntime.testConnection).toHaveBeenCalledWith(expect.objectContaining({
            apiUrl: 'https://api.example.invalid/v1',
            apiKey: 'secret-key',
        }));
        expect(target.textContent).toContain('连接成功；服务端返回 2 个模型');
    });

    it('asks before leaving only when the preset draft differs from what is saved', async () => {
        const target = document.createElement('div');
        const modelRuntime = runtime();
        let guard = null;
        const dispose = mountModelSettingsPage(target, { runtime: modelRuntime, setLeaveGuard: value => { guard = value; } });
        await Promise.resolve();
        await Promise.resolve();
        await expect(guard()).resolves.toBe(true);

        [...target.querySelectorAll('button')].find(button => button.textContent === '添加预设').click();
        const asking = guard();
        await vi.waitFor(() => expect(document.querySelector('dialog[open]')).not.toBeNull());
        expect(document.querySelector('dialog').textContent).toContain('模型预设');
        // 取消则留在当前页面，不猜测草稿状态。
        [...document.querySelectorAll('dialog button')].find(node => node.textContent === '取消').click();
        await expect(asking).resolves.toBe(false);
        dispose();
    });

    it('retargets the API URL when switching protocols so saved URLs stay usable', async () => {
        const target = document.createElement('div');
        const modelRuntime = runtime();
        modelRuntime.state.settings.presets[0].protocol = 'openai';
        modelRuntime.state.settings.presets[0].apiUrl = 'https://api.example.invalid/v1/chat/completions';
        mountModelSettingsPage(target, { runtime: modelRuntime });
        await Promise.resolve();
        const protocol = target.querySelector('select[aria-label="服务协议"]');
        protocol.value = 'systemone';
        protocol.dispatchEvent(new Event('change'));
        expect(target.querySelector('input[data-control="preset-one-url"]').value).toBe('https://api.example.invalid/v1');
        const nextProtocol = target.querySelector('select[aria-label="服务协议"]');
        nextProtocol.value = 'openai';
        nextProtocol.dispatchEvent(new Event('change'));
        expect(target.querySelector('input[data-control="preset-one-url"]').value).toBe('https://api.example.invalid/v1');
    });

    it('keeps per-card feedback isolated when concurrent actions finish', async () => {
        const target = document.createElement('div');
        const modelRuntime = runtime();
        modelRuntime.state.settings.presets.push({
            id: 'two', name: 'Secondary', protocol: 'openai', apiUrl: 'https://second.example.invalid/v1', model: 'model-2', apiKey: 'key-2',
        });
        let failOne;
        let succeedTwo;
        modelRuntime.testConnection = vi.fn(preset => new Promise((resolve, reject) => {
            if (preset.id === 'one')
                failOne = () => reject(new Error('第一张卡连接失败'));
            else
                succeedTwo = () => resolve({ modelCount: 3 });
        }));
        const dispose = mountModelSettingsPage(target, { runtime: modelRuntime });
        await Promise.resolve();
        const cards = [...target.querySelectorAll('.model-preset-card')];
        cards[0].querySelector('button[data-control="preset-one-test"]').click();
        cards[1].querySelector('button[data-control="preset-two-test"]').click();
        failOne();
        succeedTwo();
        await vi.waitFor(() => {
            const nextCards = target.querySelectorAll('.model-preset-card');
            expect(nextCards[0].querySelector('.model-preset-status').textContent).toContain('第一张卡连接失败');
            expect(nextCards[1].querySelector('.model-preset-status').textContent).toContain('连接成功；服务端返回 3 个模型');
        });
        expect(target.querySelector('.feature-page > .callout.danger')).toBeNull();
        dispose();
    });

    it('renders save validation issues on the matching card through a single error channel', async () => {
        const target = document.createElement('div');
        const host = {
            globalGet: vi.fn(async () => ({
                schemaVersion: 1,
                activePresetId: 'one',
                presets: [
                    { id: 'one', name: 'Primary', protocol: 'openai', apiUrl: 'https://api.example.invalid/v1', model: 'model-a', apiKey: 'secret-key' },
                    { id: 'two', name: 'Second', protocol: 'openai', apiUrl: 'https://second.example.invalid/v1', model: 'model-b', apiKey: 'key-2' },
                ],
            })),
            globalSet: vi.fn(),
        };
        const logger = mockLogger();
        const modelRuntime = new ModelSettingsRuntime(host, logger, {
            capabilities: { formatFor: vi.fn(async () => 'strict'), prune: vi.fn(), clear: vi.fn() },
            probeCapability: vi.fn(),
        });
        const dispose = mountModelSettingsPage(target, { runtime: modelRuntime });
        await vi.waitFor(() => expect(target.querySelectorAll('.model-preset-card')).toHaveLength(2));
        const url = target.querySelector('input[data-control="preset-two-url"]');
        url.value = '';
        url.dispatchEvent(new Event('input'));
        [...target.querySelectorAll('button')].find(node => node.textContent === '保存模型预设').click();
        await vi.waitFor(() => expect(target.querySelectorAll('.model-field-error')).toHaveLength(1));
        expect(host.globalSet).not.toHaveBeenCalled();
        const cards = target.querySelectorAll('.model-preset-card');
        expect(cards[0].querySelector('.model-field-error')).toBeNull();
        expect(cards[1].querySelector('.model-field-error').textContent).toContain('模型 API URL 无效');
        expect(cards[1].querySelector('input[data-control="preset-two-url"]').getAttribute('aria-invalid')).toBe('true');
        expect(target.textContent.match(/模型 API URL 无效/g) ?? []).toHaveLength(1);
        dispose();
    });

    it('requires confirmation before deleting a preset and gives actionable reset backup guidance', async () => {
        const target = document.createElement('div');
        const modelRuntime = runtime();
        const dispose = mountModelSettingsPage(target, { runtime: modelRuntime });
        await Promise.resolve();
        const button = text => [...target.querySelectorAll('button')].find(node => node.textContent === text);
        button('删除').click();
        await vi.waitFor(() => expect(document.querySelector('dialog[open]')).not.toBeNull());
        expect(document.querySelector('dialog').textContent).toContain('访问密钥没有副本');
        [...document.querySelectorAll('dialog button')].find(node => node.textContent === '取消').click();
        expect(target.querySelectorAll('.model-preset-card')).toHaveLength(1);
        button('删除').click();
        await vi.waitFor(() => expect(document.querySelector('dialog[open]')).not.toBeNull());
        [...document.querySelectorAll('dialog button')].find(node => node.textContent === '删除预设').click();
        await vi.waitFor(() => expect(target.querySelectorAll('.model-preset-card')).toHaveLength(0));
        button('重置模型预设').click();
        expect(target.textContent).toContain('抄录');
        expect(target.textContent).toContain('不导出访问密钥');
        dispose();
    });

    it('marks unsaved changes and stops showing the saved banner while editing', async () => {
        const target = document.createElement('div');
        const modelRuntime = runtime();
        modelRuntime.state.status = '模型预设已保存。';
        const dispose = mountModelSettingsPage(target, { runtime: modelRuntime });
        await Promise.resolve();
        expect(target.querySelector('.model-save-state').textContent).toBe('模型预设已保存。');
        const name = target.querySelector('input[data-control="preset-one-name"]');
        name.value = 'Renamed';
        name.dispatchEvent(new Event('input'));
        expect(target.querySelector('.model-save-state').textContent).toBe('有未保存的更改');
        expect(target.querySelector('.model-save-state').textContent).not.toContain('已保存');
        dispose();
    });

    it('only probes JSON capability after an explicit confirmed action', async () => {
        const target = document.createElement('div');
        const modelRuntime = runtime();
        const dispose = mountModelSettingsPage(target, { runtime: modelRuntime });
        await Promise.resolve();
        [...target.querySelectorAll('button')].find(node => node.textContent === '保存模型预设').click();
        await vi.waitFor(() => expect(modelRuntime.save).toHaveBeenCalledOnce());
        expect(modelRuntime.probeCapability).not.toHaveBeenCalled();
        [...target.querySelectorAll('button')].find(node => node.textContent === '检测 JSON 能力').click();
        await vi.waitFor(() => expect(document.querySelector('dialog[open]')).not.toBeNull());
        expect(document.querySelector('dialog').textContent).toContain('最多 3 次');
        [...document.querySelectorAll('dialog button')].find(node => node.textContent === '开始检测').click();
        await vi.waitFor(() => expect(modelRuntime.probeCapability).toHaveBeenCalledOnce());
        await vi.waitFor(() => expect(target.querySelector('.model-preset-status').textContent).toContain('JSON object'));
        dispose();
    });

    it('preserves the edited draft and shows one failure message when saving fails', async () => {
        const target = document.createElement('div');
        const host = {
            globalGet: vi.fn(async () => ({
                schemaVersion: 1,
                activePresetId: 'one',
                presets: [{ id: 'one', name: 'Primary', protocol: 'openai', apiUrl: 'https://api.example.invalid/v1', model: 'model-a', apiKey: 'secret-key' }],
            })),
            globalSet: vi.fn(async () => { throw new Error('磁盘写入失败'); }),
        };
        const logger = mockLogger();
        const modelRuntime = new ModelSettingsRuntime(host, logger, {
            capabilities: { prune: vi.fn(), clear: vi.fn() },
            probeCapability: vi.fn(),
        });
        const dispose = mountModelSettingsPage(target, { runtime: modelRuntime });
        await vi.waitFor(() => expect(target.querySelector('.model-preset-card')).not.toBeNull());
        const name = target.querySelector('input[data-control="preset-one-name"]');
        name.value = 'Edited';
        name.dispatchEvent(new Event('input'));
        [...target.querySelectorAll('button')].find(node => node.textContent === '保存模型预设').click();
        await vi.waitFor(() => expect(target.textContent).toContain('磁盘写入失败'));
        expect(target.textContent.match(/磁盘写入失败/g) ?? []).toHaveLength(1);
        expect(target.querySelector('input[data-control="preset-one-name"]').value).toBe('Edited');
        expect(target.querySelector('.model-save-state').textContent).toBe('有未保存的更改');
        dispose();
    });

    it('keeps focus on active radio, protocol select, reveal toggle and async action buttons across rerenders', async () => {
        const wrapper = document.createElement('div');
        const target = document.createElement('div');
        wrapper.append(target);
        document.body.append(wrapper);
        const modelRuntime = runtime();
        modelRuntime.state.settings.presets.push({
            id: 'two', name: 'Secondary', protocol: 'openai', apiUrl: 'https://second.example.invalid/v1', model: 'model-2', apiKey: 'key-2',
        });
        let finishFetch;
        modelRuntime.fetchModels = vi.fn(() => new Promise(resolve => { finishFetch = resolve; }));
        const dispose = mountModelSettingsPage(target, { runtime: modelRuntime });
        await Promise.resolve();

        const radios = target.querySelectorAll('input[type="radio"]');
        radios[1].focus();
        radios[1].checked = true;
        radios[1].dispatchEvent(new Event('change'));
        expect(target.querySelectorAll('input[type="radio"]')[1]).toBe(radios[1]);
        expect(document.activeElement).toBe(radios[1]);

        const protocol = target.querySelectorAll('select[aria-label="服务协议"]')[0];
        protocol.focus();
        protocol.value = 'systemone';
        protocol.dispatchEvent(new Event('change'));
        expect(document.activeElement).toBe(target.querySelectorAll('select[aria-label="服务协议"]')[0]);

        const reveal = [...target.querySelectorAll('button')].find(node => node.textContent === '显示');
        reveal.focus();
        reveal.click();
        expect(document.activeElement).toBe([...target.querySelectorAll('button')].find(node => node.textContent === '隐藏'));

        wrapper.scrollTop = 90;
        const fetchButton = [...target.querySelectorAll('button')].find(node => node.textContent === '获取模型');
        fetchButton.focus();
        fetchButton.click();
        const secondName = target.querySelectorAll('.model-preset-card')[1].querySelector('input[placeholder="例如：本地模型"]');
        secondName.focus();
        secondName.value = 'Edited Name';
        secondName.dispatchEvent(new Event('input'));
        secondName.setSelectionRange(2, 6);

        finishFetch(['model-x']);
        await vi.waitFor(() => expect(target.textContent).toContain('已从服务端获取 1 个模型名称'));

        const nextSecondName = target.querySelectorAll('.model-preset-card')[1].querySelector('input[placeholder="例如：本地模型"]');
        expect(document.activeElement).toBe(nextSecondName);
        expect([nextSecondName.selectionStart, nextSecondName.selectionEnd]).toEqual([2, 6]);
        expect(wrapper.scrollTop).toBe(90);

        let finishSecondFetch;
        modelRuntime.fetchModels = vi.fn(() => new Promise(resolve => { finishSecondFetch = resolve; }));
        const fetchButtonAfter = [...target.querySelectorAll('button')].find(node => node.textContent === '获取模型');
        fetchButtonAfter.focus();
        fetchButtonAfter.click();
        finishSecondFetch(['model-y']);
        await vi.waitFor(() => expect([...target.querySelectorAll('button')].find(node => node.textContent === '获取模型')?.disabled).toBe(false));
        expect(document.activeElement).toBe([...target.querySelectorAll('button')].find(node => node.textContent === '获取模型'));

        dispose();
        wrapper.remove();
    });
});
