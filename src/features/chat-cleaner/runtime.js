import { ToolkitError, errorMessage } from '../../kernel/errors.js';
import { logCleanerFailure } from './diagnostics.js';
import { sameConversationIdentity } from '../../kernel/chat-projection.js';
import { rulesFingerprint, stableHash } from './rules.js';
import { buildOperationPlan, classifyMessage } from './plan.js';
import { createDefaultProgress, createDefaultSettings, parseProgress, parseSettings } from './schema.js';
import { assertGenerationIdle, commitOperation } from './transaction.js';
const SETTINGS_KEY = 'chat-cleaner-settings-v1';
const PROGRESS_NAMESPACE = 'tt-toolkit.chat-cleaner';
const PROGRESS_MIRROR_SKIPPED = '未同步当前界面，请重新打开原聊天核对断点，不要重复提交。';
const COLD_RETRY_LIMIT = 3;
function agentCleanupNotice(cleanup) {
    if (!cleanup || cleanup.candidateCount === 0 || cleanup.outcome === 'pruned' || cleanup.outcome === 'none')
        return '';
    const reason = cleanup.outcome === 'group-unsupported'
        ? '宿主暂不支持清理群聊关联的 Agent 持久状态'
        : cleanup.outcome === 'api-missing'
            ? '宿主缺少 Agent 持久状态清理接口'
            : '关联 Agent 持久状态清理未完成';
    return ` ${reason}，被删候选的关联状态可能残留。`;
}
export class ChatCleanerRuntime {
    host;
    log;
    mutable = {
        settings: createDefaultSettings(),
        progress: null,
        currentPlan: null,
        stale: false,
        busy: false,
        active: false,
        status: '尚无运行记录。',
        error: '',
    };
    state = this.mutable;
    listeners = new Set();
    notifyScheduled = false;
    unsubscribe = null;
    mutationUnsubscribe = null;
    mutationEpoch = 0;
    queue = Promise.resolve();
    generationEpoch = 0;
    constructor(host, log) {
        this.host = host;
        this.log = log;
    }
    subscribe(listener) {
        this.listeners.add(listener);
        return () => this.listeners.delete(listener);
    }
    notify() {
        if (this.notifyScheduled)
            return;
        this.notifyScheduled = true;
        queueMicrotask(() => {
            this.notifyScheduled = false;
            for (const listener of this.listeners)
                listener(this.state);
        });
    }
    async initialize() {
        try {
            this.mutable.settings = parseSettings(await this.host.globalGet(SETTINGS_KEY));
            this.log.debug('settings.loaded', { data: { assistantRules: this.mutable.settings.assistant.rules.length, userRules: this.mutable.settings.user.rules.length, autoEnabled: this.mutable.settings.auto.enabled } });
        }
        catch (error) {
            logCleanerFailure(this.log, 'settings.load_failed', 'settings.load', error);
            this.mutable.settings = createDefaultSettings();
            this.mutable.error = errorMessage(error);
            this.mutable.status = `清洗配置读取失败，功能保持安全默认值并停止自动运行：${errorMessage(error)}`;
        }
        this.notify();
    }
    async activate() {
        this.mutationUnsubscribe?.();
        this.mutationUnsubscribe = this.host.onChatMutated(event => {
            this.mutationEpoch += 1;
            if (!this.mutable.currentPlan)
                return;
            this.mutable.stale = true;
            this.mutable.status = '当前聊天已发生变化，原清洗预览已失效；请重新扫描并预览。';
            this.log.debug('preview.marked_stale', { data: { eventType: event.type } });
            this.notify();
        });
        this.mutable.active = true;
        this.log.info('activated', { data: { autoEnabled: this.mutable.settings.auto.enabled } });
        this.syncAutoSubscription();
        this.notify();
        await this.scheduleAutoBaseline('activate');
    }
    async deactivate() {
        this.mutable.active = false;
        this.log.info('deactivated');
        this.unsubscribe?.();
        this.unsubscribe = null;
        this.mutationUnsubscribe?.();
        this.mutationUnsubscribe = null;
        this.mutable.currentPlan = null;
        this.mutable.stale = false;
        this.notify();
    }
    async saveSettings(settings) {
        try {
            const validated = parseSettings(settings);
            await this.host.globalSet(SETTINGS_KEY, validated);
            this.mutable.settings = validated;
            this.mutable.currentPlan = null;
            this.mutable.stale = false;
            this.syncAutoSubscription();
            this.log.info('settings.saved', {
                data: { assistantRules: validated.assistant.rules.length, userRules: validated.user.rules.length, autoEnabled: validated.auto.enabled, deleteNativeReasoning: validated.deleteNativeReasoning, clearSwipes: validated.clearSwipes },
                sensitive: { settings: validated },
            });
            this.notify();
            if (validated.auto.enabled)
                await this.scheduleAutoBaseline('settings');
        }
        catch (error) {
            logCleanerFailure(this.log, 'settings.save_failed', 'settings.save', error);
            throw error;
        }
    }
    async resetSettings() {
        try {
            await this.host.globalDelete(SETTINGS_KEY);
            this.mutable.settings = createDefaultSettings();
            this.mutable.currentPlan = null;
            this.mutable.stale = false;
            this.mutable.error = '';
            this.mutable.status = '聊天清洗设置已重置。';
            this.log.warn('settings.reset');
            this.syncAutoSubscription();
            this.notify();
        }
        catch (error) {
            logCleanerFailure(this.log, 'settings.reset_failed', 'settings.reset', error);
            throw error;
        }
    }
    async loadProgress() {
        const identity = await this.host.identity();
        const progress = parseProgress(await this.host.chatExtensionGet(PROGRESS_NAMESPACE));
        if (progress.stableChatId !== null && progress.stableChatId !== identity.stableId) {
            throw new ToolkitError('PROGRESS_CHAT_MISMATCH', '当前聊天中的清洗进度身份不匹配。');
        }
        this.mutable.progress = progress;
        this.log.debug('progress.loaded', { data: { assistantThrough: progress.assistantThrough, userThrough: progress.userThrough } });
        this.notify();
        return progress;
    }
    async resetProgress() {
        try {
            const identity = await this.host.identity();
            const result = await this.writeProgress(identity, null, () => assertGenerationIdle(this.host));
            this.mutable.status = result.localMirror ? '当前聊天清洗断点已重置。' : `原聊天清洗断点已重置。${PROGRESS_MIRROR_SKIPPED}`;
            this.log.warn('progress.reset', { data: { chatAlias: this.host.chatAlias(identity.stableId), localMirror: result.localMirror }, sensitive: { stableChatId: identity.stableId } });
            this.notify();
            return result;
        }
        catch (error) {
            logCleanerFailure(this.log, 'progress.reset_failed', 'progress.reset', error);
            throw error;
        }
    }
    async buildPlan(snapshot, options) {
        const settings = structuredClone(this.mutable.settings);
        const previousRetries = new Map((options.progress?.coldRetries ?? []).map(entry => [entry.index, entry]));
        let plan = buildOperationPlan(snapshot, settings, options);
        const coldIndexes = plan.targetIndexes.filter(index => snapshot.messages[index]?.tt_swipe_cold);
        const loadFailures = [];
        for (const messageIndex of coldIndexes) {
            try {
                await this.host.hydrateChatSwipes(snapshot.identity, messageIndex);
            }
            catch (error) {
                if (error instanceof ToolkitError && ['CHAT_CHANGED', 'COMMIT_CONFLICT'].includes(error.code))
                    throw error;
                loadFailures.push(messageIndex);
            }
        }
        if (coldIndexes.length) {
            const refreshed = await this.host.snapshot();
            if (!sameConversationIdentity(refreshed.identity, snapshot.identity))
                throw new ToolkitError('CHAT_CHANGED', '候选读回期间聊天已切换，请重新预览。');
            snapshot = refreshed;
            plan = buildOperationPlan(refreshed, settings, options);
        }
        const nextRetries = [];
        for (const messageIndex of loadFailures) {
            const role = classifyMessage(snapshot.messages[messageIndex], messageIndex);
            const fingerprint = stableHash(snapshot.messages[messageIndex]);
            const previous = previousRetries.get(messageIndex);
            const attempts = (previous && previous.role === role && previous.fingerprint === fingerprint ? previous.attempts : 0) + 1;
            const exhausted = attempts >= COLD_RETRY_LIMIT;
            if ((role === 'assistant' || role === 'user') && !exhausted) {
                const key = role === 'assistant' ? 'assistantThrough' : 'userThrough';
                plan.nextProgress[key] = Math.min(plan.nextProgress[key], messageIndex - 1);
                nextRetries.push({ index: messageIndex, role, fingerprint, attempts });
            }
            plan.issues.push({ messageIndex, field: 'tt_swipe_cold', expected: 'hydrated-swipes', actualType: 'object',
                reason: 'cold-swipes-load-failed', stage: 'cleaner.hydration', sourceLocation: 'chat-cleaner/runtime.js:buildPlan',
                outcome: exhausted ? 'floor-skipped-after-retry-limit' : 'unloaded-fields-preserved',
                nextAction: exhausted ? 'reload-or-manual-preview' : 'reload-and-rebuild', attempts });
            plan.warnings.push(exhausted
                ? `楼层 ${messageIndex}：冷候选连续读回失败 ${attempts} 次，已达到重试上限，已跳过该楼层并推进断点，未加载正文/信息保持不变，不能清除其它候选。请重载聊天或手动预览核对该楼层。`
                : `楼层 ${messageIndex}：冷候选读回失败（第 ${attempts}/${COLD_RETRY_LIMIT} 次尝试），未加载正文/信息保持不变，不能清除其它候选。请重载聊天后重试。`);
        }
        plan.nextProgress.coldRetries = nextRetries.sort((a, b) => a.index - b.index);
        if (rulesFingerprint(settings) !== rulesFingerprint(this.mutable.settings))
            throw new ToolkitError('STALE_PLAN', '候选读回期间设置已变化，请重新预览。');
        plan.stats.degradedMessages = new Set(plan.issues.map(issue => issue.messageIndex)).size;
        for (const issue of plan.issues)
            this.log.warn('message.degraded', { data: { operation: `cleaner.${options.mode}`, stage: 'cleaner.planning', ...issue } });
        return plan;
    }
    async previewManual(keep) {
        return this.runBusy('cleaner.preview', async () => {
            this.mutable.currentPlan = null;
            this.mutable.stale = false;
            const mutationEpoch = this.mutationEpoch;
            const snapshot = await this.host.snapshot();
            const progress = await this.loadProgress();
            await this.host.assertIdentity(snapshot.identity.stableId, snapshot.identity.ref);
            const plan = await this.buildPlan(snapshot, { mode: 'manual', keep, progress });
            this.mutable.currentPlan = plan;
            const staleDuringPreview = this.mutationEpoch !== mutationEpoch;
            this.mutable.stale = staleDuringPreview;
            this.mutable.status = staleDuringPreview
                ? '预览期间聊天已发生变化，原清洗预览已失效；请重新扫描并预览。'
                : `预览完成：共 ${plan.stats.totalMessages} 层，排除明确 system ${plan.stats.excludedSystemMessages} 层、tool ${plan.stats.excludedToolMessages} 层，扫描 ${plan.stats.scannedMessages} 层，计划修改 ${plan.stats.changedMessages} 层，清除 ${plan.stats.removedSwipes} 个其它候选。${plan.issues.length ? ` ${plan.stats.degradedMessages} 层存在局部异常，详见预览警告。` : ''}`;
            this.log.info('manual.preview_created', { data: { chatAlias: this.host.chatAlias(plan.identity.stableId), keep, ...plan.stats, warningCount: plan.warnings.length }, sensitive: { chatIdentity: plan.identity } });
            return plan;
        });
    }
    async writeProgress(identity, progress, beforeWrite) {
        const result = await this.host.chatExtensionSet(identity.stableId, PROGRESS_NAMESPACE, progress, { expectedRef: identity.ref, beforeWrite });
        this.mutable.progress = result.localMirror ? (progress ?? createDefaultProgress()) : null;
        return result;
    }
    async commitManual(allowEmpty, expectedPlan = this.mutable.currentPlan) {
        return this.runBusy('cleaner.commit', async () => {
            const plan = this.mutable.currentPlan;
            if (plan !== expectedPlan)
                throw new ToolkitError('STALE_PLAN', '确认期间清洗计划已改变，请重新预览并确认。');
            if (!plan || plan.mode !== 'manual')
                throw new ToolkitError('NO_PLAN', '没有可提交的手动清洗计划。');
            if (this.mutable.stale)
                throw new ToolkitError('STALE_PLAN', '当前聊天已发生变化，请重新扫描并预览。');
            if (!allowEmpty && plan.changes.some(change => change.emptySwipeIndexes.length > 0)) {
                throw new ToolkitError('EMPTY_CONFIRM_REQUIRED', '计划包含将变为空的 swipe，需要额外确认。');
            }
            const epoch = this.generationEpoch;
            const checkWrite = saved => assertGenerationIdle(this.host, epoch !== this.generationEpoch, saved);
            const hasChanges = plan.changes.length > 0;
            let result;
            let commitResult;
            try {
                if (hasChanges)
                    commitResult = await commitOperation(this.host, plan, this.log, checkWrite);
                try {
                    result = await this.writeProgress(plan.identity, plan.nextProgress, () => checkWrite(hasChanges));
                }
                catch (error) {
                    if (['CLEANER_GENERATION_ACTIVE', 'CLEANER_GENERATION_AFTER_SAVE', 'HOST_GENERATION_STATUS_MISSING', 'HOST_GENERATION_STATUS_INVALID'].includes(error?.code))
                        throw error;
                    const prefix = hasChanges ? '原聊天正文已保存，但' : '';
                    if (['CHAT_CHANGED', 'NO_CHAT'].includes(error?.code))
                        throw new ToolkitError(error.code, `${prefix}无法确认当前仍是原聊天，未写入清洗断点。请重新打开原聊天并预览。`);
                    throw new ToolkitError('PROGRESS_SAVE_FAILED', `${prefix}清洗进度保存未获宿主确认，请重新打开原聊天核对。`);
                }
            }
            catch (error) {
                if (['CHAT_CHANGED', 'NO_CHAT', 'COMMIT_CONFLICT', 'SAVE_FAILED', 'CLEANER_REFRESH_FAILED', 'CLEANER_GENERATION_AFTER_SAVE'].includes(error?.code)) {
                    this.mutable.currentPlan = null;
                    this.mutable.stale = false;
                }
                throw error;
            }
            const cleanup = commitResult?.agentStateCleanup;
            this.mutable.status = `手动清洗完成：修改 ${plan.stats.changedMessages} 层，删除 ${plan.stats.removedChars} 个字符，清除 ${plan.stats.removedSwipes} 个其它候选。${agentCleanupNotice(cleanup)}${plan.warnings.length ? ` 局部警告：${plan.warnings.join('；')}` : ''}`;
            if (!result.localMirror)
                this.mutable.status += ` 原聊天断点已保存，${PROGRESS_MIRROR_SKIPPED}`;
            this.log.info('manual.committed', { data: {
                chatAlias: this.host.chatAlias(plan.identity.stableId), allowEmpty, localMirror: result.localMirror,
                agentStateOutcome: cleanup?.outcome ?? 'none', agentStateCandidates: cleanup?.candidateCount ?? 0, agentStatesRemoved: cleanup?.removedCount ?? 0,
                ...plan.stats,
            }, sensitive: { chatIdentity: plan.identity } });
            this.mutable.currentPlan = null;
            this.mutable.stale = false;
            return result;
        });
    }
    enqueueAuto(task) {
        const run = () => task();
        this.queue = this.queue.then(run, run);
        return this.queue;
    }
    scheduleAutoBaseline(trigger) {
        return this.enqueueAuto(() => this.establishAutoBaseline(trigger));
    }
    async establishAutoBaseline(trigger) {
        if (!this.mutable.active || !this.mutable.settings.auto.enabled)
            return false;
        if (this.mutable.busy) {
            this.log.debug('auto.baseline_deferred', { data: { trigger, reason: 'busy' } });
            return false;
        }
        this.mutable.busy = true;
        this.mutable.error = '';
        this.notify();
        try {
            if (this.host.isGenerationInProgress()) {
                this.mutable.status = '自动清洗已在当前聊天启用，但宿主正在生成，尚未建立基线；本轮结束后只建立基线，从下一条生成开始增量清洗。';
                this.log.debug('auto.baseline_deferred', { data: { trigger, reason: 'generation-active' } });
                return false;
            }
            const snapshot = await this.host.snapshot();
            const progress = await this.loadProgress();
            await this.host.assertIdentity(snapshot.identity.stableId, snapshot.identity.ref);
            const plan = buildOperationPlan(snapshot, this.mutable.settings, { mode: 'auto', progress });
            if (!plan.baselineOnly)
                return false;
            const expectedFingerprint = plan.rulesFingerprint;
            const stillEnabled = () => this.mutable.active && this.mutable.settings.auto.enabled
                && rulesFingerprint(this.mutable.settings) === expectedFingerprint;
            if (!stillEnabled())
                return false;
            const result = await this.writeProgress(plan.identity, plan.nextProgress, () => {
                assertGenerationIdle(this.host);
                if (!stillEnabled())
                    throw new ToolkitError('STALE_PLAN', '自动清洗基线建立期间设置已变化，未写入基线。');
            });
            this.mutable.status = result.localMirror
                ? '自动清洗已按当前聊天建立基线，未回扫旧历史；之后生成结束将清洗新增范围。'
                : `原聊天已保存自动清洗基线，未回扫旧历史。${PROGRESS_MIRROR_SKIPPED}`;
            this.log.info('auto.baseline_created', { data: {
                chatAlias: this.host.chatAlias(plan.identity.stableId), trigger, messageIndex: snapshot.messages.length - 1,
                localMirror: result.localMirror,
            }, sensitive: { chatIdentity: plan.identity } });
            return true;
        }
        catch (error) {
            if (error?.code === 'NO_CHAT') {
                this.mutable.status = '自动清洗已开启，但当前没有可读取的聊天，尚未建立基线；当前聊天首次生成结束时仅建立基线，从下一条生成开始增量清洗。';
                this.log.debug('auto.baseline_deferred', { data: { trigger, reason: 'no-chat' } });
            }
            else if (error?.code === 'CLEANER_GENERATION_ACTIVE') {
                this.mutable.status = '自动清洗已在当前聊天启用，但宿主正在生成，尚未建立基线；本轮结束后只建立基线，从下一条生成开始增量清洗。';
                this.log.info('auto.baseline_deferred', { data: { trigger, reason: 'generation-active' } });
            }
            else if (error?.code === 'STALE_PLAN') {
                this.log.debug('auto.baseline_deferred', { data: { trigger, reason: 'settings-changed' } });
            }
            else if (error?.code === 'CHAT_CHANGED') {
                this.log.debug('auto.baseline_deferred', { data: { trigger, reason: 'chat-changed' } });
            }
            else {
                logCleanerFailure(this.log, 'auto.baseline_failed', 'cleaner.baseline', error, 'chat-cleaner/runtime.js:establishAutoBaseline');
                this.mutable.error = errorMessage(error);
                this.mutable.status = `自动清洗基线建立失败：${errorMessage(error)}`;
            }
            return false;
        }
        finally {
            this.mutable.busy = false;
            this.notify();
        }
    }
    syncAutoSubscription() {
        this.unsubscribe?.();
        this.unsubscribe = null;
        if (!this.mutable.active || !this.mutable.settings.auto.enabled)
            return;
        const disposers = [];
        try {
            disposers.push(this.host.onHostEvent('GENERATION_STARTED', (_type, _options, dryRun) => {
                if (dryRun !== true)
                    this.generationEpoch++;
            }));
            disposers.push(this.host.onGenerationEnded((messageIndex, stillCurrent) => {
                const epoch = this.generationEpoch;
                this.enqueueAuto(() => this.runAutomatic(messageIndex, epoch, stillCurrent));
            }, code => {
                this.mutable.status = '自动清洗已跳过：未能确认宿主生成结束，正文和清洗进度均未改动。可用手动预览检查。';
                this.log.warn('auto.end_unconfirmed', { data: {
                    operation: 'cleaner.auto', stage: 'generation-end', code, sourceLocation: 'kernel/host-chat.js',
                    outcome: 'skipped', recoveryAction: 'preview_manually',
                } });
                this.notify();
            }));
            disposers.push(this.host.onHostEvent('CHAT_CHANGED', () => {
                void this.scheduleAutoBaseline('chat-changed');
            }));
            this.unsubscribe = () => {
                this.generationEpoch++;
                for (const dispose of disposers.splice(0))
                    dispose();
            };
        }
        catch (error) {
            for (const dispose of disposers.splice(0))
                dispose();
            throw error;
        }
        this.log.debug('auto.subscribed');
    }
    async runAutomatic(messageIndex, epoch = this.generationEpoch, stillCurrent = () => true) {
        if (this.mutable.busy || !this.mutable.active || !this.mutable.settings.auto.enabled || !stillCurrent())
            return;
        this.mutable.busy = true;
        this.mutable.error = '';
        this.notify();
        const checkWrite = saved => assertGenerationIdle(this.host, epoch !== this.generationEpoch, saved);
        try {
            checkWrite(false);
            const snapshot = await this.host.snapshot();
            checkWrite(false);
            if (!stillCurrent())
                return;
            // The adapter only delivers the verified host chat.length payload.
            const raw = Number.isSafeInteger(messageIndex) && messageIndex === snapshot.messages.length
                ? snapshot.messages[messageIndex - 1] : undefined;
            if (!raw || classifyMessage(raw, messageIndex - 1) !== 'assistant') {
                this.log.debug('auto.skipped', { data: { messageIndex } });
                return;
            }
            this.log.debug('auto.triggered', { data: { messageIndex } });
            const progress = await this.loadProgress();
            await this.host.assertIdentity(snapshot.identity.stableId, snapshot.identity.ref);
            checkWrite(false);
            const plan = await this.buildPlan(snapshot, { mode: 'auto', progress });
            checkWrite(false);
            if (!this.mutable.active || !this.mutable.settings.auto.enabled || !stillCurrent())
                return;
            if (plan.baselineOnly) {
                const result = await this.writeProgress(plan.identity, plan.nextProgress, () => checkWrite(false));
                this.mutable.status = result.localMirror
                    ? '自动清洗本次仅建立基线，未回扫旧历史；从下一条生成开始增量清洗。'
                    : `原聊天已保存本次基线，未回扫旧历史。${PROGRESS_MIRROR_SKIPPED}`;
                this.log.info('auto.baseline_created', { data: { chatAlias: this.host.chatAlias(plan.identity.stableId), messageIndex, trigger: 'generation-end', localMirror: result.localMirror }, sensitive: { chatIdentity: plan.identity } });
                return;
            }
            const hasChanges = plan.changes.length > 0;
            const commitResult = hasChanges ? await commitOperation(this.host, plan, this.log, checkWrite) : null;
            const result = await this.writeProgress(plan.identity, plan.nextProgress, () => checkWrite(hasChanges));
            const cleanup = commitResult?.agentStateCleanup;
            const rolledBack = plan.rollback.assistant || plan.rollback.user;
            if (rolledBack) {
                this.log.warn('auto.watermark_rolled_back', {
                    data: { chatAlias: this.host.chatAlias(plan.identity.stableId), messageIndex, assistant: plan.rollback.assistant, user: plan.rollback.user },
                    sensitive: { chatIdentity: plan.identity },
                });
            }
            const skipped = plan.skippedEmptyIndexes.length
                ? ` 已跳过将变为空的楼层 ${plan.skippedEmptyIndexes.join('、')}（保留原文，需手动预览处理）。` : '';
            this.mutable.status = `自动清洗完成：修改 ${plan.stats.changedMessages} 层，删除 ${plan.stats.removedChars} 个字符，清除 ${plan.stats.removedSwipes} 个其它候选。${agentCleanupNotice(cleanup)}${skipped}${rolledBack ? '检测到楼层删除，已回滚越界清洗断点。' : ''}${plan.warnings.length ? ` 局部警告：${plan.warnings.join('；')}` : ''}`;
            if (!result.localMirror)
                this.mutable.status += ` 原聊天断点已保存，${PROGRESS_MIRROR_SKIPPED}`;
            this.log.info('auto.committed', { data: {
                chatAlias: this.host.chatAlias(plan.identity.stableId), messageIndex, localMirror: result.localMirror, skippedEmptyIndexes: plan.skippedEmptyIndexes,
                agentStateOutcome: cleanup?.outcome ?? 'none', agentStateCandidates: cleanup?.candidateCount ?? 0, agentStatesRemoved: cleanup?.removedCount ?? 0,
                ...plan.stats,
            }, sensitive: { chatIdentity: plan.identity } });
        }
        catch (error) {
            if (error?.code === 'CLEANER_GENERATION_ACTIVE') {
                logCleanerFailure(this.log, 'auto.cancelled', 'cleaner.auto', error);
                this.mutable.status = '自动清洗已跳过：宿主正在生成或已开启新一轮生成，清洗进度未变。';
                return;
            }
            logCleanerFailure(this.log, 'auto.failed', 'cleaner.auto', error);
            this.mutable.error = errorMessage(error);
            this.mutable.status = `自动清洗失败：${errorMessage(error)}`;
        }
        finally {
            this.mutable.busy = false;
            this.notify();
        }
    }
    async runBusy(operation, task) {
        if (this.mutable.busy)
            throw new ToolkitError('BUSY', '聊天清洗正在执行其它操作。');
        this.mutable.busy = true;
        this.mutable.error = '';
        this.notify();
        try {
            return await task();
        }
        catch (error) {
            logCleanerFailure(this.log, 'operation.failed', operation, error);
            this.mutable.error = errorMessage(error);
            throw error;
        }
        finally {
            this.mutable.busy = false;
            this.notify();
        }
    }
}
