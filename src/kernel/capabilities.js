import { ToolkitError } from './errors.js';

export const CAPABILITY_IDS = Object.freeze({
    CHAT_CONTEXT: 'chat-context',
    CHAT_API: 'chat-api',
    CHAT_GROUP: 'chat-group',
    CHAT_SAVE_CHARACTER: 'chat-save-character',
    CHAT_SAVE_GROUP: 'chat-save-group',
    CHAT_RELOAD: 'chat-reload',
    CHAT_GENERATION_STATUS: 'chat-generation-status',
    WORLD_INFO_MODULE: 'world-info-module',
    WORLD_INFO_READ: 'world-info-read',
    WORLD_INFO_WRITE: 'world-info-write',
    OPENAI_TRANSPORT: 'openai-transport',
});

export const CAPABILITY_LABELS = Object.freeze({
    'chat-context': '聊天上下文',
    'chat-api': '聊天身份接口',
    'chat-group': '群聊状态',
    'chat-save-character': '角色聊天保存',
    'chat-save-group': '群聊保存',
    'chat-reload': '聊天刷新',
    'chat-generation-status': '生成状态',
    'world-info-module': '世界书模块',
    'world-info-read': '世界书读取',
    'world-info-write': '世界书写入',
    'openai-transport': 'OpenAI 兼容传输',
});

const hasFunction = (target, name) => typeof target?.[name] === 'function';

export function probeHostCapabilities({ abi, contextModule, scriptModule, groupModule, worldInfoModule }) {
    const capabilities = new Set();
    if (hasFunction(contextModule, 'getContext'))
        capabilities.add(CAPABILITY_IDS.CHAT_CONTEXT);
    const current = abi?.api?.chat?.current;
    if (hasFunction(current, 'handle') && hasFunction(current, 'ref'))
        capabilities.add(CAPABILITY_IDS.CHAT_API);
    if (groupModule && typeof groupModule === 'object'
        && 'selected_group' in groupModule && typeof groupModule.is_group_generating === 'boolean')
        capabilities.add(CAPABILITY_IDS.CHAT_GROUP);
    if (hasFunction(scriptModule, 'saveChat'))
        capabilities.add(CAPABILITY_IDS.CHAT_SAVE_CHARACTER);
    if (hasFunction(scriptModule, 'reloadCurrentChat'))
        capabilities.add(CAPABILITY_IDS.CHAT_RELOAD);
    if (hasFunction(groupModule, 'saveGroupChat'))
        capabilities.add(CAPABILITY_IDS.CHAT_SAVE_GROUP);
    if (hasFunction(scriptModule, 'isGenerating'))
        capabilities.add(CAPABILITY_IDS.CHAT_GENERATION_STATUS);
    if (worldInfoModule && typeof worldInfoModule === 'object')
        capabilities.add(CAPABILITY_IDS.WORLD_INFO_MODULE);
    if (hasFunction(worldInfoModule, 'loadWorldInfo'))
        capabilities.add(CAPABILITY_IDS.WORLD_INFO_READ);
    if (hasFunction(worldInfoModule, 'saveWorldInfo'))
        capabilities.add(CAPABILITY_IDS.WORLD_INFO_WRITE);
    if (hasFunction(abi?.invoke, 'safeInvoke'))
        capabilities.add(CAPABILITY_IDS.OPENAI_TRANSPORT);
    return capabilities;
}

export function missingCapabilityError(missing) {
    const labels = missing.map(id => CAPABILITY_LABELS[id] ?? id).join('、');
    return new ToolkitError(
        'HOST_CAPABILITY_MISSING',
        `当前 TauriTavern 构建缺少此功能所需的能力：${labels}。此功能已停用，其它功能不受影响；请升级或更换宿主构建后重载。`,
        { capabilities: [...missing] },
    );
}
