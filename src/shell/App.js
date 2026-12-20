import { actionButton, bindScrollFade, h } from '../ui/dom.js';
import { confirmDanger } from '../ui/confirm.js';
import { captureFocus, restoreFocus } from '../ui/focus-keep.js';
import { CAPABILITY_LABELS } from '../kernel/capabilities.js';

function statusText(status, overview = false) {
    if (status === 'enabled')
        return overview ? '已启用' : '';
    if (status === 'unavailable')
        return '启动失败';
    if (status === 'unsupported')
        return overview ? '宿主缺少能力' : '缺少能力';
    return '未启用';
}

function taxonomy(features) {
    const categories = new Map();
    for (const feature of features) {
        const category = categories.get(feature.category.id) ?? {
            id: feature.category.id,
            label: feature.category.label,
            order: feature.category.order,
            features: [],
        };
        category.features.push(feature);
        categories.set(category.id, category);
    }
    return [...categories.values()]
        .sort((a, b) => a.order - b.order)
        .map(category => ({
            ...category,
            features: category.features.sort((a, b) => a.order - b.order),
        }));
}

export class ToolkitApp {
    route;
    renderToken = 0;
    disposeFeature = null;
    updateCategoryFade = null;
    updateFeatureFade = null;
    // 当前功能自己注册的草稿检查函数；为空表示离开无需询问。
    leaveGuard = null;
    // 询问进行中的 Promise：连点 ✕ 或按住 Esc 只会弹出一个对话框。
    leaveRequest = null;

    constructor(target, props) {
        this.target = target;
        this.props = props;
        this.route = props.features.some(feature => feature.id === props.initialRoute)
            ? props.initialRoute
            : 'overview';
    }

    mount() {
        this.sizeButton = actionButton('◇', this.props.cycleSize, { className: 'resize-button', title: '切换尺寸档位', ariaLabel: '切换尺寸档位' });
        this.layoutWarningText = h('span');
        this.layoutWarning = h('div', { className: 'layout-warning callout warning', attrs: { role: 'status', hidden: true } },
            this.layoutWarningText,
            actionButton('重试保存布局', this.props.retryLayoutSave, { className: 'secondary' }),
        );
        this.entryWarningText = h('span');
        this.entryWarningBanner = h('div', { className: 'entry-warning callout warning', attrs: { role: 'status', hidden: true } },
            this.entryWarningText,
            actionButton('知道了', () => this.dismissEntryWarningNotice(), { className: 'secondary' }),
        );
        this.resizeHandle = h('button', {
            type: 'button', className: 'workbench-resize-handle', text: '◢',
            attrs: { 'data-resize-handle': '', 'aria-label': '调整窗口大小' },
            title: '拖动右下角调整窗口大小，或用方向键调整',
        });
        this.resizeBar = h('div', { className: 'workbench-resize-bar', attrs: { hidden: true } }, this.resizeHandle);
        const titlebar = h('header', { className: 'workbench-titlebar', attrs: { 'data-drag-handle': '' } },
            h('div', {}, h('b', { text: 'TT-Toolkit' }), h('span', { className: 'workbench-version', text: this.props.version })),
            h('div', { className: 'title-actions' },
                this.sizeButton,
                actionButton('↺', this.props.resetLayout, { className: 'reset-layout', title: '重置界面布局', ariaLabel: '重置界面布局' }),
                actionButton('×', this.props.close, { className: 'close-button', attrs: { 'aria-label': '关闭工作台' } }),
            ),
        );
        this.categoryNavigation = h('nav', { className: 'category-navigation', attrs: { 'aria-label': '功能大类' } });
        this.featureNavigation = h('nav', { className: 'feature-navigation', attrs: { 'aria-label': '当前大类功能' } });
        this.main = h('main', { attrs: { tabindex: '-1' } });
        this.routeAnnouncement = h('p', { className: 'route-announcement', attrs: { 'aria-live': 'polite', 'aria-atomic': 'true' } });
        this.workbench = h('div', { className: 'workbench' },
            titlebar,
            this.layoutWarning,
            this.entryWarningBanner,
            this.routeAnnouncement,
            h('div', { className: 'workbench-body' },
                this.categoryNavigation,
                this.featureNavigation,
                this.main,
            ),
            this.resizeBar,
        );
        this.target.replaceChildren(this.workbench);
        this.updateCategoryFade = bindScrollFade(this.categoryNavigation);
        this.updateFeatureFade = bindScrollFade(this.featureNavigation);
        this.renderNavigation();
        void this.renderMain();
        this.bindFrameDismiss();
        return this;
    }

