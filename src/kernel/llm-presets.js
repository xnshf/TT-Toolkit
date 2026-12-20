import { ToolkitError } from './errors.js';

const SETTINGS_KEY = 'llm-presets-v1';
const PRESET_FIELDS = ['id', 'name', 'apiUrl', 'model', 'apiKey', 'protocol'];
const FIELD_LABELS = {
    id: '预设 ID',
    name: '预设名称',
    apiUrl: '模型 API URL',
    model: '模型名称',
    apiKey: '访问密钥',
    protocol: '服务协议',
    preset: '模型预设',
};

function object(value, label) {
    if (!value || typeof value !== 'object' || Array.isArray(value))
        throw new ToolkitError('INVALID_SCHEMA', `${label} 必须是对象。`);
    return value;
}

function exactKeys(value, allowed, label) {
    const unknown = Object.keys(value).filter(key => !allowed.includes(key));
    if (unknown.length)
        throw new ToolkitError('INVALID_SCHEMA', `${label} 包含未知字段。`);
}

function normalizeUrl(value) {
    const text = String(value ?? '').trim().replace(/\/+$/, '');
    let url;
    try {
        url = new URL(text);
    }
    catch {
        throw new ToolkitError('INVALID_SCHEMA', '模型 API URL 无效。');
    }
    if (!['http:', 'https:'].includes(url.protocol))
        throw new ToolkitError('INVALID_SCHEMA', '模型 API URL 只支持 http 或 https。');
    if (url.username || url.password || /^https?:\/\/[^/?#]*@/i.test(text) || url.search || url.hash || text.includes('?') || text.includes('#'))
        throw new ToolkitError('INVALID_SCHEMA', '模型 API URL 不允许包含凭据、查询参数或片段。');
    return text;
}

function urlPath(text) {
    return new URL(text).pathname.replace(/\/+$/, '');
}

function createIssue(presetIndex, presetId, field, message) {
    return { presetIndex, presetId, field, message };
}

function validatePreset(value, index) {
    const issues = [];
    if (!value || typeof value !== 'object' || Array.isArray(value)) {
        issues.push(createIssue(index, null, 'preset', '必须是对象。'));
        return { issues };
    }
    const presetId = typeof value.id === 'string' ? value.id.trim() || null : null;
    const add = (field, message) => issues.push(createIssue(index, presetId, field, message));
    const unknown = Object.keys(value).filter(key => !PRESET_FIELDS.includes(key));
    if (unknown.length) {
        add('preset', '包含未知字段。');
        return { issues };
    }
    const protocol = Object.hasOwn(value, 'protocol') ? value.protocol : 'openai';
    if (!['openai', 'systemone'].includes(protocol))
        add('protocol', '协议无效，请显式重置或修正预设。');
    for (const field of ['id', 'name', 'apiUrl', 'model', 'apiKey']) {
        if (typeof value[field] !== 'string')
            add(field, `${FIELD_LABELS[field]}必须是字符串。`);
    }
    const id = typeof value.id === 'string' ? value.id.trim() : '';
    const name = typeof value.name === 'string' ? value.name.trim() : '';
    const model = typeof value.model === 'string' ? value.model.trim() : '';
    if (typeof value.id === 'string' && !id)
        add('id', '缺少必要字段。');
    if (typeof value.name === 'string' && !name)
        add('name', '缺少预设名称。');
    if (typeof value.model === 'string' && !model)
        add('model', '缺少模型名称。');
    let apiKey = '';
    if (typeof value.apiKey === 'string') {
        apiKey = value.apiKey.trim();
        if (/[\s\u0000-\u001f\u007f]/.test(apiKey))
            add('apiKey', '访问密钥不能包含空白或控制字符。');
    }
    let apiUrl = '';
    if (typeof value.apiUrl === 'string') {
        try {
            apiUrl = normalizeUrl(value.apiUrl);
            const path = urlPath(apiUrl);
            if (protocol === 'systemone') {
                if (/\/(?:chat\/completions|models)(?:\/systemone)?$/i.test(path))
                    throw new ToolkitError('INVALID_SCHEMA', 'System One 协议的 URL 不应使用 /chat/completions 或 /models 路径，请修改 URL 或切换协议。');
                resolveSystemOneUrl(apiUrl);
            }
            else if (protocol === 'openai' && /\/systemone$/i.test(path)) {
                throw new ToolkitError('INVALID_SCHEMA', 'OpenAI 协议的 URL 不应以 /systemone 结尾，请修改 URL 或切换协议。');
            }
        }
        catch (error) {
            add('apiUrl', error instanceof ToolkitError ? error.message : '模型 API URL 无效。');
        }
    }
    if (issues.length)
        return { issues };
    return { issues, preset: { id, name, protocol, apiUrl, model, apiKey } };
}

export function createDefaultLlmPresetSettings() {
    return { schemaVersion: 1, activePresetId: null, presets: [] };
}

export function validateLlmPresetSettings(value) {
    if (value === undefined)
        return { settings: createDefaultLlmPresetSettings(), issues: [] };
    const raw = object(value, '模型预设设置');
    exactKeys(raw, ['schemaVersion', 'activePresetId', 'presets'], '模型预设设置');
    if (raw.schemaVersion !== 1)
        throw new ToolkitError('UNSUPPORTED_SCHEMA', '不支持的模型预设版本，请显式重置模型预设。');
    if (raw.activePresetId !== null && typeof raw.activePresetId !== 'string')
        throw new ToolkitError('INVALID_SCHEMA', 'activePresetId 必须是字符串或 null。');
    if (!Array.isArray(raw.presets))
        throw new ToolkitError('INVALID_SCHEMA', 'presets 必须是数组。');
    const issues = [];
    const presets = [];
    const seen = new Set();
    raw.presets.forEach((item, index) => {
        const result = validatePreset(item, index);
        issues.push(...result.issues);
        const id = item && typeof item === 'object' && typeof item.id === 'string' ? item.id.trim() : '';
        if (id) {
            if (seen.has(id))
                issues.push(createIssue(index, id, 'id', '预设 ID 重复。'));
            else
                seen.add(id);
        }
        if (result.preset)
            presets.push(result.preset);
    });
    if (issues.length)
        return { settings: null, issues };
    const activePresetId = raw.activePresetId;
    if (activePresetId !== null && !presets.some(item => item.id === activePresetId))
        throw new ToolkitError('INVALID_SCHEMA', '当前模型预设不存在。');
    return { settings: { schemaVersion: 1, activePresetId, presets }, issues: [] };
}

export function parseLlmPresetSettings(value) {
    const { settings, issues } = validateLlmPresetSettings(value);
    if (issues.length) {
        const first = issues[0];
        const prefix = Number.isInteger(first.presetIndex) ? `模型预设 ${first.presetIndex + 1}：` : '';
        throw new ToolkitError('INVALID_SCHEMA', `${prefix}${first.message}`, { issues });
    }
    return settings;
}

export function resolveChatCompletionsUrl(apiUrl) {
    return `${resolveOpenAiCompatibleBaseUrl(apiUrl)}/chat/completions`;
}

export function resolveModelsUrl(apiUrl) {
    return `${resolveOpenAiCompatibleBaseUrl(apiUrl)}/models`;
}

export function resolveOpenAiCompatibleBaseUrl(apiUrl) {
    const text = normalizeUrl(apiUrl);
    const url = new URL(text);
    const path = url.pathname.replace(/\/+$/, '').replace(/\/(?:chat\/completions|models)$/i, '');
    url.pathname = path;
    return url.toString().replace(/\/+$/, '');
}

export function resolveSystemOneUrl(apiUrl) {
    const text = normalizeUrl(apiUrl);
    const path = urlPath(text);
    if (/\/(?:chat\/completions|models)(?:\/systemone)?$/i.test(path))
        throw new ToolkitError('INVALID_SCHEMA', 'System One 协议的 URL 不应使用 /chat/completions 或 /models 路径，请修改 URL 或切换协议。');
    return /\/systemone$/i.test(path) ? text : `${text}/systemone`;
}

/** Protocol switches strip only the other protocol's fixed route suffix. */
export function retargetPresetApiUrl(apiUrl, protocol) {
    const text = String(apiUrl ?? '').trim().replace(/\/+$/, '');
    if (!text)
        return '';
    if (protocol === 'systemone')
        return text.replace(/\/(?:chat\/completions|models)$/i, '');
    return text.replace(/\/systemone$/i, '');
}

export class LlmPresetStore {
    constructor(host) {
        this.host = host;
        this.settings = createDefaultLlmPresetSettings();
    }

    async load() {
        this.settings = parseLlmPresetSettings(await this.host.globalGet(SETTINGS_KEY));
        return structuredClone(this.settings);
    }

    async save(value) {
        const settings = parseLlmPresetSettings(value);
        await this.host.globalSet(SETTINGS_KEY, settings);
        this.settings = settings;
        return structuredClone(settings);
    }

    async active() {
        const settings = await this.load();
        const preset = settings.presets.find(item => item.id === settings.activePresetId);
        if (!preset)
            throw new ToolkitError('LLM_PRESET_MISSING', '尚未选择可用的模型预设。');
        return preset;
    }

    async byId(presetId) {
        const id = String(presetId ?? '').trim();
        if (!id)
            throw new ToolkitError('LLM_PRESET_MISSING', '尚未选择可用的模型预设。');
        const settings = await this.load();
        const preset = settings.presets.find(item => item.id === id);
        if (!preset)
            throw new ToolkitError('LLM_PRESET_MISSING', '模型预设不存在或尚未保存。');
        return preset;
    }
}
