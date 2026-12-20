import { actionButton, callout, featureHeader, h } from '../../ui/dom.js';
import { captureFocus, restoreFocus } from '../../ui/focus-keep.js';
import { createActionRunner } from '../../ui/run-action.js';
import { unsavedChangesGuard } from '../../ui/leave-guard.js';
import { confirmDanger } from '../../ui/confirm.js';
import { retargetPresetApiUrl } from '../../kernel/llm-presets.js';

const PROBE_FORMAT_LABELS = {
    strict: '严格 JSON schema',
    json_object: 'JSON object',
    plain: '纯文本 JSON 提取',
};

function input(value, onInput, options = {}) {
    const element = h('input', { value, ...options });
    element.addEventListener('input', () => onInput(element.value));
    element.addEventListener('compositionend', () => onInput(element.value));
    return element;
}

export function mountModelSettingsPage(target, props) {
    const runtime = props.runtime;
    const view = {
        draft: structuredClone(runtime.state.settings),
        revealed: new Set(),
        modelOptions: new Map(),
        loadingModels: new Set(),
        testingConnections: new Set(),
        probing: new Set(),
        statuses: new Map(),
        notice: '',
        noticeKind: '',
        confirmingReset: false,
    };
    let disposed = false;
    let pendingFocus = null;
    let composing = false;
    let pendingRender = false;
    let saveStateNode = null;
    const requestRender = () => {
        if (composing) {
            pendingRender = true;
            return;
        }
        render();
    };
    const isDirty = () => JSON.stringify(view.draft) !== JSON.stringify(runtime.state.settings);

    function setStatus(id, text, kind = '') {
        if (!text)
            view.statuses.delete(id);
        else
            view.statuses.set(id, { text, kind });
    }

    function updateSaveState() {
        if (!saveStateNode)
            return;
        const dirty = isDirty();
        const text = dirty ? '有未保存的更改' : (runtime.state.status || '');
        saveStateNode.textContent = text;
        saveStateNode.className = `model-save-state${dirty ? ' dirty' : ''}`;
        saveStateNode.hidden = !text;
    }

    // 预设（含访问密钥）只在点“保存模型预设”时落盘；密钥不会被插件保存副本，丢了无法恢复。
    props.setLeaveGuard?.(unsavedChangesGuard(target.ownerDocument, {
        isDirty,
        title: '有未保存的模型预设',
        message: '预设、地址、模型名或访问密钥的改动尚未保存，继续离开不会写入。已保存的预设不受影响。',
    }));

    const run = createActionRunner({
        notice: {
            clear: () => {
                view.notice = '';
                view.noticeKind = '';
            },
            show: (message, kind) => {
                view.notice = message;
                view.noticeKind = kind;
            },
        },
        clearOnSuccess: true,
        render: () => render(),
    });

    function addPreset() {
        const id = crypto.randomUUID();
        view.draft.presets.push({ id, name: '新模型预设', protocol: 'openai', apiUrl: '', model: '', apiKey: '' });
        view.draft.activePresetId ??= id;
        render();
    }

    function removePreset(id) {
        view.draft.presets = view.draft.presets.filter(item => item.id !== id);
        if (view.draft.activePresetId === id)
            view.draft.activePresetId = view.draft.presets[0]?.id ?? null;
        view.revealed.delete(id);
        view.modelOptions.delete(id);
        view.loadingModels.delete(id);
        view.testingConnections.delete(id);
        view.probing.delete(id);
        view.statuses.delete(id);
        render();
    }

    async function confirmDelete(preset) {
        const name = preset.name.trim() || '未命名预设';
        const confirmed = await confirmDanger(target.ownerDocument, {
            title: '删除模型预设？',
            message: `将从草稿移除“${name}”；保存模型预设后才会从存储删除，保存后无法撤销。访问密钥没有副本，请先确认已自行抄录。`,
            confirmLabel: '删除预设',
        });
        if (confirmed && !disposed)
            removePreset(preset.id);
    }

    async function loadModels(preset) {
        view.loadingModels.add(preset.id);
        setStatus(preset.id, '');
        render();
        try {
            runtime.protectDraft(view.draft);
            const models = await runtime.fetchModels(structuredClone(preset));
            view.modelOptions.set(preset.id, models);
            setStatus(preset.id, models.length
                ? `已从服务端获取 ${models.length} 个模型名称。`
                : '服务端返回了空模型列表。');
        }
        catch (error) {
            setStatus(preset.id, error instanceof Error ? error.message : String(error), 'danger');
        }
        finally {
            view.loadingModels.delete(preset.id);
            requestRender();
        }
    }

    async function testConnection(preset) {
        view.testingConnections.add(preset.id);
        setStatus(preset.id, '');
        render();
        try {
            runtime.protectDraft(view.draft);
            const result = await runtime.testConnection(structuredClone(preset));
            setStatus(preset.id, `连接成功；服务端返回 ${result.modelCount} 个模型。`);
        }
        catch (error) {
            setStatus(preset.id, error instanceof Error ? error.message : String(error), 'danger');
        }
        finally {
            view.testingConnections.delete(preset.id);
            requestRender();
        }
    }

    async function probeCapability(preset) {
        const confirmed = await confirmDanger(target.ownerDocument, {
            title: '检测 JSON 输出能力？',
            message: '将向该预设的模型服务发送最多 3 次生成请求，可能产生费用或触发限流；仅在需要确认结构化输出能力时使用。',
            confirmLabel: '开始检测',
        });
        if (!confirmed || disposed)
            return;
        view.probing.add(preset.id);
        setStatus(preset.id, '');
        render();
        try {
            if (typeof runtime.probeCapability !== 'function')
                throw new Error('当前运行环境不支持 JSON 能力检测。');
            runtime.protectDraft(view.draft);
            const format = await runtime.probeCapability(structuredClone(preset));
            setStatus(preset.id, format
                ? `已检测 JSON 输出能力：${PROBE_FORMAT_LABELS[format] ?? format}。`
                : '未能确认 JSON 输出能力；模型任务会在首次调用时按需降级。', format ? '' : 'warning');
        }
        catch (error) {
            setStatus(preset.id, error instanceof Error ? error.message : String(error), 'danger');
        }
        finally {
            view.probing.delete(preset.id);
            requestRender();
        }
    }

    function renderPreset(preset, index) {
        const models = view.modelOptions.get(preset.id) ?? [];
        const modelListId = `ttk-model-list-${preset.id}`;
        const probing = view.probing.has(preset.id);
        const checking = view.loadingModels.has(preset.id) || view.testingConnections.has(preset.id) || probing;
        const keyPrefix = `preset-${preset.id}`;
        const status = view.statuses.get(preset.id);
        const issues = (runtime.state.issues ?? []).filter(issue => issue.presetIndex === index);
        const issueFor = field => issues.find(issue => issue.field === field);
        const fieldError = field => {
            const issue = issueFor(field);
            return issue ? h('span', { className: 'model-field-error', attrs: { role: 'alert' }, text: issue.message }) : null;
        };
        const invalid = field => issueFor(field) ? { 'aria-invalid': 'true' } : {};
        const unplacedIssues = issues.filter(issue => !['name', 'protocol', 'apiUrl', 'model', 'apiKey'].includes(issue.field));
        const active = h('input', {
            type: 'radio',
            name: 'active-llm-preset',
            checked: view.draft.activePresetId === preset.id,
            dataset: { control: `${keyPrefix}-active` },
        });
        active.addEventListener('change', () => {
            view.draft.activePresetId = preset.id;
            updateSaveState();
        });
        const protocol = h('select', {
            disabled: checking || runtime.state.busy,
            dataset: { control: `${keyPrefix}-protocol` },
            attrs: { 'aria-label': '服务协议', ...invalid('protocol') },
        },
        h('option', { value: 'openai', text: 'OpenAI-compatible（文本生成）' }),
        h('option', { value: 'systemone', text: 'System One / Jev（概率决策）' }),
        );
        protocol.value = preset.protocol ?? 'openai';
        protocol.addEventListener('change', () => {
            const nextProtocol = protocol.value;
            const previous = preset.protocol ?? 'openai';
            if (previous !== nextProtocol)
                preset.apiUrl = retargetPresetApiUrl(preset.apiUrl, nextProtocol);
            preset.protocol = nextProtocol;
            view.modelOptions.delete(preset.id);
            setStatus(preset.id, '');
            render();
        });
        const key = input(preset.apiKey, value => { preset.apiKey = value; updateSaveState(); }, {
            type: view.revealed.has(preset.id) ? 'text' : 'password',
            autocomplete: 'new-password',
            spellcheck: false,
            placeholder: 'API Key（本地无鉴权服务可留空）',
            dataset: { control: `${keyPrefix}-key` },
            attrs: invalid('apiKey'),
        });
        return h('section', { className: 'model-preset-card' },
            h('div', { className: 'model-preset-heading' },
                h('label', {}, active, h('strong', { text: '设为当前预设' })),
                actionButton('删除', () => { void confirmDelete(preset); }, { className: 'secondary', dataset: { control: `${keyPrefix}-delete` }, disabled: runtime.state.busy }),
            ),
            unplacedIssues.length ? h('div', { className: 'model-preset-issues', attrs: { role: 'alert' } },
                unplacedIssues.map(issue => h('p', { className: 'model-field-error', text: issue.message }))) : null,
            h('label', {}, h('span', { text: '预设名称' }), input(preset.name, value => { preset.name = value; updateSaveState(); }, {
                placeholder: '例如：本地模型',
                dataset: { control: `${keyPrefix}-name` },
                attrs: invalid('name'),
            }), fieldError('name')),
            h('label', {}, h('span', { text: '服务协议' }), protocol, fieldError('protocol')),
            h('label', {}, h('span', { text: 'API URL' }), input(preset.apiUrl, value => { preset.apiUrl = value; updateSaveState(); }, {
                placeholder: preset.protocol === 'systemone' ? 'https://example.invalid/v1/systemone' : 'https://example.invalid/v1',
                spellcheck: false,
                dataset: { control: `${keyPrefix}-url` },
                attrs: invalid('apiUrl'),
            }), fieldError('apiUrl')),
            preset.protocol === 'systemone' ? h('p', { className: 'model-protocol-note', text: '直连 System One：填写基础 URL 或完整 /systemone；服务需允许跨域。测试连接仅获取模型列表，不发送付费判断，也不后台探测 JSON 能力。' }) : h('p', { className: 'model-protocol-note', text: 'OpenAI-compatible：保存或修改预设不会自动发起生成请求；仅在你手动确认“检测 JSON 能力”时最多发送 3 次探测请求，可能产生费用。' }),
            h('label', {}, h('span', { text: '模型' }), h('div', { className: 'model-control' },
                input(preset.model, value => { preset.model = value; updateSaveState(); }, {
                    placeholder: 'model-name',
                    spellcheck: false,
                    dataset: { control: `${keyPrefix}-model` },
                    attrs: { list: modelListId, ...invalid('model') },
                }),
                actionButton(view.loadingModels.has(preset.id) ? '获取中…' : '获取模型', () => { void loadModels(preset); }, {
                    className: 'secondary',
                    dataset: { control: `${keyPrefix}-fetch` },
                    disabled: checking || runtime.state.busy,
                }),
                actionButton(view.testingConnections.has(preset.id) ? '检测中…' : '测试连接', () => { void testConnection(preset); }, {
                    className: 'secondary',
                    dataset: { control: `${keyPrefix}-test` },
                    disabled: checking || runtime.state.busy,
                }),
                h('datalist', { id: modelListId }, models.map(model => h('option', { value: model }))),
            ), fieldError('model')),
            h('label', {}, h('span', { text: '访问密钥' }), h('div', { className: 'key-control' },
                key,
                actionButton(view.revealed.has(preset.id) ? '隐藏' : '显示', () => {
                    if (view.revealed.has(preset.id)) view.revealed.delete(preset.id);
                    else view.revealed.add(preset.id);
                    render();
                }, { className: 'secondary', dataset: { control: `${keyPrefix}-reveal` } }),
            ), fieldError('apiKey')),
            preset.protocol === 'systemone' ? null : h('div', { className: 'model-probe-row' },
                actionButton(probing ? '检测中…' : '检测 JSON 能力', () => { void probeCapability(preset); }, {
                    className: 'secondary',
                    dataset: { control: `${keyPrefix}-probe` },
                    disabled: checking || runtime.state.busy,
                }),
            ),
            h('div', {
                className: 'model-preset-status',
                attrs: { role: status?.kind === 'danger' ? 'alert' : 'status', 'aria-live': status?.kind === 'danger' ? 'assertive' : 'polite' },
            }, status ? callout(status.text, status.kind) : null),
        );
    }

    function render() {
        if (disposed)
            return;
        const captured = captureFocus(target);
        if (captured)
            pendingFocus = captured;
        const canRestore = captured || target.ownerDocument.activeElement === target.ownerDocument.body;
        const focusSnapshot = canRestore ? pendingFocus : null;
        const pageScroll = target.parentElement?.scrollTop;
        const root = h('section', { className: 'feature-page' },
            featureHeader({
                eyebrow: '设置',
                title: '模型服务',
                description: '管理 OpenAI-compatible 文本生成与 System One / Jev 概率决策预设。',
            }),
            callout('API URL、模型和访问密钥作为一组预设保存在 tt-toolkit 扩展存储中。密钥不会写入日志或导出；界面默认遮蔽。', 'warning'),
        );
        if (runtime.state.error && !runtime.state.loaded)
            root.append(callout(runtime.state.error, 'danger'));
        if (view.notice && !(runtime.state.issues?.length))
            root.append(callout(view.notice, view.noticeKind));
        const { busy, loaded, damaged } = runtime.state;
        const canEdit = loaded && !busy;
        const canReset = (loaded || damaged) && !busy;
        saveStateNode = h('span', { className: 'model-save-state', attrs: { role: 'status', 'aria-live': 'polite' } });
        updateSaveState();
        root.append(h('div', { className: 'actions model-settings-actions' },
            !loaded ? actionButton(busy ? '处理中…' : '重新加载', () => {
                view.confirmingReset = false;
                void runtime.load();
            }, { className: 'secondary', dataset: { control: 'reload-presets' }, disabled: busy }) : null,
            actionButton('添加预设', addPreset, { className: 'secondary', dataset: { control: 'add-preset' }, disabled: !canEdit }),
            actionButton('保存模型预设', () => {
                void run(async () => {
                    runtime.protectDraft(view.draft);
                    await runtime.save(structuredClone(view.draft));
                    view.draft = structuredClone(runtime.state.settings);
                });
            }, { className: 'primary', dataset: { control: 'save-presets' }, disabled: !canEdit }),
            actionButton(damaged ? '重置损坏的模型预设' : '重置模型预设', () => {
                view.confirmingReset = true;
                render();
            }, { className: 'secondary', dataset: { control: 'reset-presets' }, disabled: !canReset }),
            saveStateNode,
        ));
        if (view.confirmingReset) {
            root.append(callout('重置将清除所有模型预设及访问密钥，不影响聊天或其它设置。插件不保留备份，也不导出访问密钥，无法撤销；需要保留时请先逐项抄录预设的名称、协议、API URL、模型名与访问密钥。', 'warning'));
            root.append(h('div', { className: 'actions' },
                actionButton('确认清除模型预设', () => {
                    void run(async () => {
                        await runtime.reset();
                        view.draft = structuredClone(runtime.state.settings);
                        view.modelOptions.clear();
                        view.revealed.clear();
                        view.statuses.clear();
                        view.probing.clear();
                        view.confirmingReset = false;
                    });
                }, { className: 'primary', dataset: { control: 'confirm-reset' }, disabled: !canReset }),
                actionButton('取消重置', () => { view.confirmingReset = false; render(); }, { className: 'secondary', dataset: { control: 'cancel-reset' }, disabled: runtime.state.busy }),
            ));
        }
        if (loaded) {
            root.append(h('div', { className: 'model-presets' }, view.draft.presets.map((preset, index) => renderPreset(preset, index))));
            if (!view.draft.presets.length)
                root.append(callout('尚无模型预设。添加并保存匹配功能协议的预设后即可使用模型服务。'));
        }
        target.replaceChildren(root);
        if (restoreFocus(target, focusSnapshot))
            pendingFocus = null;
        if (pageScroll !== undefined)
            target.parentElement.scrollTop = pageScroll;
    }

    const onCompositionStart = () => { composing = true; };
    const onCompositionEnd = () => {
        composing = false;
        if (pendingRender) {
            pendingRender = false;
            render();
        }
    };
    target.addEventListener('compositionstart', onCompositionStart);
    target.addEventListener('compositionend', onCompositionEnd);

    const unsubscribe = runtime.subscribe(() => {
        if (!runtime.state.busy && runtime.state.loaded && !runtime.state.error)
            view.draft = structuredClone(runtime.state.settings);
        requestRender();
    });
    render();
    void runtime.load();
    return () => {
        disposed = true;
        target.removeEventListener('compositionstart', onCompositionStart);
        target.removeEventListener('compositionend', onCompositionEnd);
        unsubscribe();
        target.replaceChildren();
    };
}