    updateLayout({ mobile, fullscreen }) {
        this.resizeBar.hidden = !mobile || fullscreen;
        this.resizeHandle.disabled = !mobile || fullscreen;
        const label = mobile ? (fullscreen ? '切换为悬浮窗口' : '切换为全屏') : '切换尺寸档位';
        this.sizeButton.textContent = mobile ? (fullscreen ? '悬浮' : '全屏') : '◇';
        this.sizeButton.title = label;
        this.sizeButton.setAttribute('aria-label', label);
    }

    setLayoutWarning(message) {
        this.layoutWarningText.textContent = message;
        this.layoutWarning.hidden = !message;
    }

    // 启动入口降级只在本次工作台会话首次显示，可关闭且不随导航重建。
    showEntryWarningNotice(message) {
        if (!message)
            return;
        this.entryWarningText.textContent = message;
        this.entryWarningBanner.hidden = false;
    }

    dismissEntryWarningNotice() {
        this.entryWarningBanner.hidden = true;
    }

    clearEntryWarningNotice() {
        this.entryWarningText.textContent = '';
        this.entryWarningBanner.hidden = true;
    }

    // 是否有功能注册了草稿检查。外壳据此走同步快路径：无草稿时关闭与切换保持同步生效。
    hasLeaveGuard() {
        return typeof this.leaveGuard === 'function';
    }

    // 离开当前功能前的唯一询问入口：关闭工作台与切换功能都走这里。
    // 询问在 iframe 内进行；返回 false 表示用户选择留在当前页面。
    async requestLeave() {
        if (this.leaveRequest)
            return this.leaveRequest;
        const guard = this.leaveGuard;
        if (!guard)
            return true;
        this.leaveRequest = (async () => {
            try {
                return await guard() === true;
            }
            catch {
                // 守卫自身异常时不能把用户锁死在工作台里：改用一次明确的兜底确认。
                return confirmDanger(this.target.ownerDocument, {
                    title: '未保存状态无法确认',
                    message: '检查未保存修改时出错。继续离开可能丢弃当前改动。',
                    confirmLabel: '仍然离开',
                });
            }
            finally {
                this.leaveRequest = null;
            }
        })();
        return this.leaveRequest;
    }

    // 窗口四周露出遮罩:点击工作台外或按 Esc 关闭;确认框打开时 Esc 交给 dialog。
    bindFrameDismiss() {
        const doc = this.target.ownerDocument;
        this.onKeyDown = event => {
            // Esc 在组合期间用于取消输入法候选；部分实现仅报告键码 229。
            if (event.key !== 'Escape' || event.isComposing || event.keyCode === 229 || doc.querySelector('dialog[open]'))
                return;
            this.props.close();
        };
        // 固定定位的工作台不撑开挂载点；露出的遮罩通常命中 iframe 的 body。
        this.onClickOutside = event => {
            if (event.target?.nodeType !== 1 || this.workbench.contains(event.target) || doc.querySelector('dialog[open]'))
                return;
            this.props.close();
        };
        // 工作台是模态层：Tab 到首尾时在窗口内循环，不离开 iframe。
        this.onTabKeyDown = event => {
            if (event.key !== 'Tab' || event.isComposing || event.keyCode === 229)
                return;
            const focusables = [...this.workbench.querySelectorAll(
                'button:not([disabled]), [href], input:not([disabled]), select:not([disabled]), textarea:not([disabled]), [tabindex]:not([tabindex="-1"])',
            )].filter(node => !node.hidden && !node.closest('[hidden]') && node.getAttribute('aria-hidden') !== 'true');
            if (focusables.length === 0) {
                event.preventDefault();
                this.main.focus({ preventScroll: true });
                return;
            }
            const index = focusables.indexOf(doc.activeElement);
            if (index < 0) {
                event.preventDefault();
                focusables[event.shiftKey ? focusables.length - 1 : 0].focus({ preventScroll: true });
                return;
            }
            if (!event.shiftKey && index === focusables.length - 1) {
                event.preventDefault();
                focusables[0].focus({ preventScroll: true });
            }
            else if (event.shiftKey && index === 0) {
                event.preventDefault();
                focusables[focusables.length - 1].focus({ preventScroll: true });
            }
        };
        doc.addEventListener('keydown', this.onKeyDown);
        doc.addEventListener('keydown', this.onTabKeyDown);
        doc.addEventListener('click', this.onClickOutside, true);
    }

    async navigate(route) {
        // 同一路由不重复询问与重绘。
        if (route === this.route)
            return;
        // 被用户拒绝时保持当前路由与 DOM 原样，草稿不被丢弃。
        if (!await this.requestLeave())
            return;
        const focusContent = this.main.contains(this.target.ownerDocument.activeElement);
        this.leaveGuard = null;
        this.route = route;
        this.renderNavigation();
        const persistRoute = this.saveRoute(route);
        const rendering = this.renderMain();
        // 总览卡片随内容移除；两级导航则保留在原层级，继续用 Tab 浏览。
        if (focusContent)
            this.main.focus({ preventScroll: true });
        const label = this.main.getAttribute('aria-label');
        this.routeAnnouncement.textContent = !focusContent && label ? `已打开：${label}` : '';
        await rendering;
        await persistRoute;
    }

