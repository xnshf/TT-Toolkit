import { ToolkitError, errorKind, errorMessage } from '../../kernel/errors.js';
import { LlmCapabilityStore, probeResponseFormatCapability } from '../../kernel/llm-capabilities.js';
import { fetchOpenAiCompatibleModels } from '../../kernel/llm-models.js';
import { listDecisionModels } from '../../kernel/decision-model.js';
import { createDefaultLlmPresetSettings, LlmPresetStore, parseLlmPresetSettings } from '../../kernel/llm-presets.js';

function presetIssues(error) {
    const raw = error instanceof ToolkitError && Array.isArray(error.context?.issues) ? error.context.issues : [];
    return raw
        .filter(item => item && typeof item === 'object' && typeof item.message === 'string' && item.message)
        .map(item => ({
            presetIndex: Number.isInteger(item.presetIndex) ? item.presetIndex : null,
            presetId: typeof item.presetId === 'string' ? item.presetId : null,
            field: typeof item.field === 'string' ? item.field : 'preset',
            message: item.message,
        }));
}

export class ModelSettingsRuntime {
    constructor(host, logger, options = {}) {
        this.host = host;
        this.logger = logger;
        this.log = logger.scoped({ featureId: 'model-settings', source: 'model-settings' });
        this.store = new LlmPresetStore(host);
        this.capabilities = options.capabilities ?? new LlmCapabilityStore(host);
        this.probeCapabilityRequest = options.probeCapability ?? probeResponseFormatCapability;
        this.fetchModelsRequest = options.fetchModels ?? fetchOpenAiCompatibleModels;
        this.fetchDecisionModelsRequest = options.fetchDecisionModels ?? (preset => listDecisionModels(preset, { fetch: options.fetch }));
        this.mutable = {
            settings: createDefaultLlmPresetSettings(),
            busy: false,
            loaded: false,
            status: '',
            error: '',
            issues: [],
            damaged: false,
        };
        this.state = this.mutable;
        this.listeners = new Set();
    }

    subscribe(listener) {
        this.listeners.add(listener);
        return () => this.listeners.delete(listener);
    }

    notify() {
        for (const listener of this.listeners)
            listener(this.state);
    }

    protectDraft(draft) {
        this.logger.protectValues(draft);
    }

    async load() {
        if (this.state.busy)
            return;
        this.mutable.busy = true;
        this.mutable.loaded = false;
        this.mutable.status = '';
        this.mutable.error = '';
        this.mutable.issues = [];
        this.notify();
        try {
            const settings = await this.store.load();
            this.logger.protectValues(settings);
            this.mutable.settings = settings;
            this.mutable.loaded = true;
            this.mutable.damaged = false;
        }
        catch (error) {
            this.mutable.damaged = error instanceof ToolkitError && ['INVALID_SCHEMA', 'UNSUPPORTED_SCHEMA'].includes(error.code);
            this.mutable.issues = [];
            this.mutable.error = this.state.damaged
                ? '模型预设格式无法读取。可重新加载，或确认重置损坏的预设。'
                : '未能加载模型预设，未修改已保存的预设。请重新加载后再编辑。';
            this.log.fail('presets.load_failed', 'presets.load', error, { includeError: false });
        }
        finally {
            this.mutable.busy = false;
            this.notify();
        }
    }

    async save(settings) {
        if (!this.state.loaded || this.state.busy)
            throw new ToolkitError('PRESET_WRITE_BLOCKED', '请在模型预设加载成功且当前操作结束后再保存。');
        await this.#write(settings, { reset: false });
    }

    async reset() {
        if ((!this.state.loaded && !this.state.damaged) || this.state.busy)
            throw new ToolkitError('PRESET_WRITE_BLOCKED', '请先重新加载模型预设，再确认是否重置。');
        await this.#write(createDefaultLlmPresetSettings(), { reset: true });
    }

    async #write(settings, { reset }) {
        this.mutable.busy = true;
        this.notify();
        try {
            const parsed = parseLlmPresetSettings(settings);
            this.logger.protectValues(parsed);
            const saved = await this.store.save(parsed);
            this.mutable.settings = saved;
            this.mutable.loaded = true;
            this.mutable.status = reset ? '模型预设已重置；原预设及访问密钥已清除。' : '模型预设已保存。';
            this.mutable.error = '';
            this.mutable.issues = [];
            this.mutable.damaged = false;
            await this.cleanupCapabilities(saved, reset);
        }
        catch (error) {
            this.mutable.error = errorMessage(error);
            this.mutable.issues = presetIssues(error);
            this.log.fail('presets.save_failed', 'presets.save', error, { includeError: false });
            throw error;
        }
        finally {
            this.mutable.busy = false;
            this.notify();
        }
    }

    async cleanupCapabilities(settings, reset) {
        try {
            if (reset) {
                if (typeof this.capabilities.clear === 'function')
                    await this.capabilities.clear();
            }
            else if (typeof this.capabilities.prune === 'function') {
                await this.capabilities.prune(settings.presets);
            }
        }
        catch (error) {
            this.log.warn('capability.cleanup_failed', {
                data: { operation: 'capability.cleanup', ...errorKind(error) },
            });
        }
    }

    async probeCapability(preset) {
        if (!preset || preset.protocol === 'systemone')
            return null;
        const draft = structuredClone(preset);
        this.logger.protectValues(draft);
        try {
            const result = await this.probeCapabilityRequest(this.host, draft);
            if (!result)
                return null;
            const current = this.mutable.settings.presets.find(item => item.id === draft.id
                && item.protocol !== 'systemone' && item.apiUrl === draft.apiUrl
                && item.model === draft.model && item.apiKey === draft.apiKey);
            if (!current)
                return result.format;
            await this.capabilities.record(current, result.format);
            this.log.info('capability.probed', { data: { presetId: draft.id, format: result.format } });
            return result.format;
        }
        catch (error) {
            this.log.warn('capability.probe_failed', {
                data: { presetId: draft.id, ...errorKind(error) },
            });
            return null;
        }
    }

    requestModels(preset) {
        const draft = structuredClone(preset);
        this.logger.protectValues(draft);
        return draft.protocol === 'systemone'
            ? this.fetchDecisionModelsRequest(draft)
            : this.fetchModelsRequest(this.host, draft);
    }

    async fetchModels(preset) {
        try {
            return await this.requestModels(preset);
        }
        catch (error) {
            this.log.fail('models.fetch_failed', 'models.fetch', error, { includeError: false });
            throw error;
        }
    }

    async testConnection(preset) {
        try {
            const models = await this.requestModels(preset);
            return { modelCount: models.length };
        }
        catch (error) {
            this.log.fail('connection.test_failed', 'connection.test', error, { includeError: false });
            throw error;
        }
    }
}
