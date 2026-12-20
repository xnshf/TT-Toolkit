import { ToolkitError } from './errors.js';
import { CAPABILITY_IDS, probeHostCapabilities } from './capabilities.js';
import { CONTEXT_URL, GROUP_URL, SCRIPT_URL, WORLD_INFO_URL, dynamicImport, requireAbi } from './host-abi.js';
import { entryMethods } from './host-entry.js';
import { storeMethods } from './host-store.js';
import { chatMethods } from './host-chat.js';
import { generationMethods } from './host-generation.js';
import { worldInfoMethods } from './host-world-info.js';
import { promptMethods } from './host-prompt.js';

export class TauriTavernHost {
    namespace = 'tt-toolkit';
    abi;
    contextModule;
    scriptModule;
    groupModule;
    worldInfoModule;
    extensionsModule;
    capabilities = new Set();
    log = null;
    chatAliases = new Map();
    setLogger(log) { this.log = log; }
    supportsCapability(id) { return this.capabilities.has(id); }
    missingCapabilities(required = []) { return [...required].filter(id => !this.supportsCapability(id)); }
    chatAlias(stableId) {
        let alias = this.chatAliases.get(stableId);
        if (!alias) {
            alias = `chat-${this.chatAliases.size + 1}`;
            this.chatAliases.set(stableId, alias);
        }
        return alias;
    }
    async initialize() {
        this.abi = requireAbi();
        if (this.abi.ready)
            await this.abi.ready;
        const importer = this.dynamicImport ?? dynamicImport;
        const loadModule = async url => {
            try {
                return await importer(url);
            }
            catch {
                // A missing legacy module degrades only features that require its capabilities.
                return null;
            }
        };
        [this.contextModule, this.scriptModule, this.groupModule, this.worldInfoModule] = await Promise.all([
            loadModule(CONTEXT_URL),
            loadModule(SCRIPT_URL),
            loadModule(GROUP_URL),
            loadModule(WORLD_INFO_URL),
        ]);
        this.capabilities = probeHostCapabilities({
            abi: this.abi,
            contextModule: this.contextModule,
            scriptModule: this.scriptModule,
            groupModule: this.groupModule,
            worldInfoModule: this.worldInfoModule,
        });
    }
    get context() {
        if (typeof this.contextModule?.getContext !== 'function') {
            throw new ToolkitError('HOST_CAPABILITY_MISSING', '当前 TauriTavern 缺少聊天上下文能力。', {
                capabilities: [CAPABILITY_IDS.CHAT_CONTEXT],
            });
        }
        const context = this.contextModule.getContext();
        if (!Array.isArray(context.chat))
            throw new ToolkitError('NO_CHAT', '当前没有可用聊天。');
        return context;
    }
    // abiVersion 是宿主 ABI 版本常量，只用于诊断收集，不能用来识别宿主构建。
    hostAbiVersion() {
        const value = this.abi?.abiVersion;
        return typeof value === 'number' && Number.isFinite(value) ? value : null;
    }
}

// 能力方法按文件分组后挂回原型，运行时类型与拆分前完全一致。
Object.assign(TauriTavernHost.prototype, entryMethods, storeMethods, chatMethods, generationMethods, worldInfoMethods, promptMethods);