    // 最近路由只是恢复信息：写入失败保留可见提示，不让导航产生未捕获拒绝。
    async saveRoute(route) {
        try {
            await this.props.setRoute(route);
        }
        catch (error) {
            this.props.log?.warn?.('navigation.route_save_failed', { data: {
                operation: 'app.navigate', phase: 'persist-route', sourceLocation: 'src/shell/App.js',
                reasonCode: 'ROUTE_SETTINGS_SAVE_FAILED', field: 'shell-settings-v1', expected: 'successful-json-write',
                actualType: error instanceof Error ? 'Error' : typeof error,
                result: 'route_applied_not_saved', recoveryAction: 'retry_layout_save', route,
            } });
            this.setLayoutWarning('最近路由未能保存，重启后可能回到上次打开的功能。');
        }
    }
    renderNavigation() {
        const categoryFocus = captureFocus(this.categoryNavigation);
        const featureFocus = captureFocus(this.featureNavigation);
        const categories = taxonomy(this.props.features);
        const activeFeature = this.props.features.find(feature => feature.id === this.route);
        const activeCategory = activeFeature
            ? categories.find(category => category.id === activeFeature.category.id)
            : null;
        this.workbench.classList.toggle('has-feature-navigation', Boolean(activeCategory));
        this.workbench.classList.toggle('has-single-feature', activeCategory?.features.length === 1);

        const overview = actionButton('总览', () => { void this.navigate('overview'); }, {
            className: this.route === 'overview' ? 'overview-link active' : 'overview-link',
            dataset: { route: 'overview', control: 'overview' },
            attrs: this.route === 'overview' ? { 'aria-current': 'page' } : {},
        });
        const categoryButtons = categories.map(category => {
            const active = activeCategory?.id === category.id;
            return actionButton(category.label, () => {
                if (!active)
                    void this.navigate(category.features[0].id);
            }, {
                className: active ? 'active' : '',
                dataset: { categoryId: category.id, control: `category:${category.id}` },
                attrs: active ? { 'aria-current': 'page' } : {},
            });
        });
        this.categoryNavigation.replaceChildren(overview, ...categoryButtons);

        const featureButtons = (activeCategory?.features ?? []).map(feature => {
            const active = this.route === feature.id;
            const button = actionButton('', () => { void this.navigate(feature.id); }, {
                className: active ? 'active' : '',
                dataset: { featureId: feature.id, control: feature.id },
                attrs: active ? { 'aria-current': 'page' } : {},
            });
            const status = this.featureStatus(feature);
            button.replaceChildren(
                h('span', { text: `${feature.icon} ${feature.label}` }),
                ...(status === 'enabled' ? [] : [h('i', { text: statusText(status) })]),
            );
            return button;
        });
        this.featureNavigation.hidden = !activeCategory;
        this.featureNavigation.replaceChildren(
            ...(activeCategory ? [h('h2', { text: '功能' })] : []),
            ...featureButtons,
        );
        restoreFocus(this.categoryNavigation, categoryFocus);
        if (featureFocus && !restoreFocus(this.featureNavigation, featureFocus)) {
            restoreFocus(this.categoryNavigation, {
                key: activeCategory ? `category:${activeCategory.id}` : 'overview',
            });
        }
        this.updateCategoryFade?.();
        this.updateFeatureFade?.();
    }

