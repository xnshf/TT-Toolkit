import { ToolkitError } from '../../kernel/errors.js';

// chatChangedMethods: 由 runtime.js 挂到 WorldInfoEditorRuntime 原型。
// 工作台运行期间订阅 CHAT_CHANGED 刷新世界书列表与来源标记；
// 有未保存草稿或保存失败时只提示、不切书，也不丢弃草稿。
export const chatChangedMethods = {
    subscribeChatChanged() {
        if (this.chatChangedDisposer || typeof this.host?.onHostEvent !== 'function')
            return;
        try {
            const dispose = this.host.onHostEvent('CHAT_CHANGED', () => { void this.onChatChanged(); });
            this.chatChangedDisposer = typeof dispose === 'function' ? dispose : () => {};
        }
        catch (error) {
            this.log?.warn('world_info.chat_changed_subscribe_failed', {
                data: { operation: 'chat_changed.subscribe', kind: error instanceof ToolkitError ? error.code : 'unknown' },
            });
        }
    },
    disposeChatChanged() {
        const dispose = this.chatChangedDisposer;
        this.chatChangedDisposer = null;
        try { dispose?.(); }
        catch { /* Best-effort cleanup; no state changes. */ }
    },
    onChatChanged() {
        this.chatChangedTask = this.chatChangedTask
            .then(() => this.handleChatChanged())
            .catch((error) => {
                this.log?.warn('world_info.chat_changed_refresh_failed', {
                    data: { operation: 'chat_changed.refresh', kind: error instanceof ToolkitError ? error.code : 'unknown' },
                });
            });
        return this.chatChangedTask;
    },
    async handleChatChanged() {
        this.state.worldNames = this.host.listWorldInfoNames();
        this.state.activeBindings = this.host.activeWorldInfoBindings();
        const hasDraft = this.state.dirty || this.state.saveStatus === 'error' || Boolean(this.pending);
        if (hasDraft) {
            this.state.chatChangedNotice = '聊天已切换，来源标记已更新；当前世界书与未保存草稿保持不变。';
            this.notify();
            return;
        }
        this.state.chatChangedNotice = '';
        await this.refreshWorlds({ preferBinding: true });
    },
    takeChatChangedNotice() {
        const text = this.state.chatChangedNotice;
        this.state.chatChangedNotice = '';
        return text;
    },
    async deactivate() {
        this.disposeChatChanged();
        await this.flush();
    },
};
