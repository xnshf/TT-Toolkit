// autosaveMethods: 由 runtime.js 挂到 WorldInfoEditorRuntime 原型。
// 停止输入后 1 秒自动保存；连续编辑时以首次未保存时间起算，最长等待 5 秒。
const AUTOSAVE_DEBOUNCE_MS = 1000;
const AUTOSAVE_MAX_WAIT_MS = 5000;

export const autosaveMethods = {
    cancelTimer() {
        if (this.autoSaveTimer)
            clearTimeout(this.autoSaveTimer);
        this.autoSaveTimer = null;
        this.autoSaveDeadline = null;
    },
    scheduleAutoSave() {
        const now = Date.now();
        if (this.autoSaveDeadline === null)
            this.autoSaveDeadline = now + AUTOSAVE_MAX_WAIT_MS;
        if (this.autoSaveTimer)
            clearTimeout(this.autoSaveTimer);
        const delay = Math.max(0, Math.min(AUTOSAVE_DEBOUNCE_MS, this.autoSaveDeadline - now));
        this.autoSaveTimer = setTimeout(() => {
            this.autoSaveTimer = null;
            this.autoSaveDeadline = null;
            void this.saveCurrentDraft({ isAuto: true }).catch(() => {}); // Error retained in state.
        }, delay);
    },
};