    async renderMain() {
        const token = ++this.renderToken;
        // 守卫属于“当前已挂载的功能”，换页时先清除，避免上一个功能的旧检查被复用。
        this.leaveGuard = null;
        this.disposeFeature?.();
        this.disposeFeature = null;
        if (this.route === 'overview') {
            this.main.setAttribute('aria-label', '工具总览');
            const categorySections = taxonomy(this.props.features).map(category => h('section', { className: 'overview-category' },
                h('h2', { text: category.label }),
                h('div', { className: 'feature-cards' }, category.features.map(feature => {
                    const card = actionButton('', () => { void this.navigate(feature.id); }, {
                        dataset: { overviewFeatureId: feature.id },
                    });
                    card.append(
                        h('span', { className: 'card-icon', text: feature.icon }),
                        h('b', { text: feature.label }),
                        h('small', { text: feature.description }),
                        h('i', { text: statusText(this.featureStatus(feature), true) }),
                    );
                    return card;
                })),
            ));
            this.main.replaceChildren(h('section', { className: 'overview' },
                h('p', { className: 'eyebrow', text: 'TAURITAVERN EXCLUSIVE' }),
                h('h1', { text: '工具总览' }),
                h('p', { text: '按数据类型管理独立的 TauriTavern 优化功能。' }),
                ...categorySections,
            ));
            return;
        }
        const feature = this.props.features.find(item => item.id === this.route);
        if (!feature) {
            this.main.removeAttribute('aria-label');
            this.main.replaceChildren();
            return;
        }
        this.main.setAttribute('aria-label', feature.label);
        this.main.replaceChildren(h('div', { className: 'callout', text: '正在加载功能……' }));
        try {
            const dispose = await feature.mount(this.main, {
                enabled: Boolean(this.props.enabled[feature.id]),
                closeWorkbench: this.props.close,
                entrySettings: this.props.entrySettings,
                themeSettings: this.props.themeSettings,
                // 功能页据此注册自己的草稿检查；晚于本次渲染的注册直接丢弃。
                setLeaveGuard: guard => {
                    if (token === this.renderToken)
                        this.leaveGuard = typeof guard === 'function' ? guard : null;
                },
                setEnabled: async value => {
                    await this.props.setFeatureEnabled(feature.id, value);
                    this.renderNavigation();
                },
            });
            if (token !== this.renderToken) {
                dispose?.();
                return;
            }
            this.disposeFeature = dispose ?? null;
            this.showRuntimeUnavailable(feature, token);
        }
        catch (error) {
            if (token === this.renderToken) {
                this.main.replaceChildren(h('div', { className: 'callout danger', text: '功能加载失败，请关闭工作台后重试。' }));
                this.props.log?.warn?.('navigation.feature_mount_failed', { data: {
                    operation: 'app.renderMain', phase: 'mount-feature', sourceLocation: 'src/shell/App.js',
                    reasonCode: 'NAVIGATION_FEATURE_MOUNT_FAILED', featureId: feature.id,
                    expected: 'mount-resolves', kind: error instanceof Error ? error.name : typeof error,
                    result: 'page_unavailable', recoveryAction: 'reopen_workbench_or_retry',
                } });
            }
        }
    }

    featureStatus(feature) {
        if (!this.props.enabled[feature.id])
            return 'disabled';
        const unavailable = this.props.runtimeUnavailable?.[feature.id];
        if (!unavailable)
            return 'enabled';
        return unavailable?.reason === 'capability' ? 'unsupported' : 'unavailable';
    }

    // 启动激活发生在首屏挂载之后，完成后按最新运行状态重绘当前页与导航。
    async refreshFeatureStatus() {
        this.renderNavigation();
        await this.renderMain();
    }

    // 偏好仍为启用但本次启动失败：保留启用选择，给可重试的恢复入口。
    showRuntimeUnavailable(feature, token) {
        const status = this.featureStatus(feature);
        if (status === 'unsupported') {
            const raw = this.props.runtimeUnavailable?.[feature.id]?.capabilities;
            const labels = Array.isArray(raw) ? raw.map(id => CAPABILITY_LABELS[id] ?? id).join('、') : '';
            const note = h('p', { text: `当前宿主缺少此功能所需的能力${labels ? `（${labels}）` : ''}，此功能已停用，其它功能不受影响。请升级或更换 TauriTavern 构建后重载。` });
            this.main.prepend(h('div', { className: 'callout warning feature-unavailable-banner', attrs: { role: 'status' } }, note));
            return;
        }
        if (status !== 'unavailable' || typeof this.props.retryFeatureActivation !== 'function')
            return;
        const note = h('p', { text: '此功能本次启动未成功，已保留你的启用选择。' });
        const retry = actionButton('重试启用', async () => {
            retry.disabled = true;
            const restored = await this.props.retryFeatureActivation(feature.id);
            if (token !== this.renderToken)
                return;
            if (restored) {
                this.renderNavigation();
                banner.remove();
            }
            else {
                retry.disabled = false;
                note.textContent = '仍未成功启用，已保留启用选择，可稍后重试；详情见“设置 / 日志”。';
            }
        }, { className: 'secondary' });
        const banner = h('div', { className: 'callout warning feature-unavailable-banner', attrs: { role: 'status' } }, note, retry);
        this.main.prepend(banner);
    }

    unmount() {
        this.renderToken += 1;
        this.leaveGuard = null;
        this.leaveRequest = null;
        this.disposeFeature?.();
        const doc = this.target.ownerDocument;
        doc.removeEventListener('keydown', this.onKeyDown);
        doc.removeEventListener('keydown', this.onTabKeyDown);
        doc.removeEventListener('click', this.onClickOutside, true);
        this.target.replaceChildren();
    }
}
