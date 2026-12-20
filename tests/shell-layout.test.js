import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { defaultShellSettings, parseShellSettings } from '../src/kernel/settings.js';
import { resolveFeatures } from '../src/kernel/features.js';

let ShellController;
let shell;
let saved;
let host;
let log;
const cssLoading = window.happyDOM.settings.disableCSSFileLoading;
const loadingSuccess = window.happyDOM.settings.handleDisabledFileLoadingAsSuccess;

beforeEach(async () => {
    window.happyDOM.settings.disableCSSFileLoading = true;
    window.happyDOM.settings.handleDisabledFileLoadingAsSuccess = true;
    vi.stubGlobal('matchMedia', () => ({ matches: true }));
    vi.resetModules();
    ({ ShellController } = await import('../src/shell/controller.js'));
    saved = defaultShellSettings();
    host = {
        globalGet: vi.fn(async () => structuredClone(saved)),
        globalSet: vi.fn(async (_key, value) => { saved = structuredClone(value); }),
    };
    log = { info: vi.fn(), debug: vi.fn(), warn: vi.fn(), error: vi.fn() };
});
afterEach(() => {
    shell?.dispose();
    shell = null;
    vi.unstubAllGlobals();
    window.happyDOM.settings.disableCSSFileLoading = cssLoading;
    window.happyDOM.settings.handleDisabledFileLoadingAsSuccess = loadingSuccess;
});

async function start(features = []) {
    shell = new ShellController(host, features, { scoped: () => log });
    await shell.initialize();
    shell.openWorkbench();
    return document.getElementById('tt-toolkit-frame').contentDocument;
}
function button(doc, label) {
    return [...doc.querySelectorAll('button')].find(node => node.getAttribute('aria-label') === label || node.textContent === label);
}

describe('mobile workspace settings', () => {
    it('upgrades known old settings without borrowing desktop coordinates and round-trips independent layouts', () => {
        const old = defaultShellSettings();
        delete old.workspace.mobile;
        old.workspace.position = { x: 400, y: 200 };
        const next = parseShellSettings(old);
        expect(next.workspace.mobile).toEqual({ mode: 'fullscreen', position: null, size: null });
        next.workspace.mobile = { mode: 'floating', position: { x: 20, y: 80 }, size: { width: 280, height: 480 } };
        expect(parseShellSettings(JSON.parse(JSON.stringify(next))).workspace).toEqual(next.workspace);
    });
    it('upgrades the released layout without size, but rejects present invalid sizes', () => {
        const settings = defaultShellSettings();
        delete settings.workspace.mobile.size;
        expect(parseShellSettings(settings).workspace.mobile.size).toBeNull();
        for (const size of [undefined, [], {}, { width: 0, height: 480 }, { width: 260, height: Infinity }, { width: '260', height: 480 }, { width: 260, height: 480, extra: true }]) {
            settings.workspace.mobile.size = size;
            expect(() => parseShellSettings(settings)).toThrow('尺寸');
        }
    });
    it('reports an unknown mode but rejects damaged mobile layout structures and coordinates', () => {
        const settings = defaultShellSettings();
        settings.workspace.mobile.mode = 'unknown';
        const issues = [];
        expect(parseShellSettings(settings, issue => issues.push(issue)).workspace.mobile.mode).toBe('fullscreen');
        expect(issues).toEqual([{ field: 'workspace.mobile.mode', expected: 'fullscreen|floating', actualType: 'string', fallback: 'fullscreen' }]);
        for (const mobile of [null, undefined, [], {}, { mode: 'floating', position: { x: Infinity, y: 2 } }]) {
            settings.workspace.mobile = mobile;
            expect(() => parseShellSettings(settings)).toThrow();
        }
    });
});

describe('mobile workspace behavior (geometry verified separately in Chromium)', () => {
    it('remembers mode across restart, retains the floating position through fullscreen, and leaves desktop settings intact', async () => {
        saved.workspace.position = { x: 400, y: 200 };
        saved.workspace.mobile.position = { x: 20, y: 80 };
        saved.workspace.mobile.size = { width: 280, height: 480 };
        const doc = await start();
        button(doc, '切换为悬浮窗口').click();
        await vi.waitFor(() => expect(saved.workspace.mobile.mode).toBe('floating'));
        expect(saved.workspace.position).toEqual({ x: 400, y: 200 });
        expect(saved.workspace.size).toBe('standard');
        button(doc, '切换为全屏').click();
        await vi.waitFor(() => expect(saved.workspace.mobile.mode).toBe('fullscreen'));
        expect(saved.workspace.mobile.position).toEqual({ x: 20, y: 80 });
        expect(saved.workspace.mobile.size).toEqual({ width: 280, height: 480 });
        button(doc, '切换为悬浮窗口').click();
        await vi.waitFor(() => expect(saved.workspace.mobile.mode).toBe('floating'));
        shell.dispose();
        const restarted = await start();
        expect(button(restarted, '切换为全屏')).toBeDefined();
        expect([...restarted.querySelectorAll('button')].filter(node => node.getAttribute('aria-label') === '关闭工作台' || node.textContent === '关闭工作台')).toHaveLength(1);
        button(restarted, '关闭工作台').click();
        expect(document.getElementById('tt-toolkit-overlay').style.display).toBe('none');
        shell.openWorkbench();
        expect(button(restarted, '切换为全屏')).toBeDefined();
    });
    it('shows a recoverable save failure without leaking error details and lets the user retry', async () => {
        const doc = await start();
        host.globalSet.mockRejectedValueOnce(new Error('private storage detail'));
        button(doc, '切换为悬浮窗口').click();
        const status = doc.querySelector('[role="status"]');
        await vi.waitFor(() => expect(status.hidden).toBe(false));
        expect(status.textContent).toContain('重启后可能恢复旧布局');
        expect(saved.workspace.mobile.mode).toBe('fullscreen');
        expect(log.warn).toHaveBeenCalledWith('layout.save_failed', { data: expect.objectContaining({ reasonCode: 'LAYOUT_SETTINGS_SAVE_FAILED', result: 'layout_applied_not_saved', recoveryAction: 'retry_layout_save' }) });
        expect(JSON.stringify(log.warn.mock.calls)).not.toContain('private storage detail');
        button(doc, '重试保存布局').click();
        await vi.waitFor(() => expect(status.hidden).toBe(true));
        expect(saved.workspace.mobile.mode).toBe('floating');
    });
});

describe('workbench navigation', () => {
    const chat = { id: 'chat-data', label: '聊天数据', order: 10 };
    const settings = { id: 'settings', label: '设置', order: 20 };
    function feature(id, label, order, category, guard) {
        return {
            id, label, order, category, icon: '○',
            mount: (target, { setLeaveGuard }) => {
                const title = target.ownerDocument.createElement('h2');
                title.textContent = label;
                target.replaceChildren(title);
                if (guard)
                    setLeaveGuard(guard);
            },
        };
    }

    it('preserves keyboard focus in both navigation levels and announces the new page', async () => {
        const doc = await start([
            feature('chat-cleaner', '聊天清洗', 10, chat),
            feature('chat-viewer', '聊天查看', 20, chat),
        ]);
        const category = () => doc.querySelector('[data-category-id="chat-data"]');
        const second = () => doc.querySelector('[data-feature-id="chat-viewer"]');
        category().focus();
        category().click();
        await vi.waitFor(() => expect(doc.querySelector('main h2')?.textContent).toBe('聊天清洗'));
        expect(doc.activeElement).toBe(category());
        expect(category().getAttribute('aria-current')).toBe('page');
        expect(doc.querySelector('[aria-live="polite"]').textContent).toContain('聊天清洗');

        second().focus();
        second().click();
        await vi.waitFor(() => expect(doc.querySelector('main h2')?.textContent).toBe('聊天查看'));
        expect(doc.activeElement).toBe(second());
        expect(second().getAttribute('aria-current')).toBe('page');
        expect(doc.querySelector('[aria-live="polite"]').textContent).toContain('聊天查看');
    });

    it('keeps the current feature and draft when reselecting its category, but guards real navigation', async () => {
        saved.lastRoute = 'chat-viewer';
        const guard = vi.fn(async () => false);
        const doc = await start([
            feature('chat-cleaner', '聊天清洗', 10, chat),
            feature('chat-viewer', '聊天查看', 20, chat, guard),
            feature('toolkit-settings', '界面与入口', 10, settings),
        ]);
        host.globalSet.mockClear();
        const title = doc.querySelector('main h2');
        const category = doc.querySelector('[data-category-id="chat-data"]');
        category.focus();
        category.click();
        await Promise.resolve();
        expect(guard).not.toHaveBeenCalled();
        expect(doc.activeElement).toBe(category);
        expect(doc.querySelector('main h2')).toBe(title);
        expect(host.globalSet).not.toHaveBeenCalled();

        const other = doc.querySelector('[data-category-id="settings"]');
        other.focus();
        other.click();
        await vi.waitFor(() => expect(guard).toHaveBeenCalledOnce());
        expect(doc.activeElement).toBe(other);
        expect(doc.querySelector('main h2')).toBe(title);
        expect(host.globalSet).not.toHaveBeenCalled();
    });

    it('puts focus on the named page when navigation replaces the focused overview card', async () => {
        const doc = await start([feature('chat-cleaner', '聊天清洗', 10, chat)]);
        const card = doc.querySelector('[data-overview-feature-id="chat-cleaner"]');
        card.focus();
        card.click();
        await vi.waitFor(() => expect(doc.querySelector('main h2')?.textContent).toBe('聊天清洗'));
        expect(doc.activeElement).toBe(doc.querySelector('main'));
        expect(doc.activeElement.getAttribute('aria-label')).toBe('聊天清洗');
    });
});

describe('workbench overlay mounting and dismissal', () => {
    it('mounts the workbench on the host document root in the top layer and closes it from Escape or an outside click', async () => {
        const doc = await start();
        const overlay = document.getElementById('tt-toolkit-overlay');
        expect(overlay.parentElement).toBe(document.documentElement);
        expect(overlay.style.getPropertyValue('z-index')).toBe('2147483647');
        expect(overlay.style.display).not.toBe('none');
        expect(document.getElementById('tt-toolkit-frame')).toBeTruthy();

        doc.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape' }));
        expect(overlay.style.display).toBe('none');

        shell.openWorkbench();
        expect(overlay.style.display).not.toBe('none');
        // 点击透过全幅 iframe 命中其 body，而不是定位窗口的挂载点。
        doc.body.click();
        expect(overlay.style.display).toBe('none');
    });

    it('does not dismiss from workbench content or while an iframe dialog is open', async () => {
        const doc = await start();
        const overlay = document.getElementById('tt-toolkit-overlay');
        doc.querySelector('main h1').click();
        expect(overlay.style.display).not.toBe('none');

        const dialog = doc.createElement('dialog');
        doc.body.append(dialog);
        dialog.showModal();
        dialog.dispatchEvent(new doc.defaultView.KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
        expect(overlay.style.display).not.toBe('none');
        dialog.click();
        doc.body.click();
        expect(overlay.style.display).not.toBe('none');
        dialog.close();
        dialog.remove();

        doc.body.click();
        expect(overlay.style.display).toBe('none');
    });

    it.each([{ isComposing: true }, { keyCode: 229 }])('lets the IME handle Escape (%j) without moving focus or asking to leave', async (imeSignal) => {
        const requestLeave = vi.fn(async () => false);
        saved.lastRoute = 'chat-cleaner';
        const doc = await start([{
            id: 'chat-cleaner', label: '聊天清洗', icon: 'x', order: 10,
            category: { id: 'chat-data', label: '聊天数据', order: 10 },
            mount: (target, { setLeaveGuard }) => {
                target.append(target.ownerDocument.createElement('textarea'));
                setLeaveGuard(requestLeave);
            },
        }]);
        const overlay = document.getElementById('tt-toolkit-overlay');
        const input = doc.querySelector('textarea');
        input.focus();
        const escape = init => input.dispatchEvent(new doc.defaultView.KeyboardEvent('keydown', {
            key: 'Escape', bubbles: true, cancelable: true, ...init,
        }));

        expect(escape(imeSignal)).toBe(true);
        expect(requestLeave).not.toHaveBeenCalled();
        expect(doc.activeElement).toBe(input);
        expect(overlay.style.display).not.toBe('none');

        escape();
        await vi.waitFor(() => expect(requestLeave).toHaveBeenCalledOnce());
        expect(overlay.style.display).not.toBe('none');
    });

    it('isolates the host page while open, restores it on close, and keeps the iframe in a Tab loop', async () => {
        const doc = await start();
        const overlay = document.getElementById('tt-toolkit-overlay');
        const launcherRoot = document.getElementById('tt-toolkit-launcher-root');
        expect(overlay.getAttribute('role')).toBe('dialog');
        expect(overlay.getAttribute('aria-modal')).toBe('true');
        expect(overlay.getAttribute('aria-label')).toBe('TT-Toolkit 工具箱');
        expect(document.body.hasAttribute('inert')).toBe(true);
        expect(launcherRoot.hasAttribute('inert')).toBe(true);

        const buttons = [...doc.querySelectorAll('.workbench button:not([disabled])')]
            .filter(node => !node.hidden && !node.closest('[hidden]'));
        const first = buttons[0];
        const last = buttons.at(-1);
        last.focus();
        const tab = new doc.defaultView.KeyboardEvent('keydown', { key: 'Tab', bubbles: true, cancelable: true });
        last.dispatchEvent(tab);
        expect(tab.defaultPrevented).toBe(true);
        expect(doc.activeElement).toBe(first);
        const backTab = new doc.defaultView.KeyboardEvent('keydown', { key: 'Tab', shiftKey: true, bubbles: true, cancelable: true });
        first.dispatchEvent(backTab);
        expect(backTab.defaultPrevented).toBe(true);
        expect(doc.activeElement).toBe(last);

        doc.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape' }));
        await vi.waitFor(() => expect(overlay.style.display).toBe('none'));
        expect(document.body.hasAttribute('inert')).toBe(false);
        expect(launcherRoot.hasAttribute('inert')).toBe(false);
    });

    it('keeps background inert when the draft guard declines closing and restores it on dispose', async () => {
        const requestLeave = vi.fn(async () => false);
        saved.lastRoute = 'chat-cleaner';
        const doc = await start([{
            id: 'chat-cleaner', label: '聊天清洗', icon: 'x', order: 10,
            category: { id: 'chat-data', label: '聊天数据', order: 10 },
            mount: (_target, { setLeaveGuard }) => setLeaveGuard(requestLeave),
        }]);
        const overlay = document.getElementById('tt-toolkit-overlay');
        doc.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape' }));
        await vi.waitFor(() => expect(requestLeave).toHaveBeenCalledOnce());
        expect(overlay.style.display).not.toBe('none');
        expect(document.body.hasAttribute('inert')).toBe(true);

        shell.dispose();
        shell = null;
        expect(document.body.hasAttribute('inert')).toBe(false);
        expect(document.getElementById('tt-toolkit-launcher-root')).toBeNull();
    });

    it('asks before dismissing via the backdrop and stays open if the feature declines', async () => {
        const requestLeave = vi.fn(async () => false);
        saved.lastRoute = 'chat-cleaner';
        const doc = await start([{
            id: 'chat-cleaner', label: '聊天清洗', icon: 'x', order: 10,
            category: { id: 'chat-data', label: '聊天数据', order: 10 },
            mount: (_target, { setLeaveGuard }) => setLeaveGuard(requestLeave),
        }]);
        const overlay = document.getElementById('tt-toolkit-overlay');

        doc.body.click();
        await vi.waitFor(() => expect(requestLeave).toHaveBeenCalledOnce());
        expect(overlay.style.display).not.toBe('none');

        requestLeave.mockResolvedValue(true);
        doc.body.click();
        await vi.waitFor(() => expect(overlay.style.display).toBe('none'));
    });
});

describe('keyboard resize and viewport sync performance', () => {
    it('coalesces held arrow-key resizing into one delayed layout save', async () => {
        saved.workspace.mobile.mode = 'floating';
        const doc = await start();
        const workspace = doc.querySelector('.workbench');
        const handle = doc.querySelector('[data-resize-handle]');
        workspace.getBoundingClientRect = () => {
            const value = property => parseFloat(workspace.style[property]) || 0;
            const width = value('width') || 280;
            const height = value('height') || 400;
            const left = value('left') || 20;
            const top = value('top') || 60;
            return { left, top, width, height, right: left + width, bottom: top + height, x: left, y: top,
                toJSON() { return this; } };
        };
        const initialWidth = workspace.getBoundingClientRect().width;
        host.globalSet.mockClear();
        vi.useFakeTimers();
        try {
            for (let index = 0; index < 6; index += 1) {
                handle.dispatchEvent(new doc.defaultView.KeyboardEvent('keydown', {
                    key: 'ArrowRight', bubbles: true, cancelable: true, repeat: index > 0,
                }));
            }
            expect(workspace.style.width).toBe(`${initialWidth + 96}px`);
            expect(host.globalSet).not.toHaveBeenCalled();
            await vi.advanceTimersByTimeAsync(199);
            expect(host.globalSet).not.toHaveBeenCalled();
            await vi.advanceTimersByTimeAsync(1);
            expect(host.globalSet).toHaveBeenCalledTimes(1);
            expect(saved.workspace.mobile.size.width).toBe(initialWidth + 96);
        } finally {
            vi.useRealTimers();
        }
    });

    it('merges rapid resize events into one frame measurement and avoids reading layout after writes', async () => {
        saved.workspace.mobile.mode = 'floating';
        const doc = await start();
        const workspace = doc.querySelector('.workbench');
        let offsetReads = 0;
        Object.defineProperty(workspace, 'offsetWidth', { configurable: true, get() { offsetReads += 1; return 300; } });
        Object.defineProperty(workspace, 'offsetHeight', { configurable: true, get() { offsetReads += 1; return 400; } });
        // 等待启动期间挂上的安全区观察器完成首帧，再接管 rAF。
        await new Promise(resolve => setTimeout(resolve, 40));
        const queued = [];
        let nextId = 1;
        const raf = vi.spyOn(window, 'requestAnimationFrame').mockImplementation(callback => {
            queued.push(callback);
            return nextId++;
        });
        const cancel = vi.spyOn(window, 'cancelAnimationFrame').mockImplementation(() => {});
        const original = window.getComputedStyle.bind(window);
        let measurements = 0;
        const spy = vi.spyOn(window, 'getComputedStyle').mockImplementation((element, ...args) => {
            if (element?.style?.position === 'fixed' && element.style.visibility === 'hidden' && element.style.pointerEvents === 'none')
                measurements += 1;
            return original(element, ...args);
        });
        try {
            for (let index = 0; index < 5; index += 1) window.dispatchEvent(new Event('resize'));
            expect(queued).toHaveLength(1);
            expect(measurements).toBe(0);
            queued.shift()(0);
            expect(measurements).toBe(1);
            expect(offsetReads).toBe(0);

            window.dispatchEvent(new Event('resize'));
            window.dispatchEvent(new Event('resize'));
            expect(queued).toHaveLength(1);
            queued.shift()(0);
            expect(measurements).toBe(2);
            expect(offsetReads).toBe(0);
        } finally {
            spy.mockRestore();
            raf.mockRestore();
            cancel.mockRestore();
        }
    });
});

describe('shell setting and navigation failures', () => {
    it('exposes the wand degradation reason to touch and screen-reader users and shows one dismissible workbench notice', async () => {
        saved.entryMode = 'wand';
        host.mountToolkitWandEntry = vi.fn().mockRejectedValue(new Error('private host detail'));
        const doc = await start();
        const launcher = document.getElementById('tt-toolkit-launcher-root').shadowRoot.querySelector('button');
        expect(launcher.getAttribute('aria-label')).toContain('打开 TT-Toolkit');
        expect(launcher.getAttribute('aria-label')).toContain('魔棒入口暂不可用');
        expect(launcher.title).toContain('魔棒入口暂不可用');
        const banner = doc.querySelector('.entry-warning');
        expect(banner).not.toBeNull();
        expect(banner.hidden).toBe(false);
        expect(banner.getAttribute('role')).toBe('status');
        expect(banner.textContent).toContain('魔棒入口暂不可用');
        expect(banner.textContent).not.toContain('private host detail');

        button(doc, '知道了').click();
        expect(banner.hidden).toBe(true);
        doc.body.click();
        shell.openWorkbench();
        expect(doc.querySelector('.entry-warning').hidden).toBe(true);
        expect(JSON.stringify(log.warn.mock.calls)).not.toContain('private host detail');
    });

    it('clears the launcher degradation label and workbench notice after a working entry mode is applied', async () => {
        saved.entryMode = 'wand';
        host.mountToolkitWandEntry = vi.fn().mockRejectedValue(new Error('private host detail'));
        const doc = await start();
        const launcher = document.getElementById('tt-toolkit-launcher-root').shadowRoot.querySelector('button');
        const banner = doc.querySelector('.entry-warning');
        expect(banner.hidden).toBe(false);
        expect(launcher.getAttribute('aria-label')).toContain('魔棒入口暂不可用');

        await shell.setEntryMode('floating');
        expect(banner.hidden).toBe(true);
        expect(launcher.getAttribute('aria-label')).toBe('打开 TT-Toolkit');
        expect(launcher.title).toBe('打开 TT-Toolkit');
    });

    it('keeps the enabled preference and offers retry when startup activation fails', async () => {
        let attempts = 0;
        const feature = {
            id: 'world-info-ai', label: '世界书 AI', description: 'ai', icon: '○', order: 10,
            category: { id: 'world-info', label: '世界书', order: 10 },
            defaultEnabled: true,
            activate: vi.fn(async () => {
                attempts += 1;
                if (attempts === 1) throw new Error('private detail');
            }),
            deactivate: vi.fn(async () => {}),
            mount: target => {
                const page = target.ownerDocument.createElement('div');
                page.dataset.test = 'world-info-ai';
                target.replaceChildren(page);
            },
        };
        saved.enabledFeatures['world-info-ai'] = true;
        const doc = await start([feature]);
        expect(saved.enabledFeatures['world-info-ai']).toBe(true);
        expect(host.globalSet.mock.calls.every(([, value]) => value.enabledFeatures['world-info-ai'] === true)).toBe(true);
        expect(log.warn).toHaveBeenCalledWith('feature.activation_failed', { data: expect.objectContaining({
            featureId: 'world-info-ai', reasonCode: 'FEATURE_ACTIVATE_FAILED', result: 'preference_retained_runtime_unavailable',
        }) });
        expect(JSON.stringify(log.warn.mock.calls)).not.toContain('private detail');
        expect(log.error).not.toHaveBeenCalled();
        expect(doc.querySelector('[data-overview-feature-id="world-info-ai"]').textContent).toContain('启动失败');

        doc.querySelector('[data-category-id="world-info"]').click();
        await vi.waitFor(() => expect(doc.querySelector('[data-test="world-info-ai"]')).not.toBeNull());
        expect(doc.querySelector('[data-feature-id="world-info-ai"]').textContent).toContain('启动失败');
        button(doc, '重试启用').click();
        await vi.waitFor(() => expect(doc.querySelector('[data-feature-id="world-info-ai"]').textContent).not.toContain('启动失败'));
        expect(button(doc, '重试启用')).toBeUndefined();
        expect(feature.activate).toHaveBeenCalledTimes(2);
        expect(saved.enabledFeatures['world-info-ai']).toBe(true);
    });

    it('marks only the feature missing a host capability as unavailable without offering a retry', async () => {
        host.missingCapabilities = vi.fn(required => required.filter(id => id === 'world-info-write'));
        const independentActivate = vi.fn(async () => undefined);
        const dependentLoad = vi.fn(async () => ({
            mount: target => {
                const page = target.ownerDocument.createElement('div');
                page.dataset.test = 'world-info-editor';
                target.replaceChildren(page);
            },
            activate: vi.fn(async () => undefined),
            deactivate: vi.fn(async () => undefined),
        }));
        const features = resolveFeatures({ host, logger: { scoped: () => log } }, [
            {
                id: 'toolkit-settings', label: '界面与入口', description: 'settings', icon: '○', order: 1,
                category: { id: 'settings', label: '设置', order: 90 }, defaultEnabled: true,
                load: async () => ({
                    mount: vi.fn(),
                    activate: independentActivate,
                    deactivate: vi.fn(async () => undefined),
                }),
            },
            {
                id: 'world-info-editor', label: '世界书管理', description: 'edit', icon: '○', order: 5,
                category: { id: 'world-info', label: '世界书', order: 30 }, defaultEnabled: true,
                requires: ['chat-context', 'world-info-write'],
                load: dependentLoad,
            },
        ]);
        saved.enabledFeatures['world-info-editor'] = true;
        const doc = await start(features);
        expect(independentActivate).toHaveBeenCalledOnce();
        expect(dependentLoad).not.toHaveBeenCalled();
        expect(saved.enabledFeatures['world-info-editor']).toBe(true);
        expect(log.warn).toHaveBeenCalledWith('feature.capability_unavailable', { data: expect.objectContaining({
            featureId: 'world-info-editor', reasonCode: 'HOST_CAPABILITY_MISSING',
            missingCapabilities: ['world-info-write'], result: 'preference_retained_feature_unavailable',
            recoveryAction: 'upgrade_or_replace_host_build',
        }) });
        expect(log.error).not.toHaveBeenCalled();
        expect(doc.querySelector('[data-overview-feature-id="world-info-editor"]').textContent).toContain('宿主缺少能力');
        doc.querySelector('[data-category-id="world-info"]').click();
        await vi.waitFor(() => expect(doc.querySelector('[data-test="world-info-editor"]')).not.toBeNull());
        expect(doc.querySelector('[data-feature-id="world-info-editor"]').textContent).toContain('缺少能力');
        expect(doc.querySelector('main').textContent).toContain('当前宿主缺少此功能所需的能力');
        expect(doc.querySelector('main').textContent).toContain('世界书写入');
        expect(button(doc, '重试启用')).toBeUndefined();
    });

    it('reports a settings save failure at the end of initialization without failing startup', async () => {
        host.globalSet.mockRejectedValueOnce(new Error('private storage detail'));
        const doc = await start();
        const status = doc.querySelector('[role="status"]');
        expect(status.hidden).toBe(false);
        expect(status.textContent).toContain('重启后可能丢失');
        expect(doc.querySelector('.workbench')).toBeTruthy();
        expect(log.warn).toHaveBeenCalledWith('settings.save_failed', { data: expect.objectContaining({
            reasonCode: 'SHELL_SETTINGS_SAVE_FAILED', recoveryAction: 'retry_layout_save', result: 'shell_initialized_not_saved',
        }) });
        expect(JSON.stringify(log.warn.mock.calls)).not.toContain('private storage detail');
        button(doc, '重试保存布局').click();
        await vi.waitFor(() => expect(status.hidden).toBe(true));
    });

    it('shows a visible warning when saving the last route fails without rejecting navigation', async () => {
        const doc = await start([{
            id: 'chat-cleaner', label: '聊天清洗', description: 'clean', icon: 'x', order: 10,
            category: { id: 'chat-data', label: '聊天数据', order: 10 },
            mount: target => {
                const page = target.ownerDocument.createElement('div');
                page.dataset.test = 'chat-cleaner';
                target.replaceChildren(page);
            },
        }]);
        host.globalSet.mockRejectedValueOnce(new Error('private storage detail'));
        doc.querySelector('[data-category-id="chat-data"]').click();
        await vi.waitFor(() => expect(doc.querySelector('[data-test="chat-cleaner"]')).not.toBeNull());
        const status = doc.querySelector('[role="status"]');
        await vi.waitFor(() => expect(status.hidden).toBe(false));
        expect(status.textContent).toContain('最近路由未能保存');
        expect(log.warn).toHaveBeenCalledWith('navigation.route_save_failed', { data: expect.objectContaining({
            reasonCode: 'ROUTE_SETTINGS_SAVE_FAILED', result: 'route_applied_not_saved', route: 'chat-cleaner',
        }) });
        expect(JSON.stringify(log.warn.mock.calls)).not.toContain('private storage detail');
    });

    it('reports launcher drag save failures through the shared layout warning', async () => {
        const doc = await start();
        const launcher = document.getElementById('tt-toolkit-launcher-root').shadowRoot.querySelector('button');
        launcher.setPointerCapture = vi.fn();
        launcher.hasPointerCapture = () => false;
        launcher.releasePointerCapture = vi.fn();
        host.globalSet.mockRejectedValueOnce(new Error('private storage detail'));
        const fire = (type, init) => {
            const event = new Event(type);
            Object.assign(event, { pointerId: 1, ...init });
            launcher.dispatchEvent(event);
        };
        fire('pointerdown', { button: 0, clientX: 0, clientY: 0 });
        fire('pointermove', { clientX: 40, clientY: 20 });
        fire('pointerup', { clientX: 40, clientY: 20 });
        const status = doc.querySelector('[role="status"]');
        await vi.waitFor(() => expect(status.hidden).toBe(false));
        expect(status.textContent).toContain('重启后可能恢复旧布局');
        expect(log.warn).toHaveBeenCalledWith('layout.save_failed', { data: expect.objectContaining({
            reasonCode: 'LAYOUT_SETTINGS_SAVE_FAILED', result: 'layout_applied_not_saved',
        }) });
        expect(JSON.stringify(log.warn.mock.calls)).not.toContain('private storage detail');
    });

    it('keeps the launcher inside all safe-area edges on mount, resize and drag', async () => {
        const insets = { top: '44px', right: '16px', bottom: '34px', left: '20px' };
        const original = window.getComputedStyle.bind(window);
        const spy = vi.spyOn(window, 'getComputedStyle').mockImplementation((element, ...args) => {
            if (element?.style?.position === 'fixed' && element.style.visibility === 'hidden' && element.style.pointerEvents === 'none') {
                return {
                    getPropertyValue: property => ({
                        'padding-top': insets.top, 'padding-right': insets.right,
                        'padding-bottom': insets.bottom, 'padding-left': insets.left,
                    }[property] ?? ''),
                };
            }
            return original(element, ...args);
        });
        try {
            saved.launcher.mobile = { x: 0, y: 0 };
            const doc = await start();
            const root = document.getElementById('tt-toolkit-launcher-root');
            expect(root.style.left).toBe('28px');
            expect(root.style.top).toBe('52px');

            insets.top = '60px';
            insets.right = '24px';
            insets.bottom = '48px';
            insets.left = '30px';
            shell.settings.launcher.mobile = { x: 9999, y: 9999 };
            shell.syncViewport();
            expect(root.style.left).toBe(`${window.innerWidth - 24 - 52 - 8}px`);
            expect(root.style.top).toBe(`${window.innerHeight - 48 - 52 - 8}px`);

            const launcher = root.shadowRoot.querySelector('button');
            launcher.setPointerCapture = vi.fn();
            launcher.hasPointerCapture = () => false;
            launcher.releasePointerCapture = vi.fn();
            const fire = (type, init) => {
                const event = new Event(type);
                Object.assign(event, { pointerId: 1, ...init });
                launcher.dispatchEvent(event);
            };
            fire('pointerdown', { button: 0, clientX: 0, clientY: 0 });
            fire('pointermove', { clientX: -1000, clientY: -1000 });
            expect(root.style.left).toBe('38px');
            expect(root.style.top).toBe('68px');
            fire('pointerup', { clientX: -1000, clientY: -1000 });
            expect(doc.querySelector('[role="status"]').hidden).toBe(true);
        } finally {
            spy.mockRestore();
        }
    });
});

describe('shell settings persistence ordering', () => {
    it('coalesces same-turn saves into one write with both changes', async () => {
        await start();
        host.globalSet.mockClear();
        const theme = shell.setTheme('slate');
        shell.cycleSize();
        await theme;
        await vi.waitFor(() => expect(saved.workspace.mobile.mode).toBe('floating'));
        expect(saved.theme).toBe('slate');
        expect(host.globalSet).toHaveBeenCalledTimes(1);
    });

    it('keeps one delayed write in flight and merges queued route and layout changes', async () => {
        const doc = await start([{
            id: 'chat-cleaner', label: '聊天清洗', description: 'clean', icon: 'x', order: 10,
            category: { id: 'chat-data', label: '聊天数据', order: 10 },
            mount: target => {
                const page = target.ownerDocument.createElement('div');
                page.dataset.test = 'chat-cleaner';
                target.replaceChildren(page);
            },
        }]);
        const pending = [];
        let active = 0;
        let maxActive = 0;
        host.globalSet.mockImplementation((_key, value) => {
            active += 1;
            maxActive = Math.max(maxActive, active);
            return new Promise((resolve, reject) => pending.push({
                value: structuredClone(value),
                resolve: () => { saved = structuredClone(value); active -= 1; resolve(); },
                reject: error => { active -= 1; reject(error); },
            }));
        });

        doc.querySelector('[data-category-id="chat-data"]').click();
        await vi.waitFor(() => expect(pending).toHaveLength(1));
        expect(pending[0].value.lastRoute).toBe('chat-cleaner');

        button(doc, '切换为悬浮窗口').click();
        // 在途写入尚未结束时，排队的新修改不得并发启动第二次写入。
        expect(pending).toHaveLength(1);
        expect(active).toBe(1);

        pending[0].resolve();
        await vi.waitFor(() => expect(pending).toHaveLength(2));
        expect(maxActive).toBe(1);
        expect(pending[1].value.lastRoute).toBe('chat-cleaner');
        expect(pending[1].value.workspace.mobile.mode).toBe('floating');
        pending[1].resolve();
        await vi.waitFor(() => expect(saved.workspace.mobile.mode).toBe('floating'));
        expect(saved.lastRoute).toBe('chat-cleaner');
        expect(maxActive).toBe(1);
    });

    it('reports one failed shared write through every waiter and recovers on retry', async () => {
        const doc = await start();
        host.globalSet.mockClear();
        host.globalSet.mockRejectedValueOnce(new Error('private storage detail'));
        const theme = shell.setTheme('slate');
        shell.cycleSize();
        await expect(theme).rejects.toMatchObject({ code: 'THEME_SETTINGS_SAVE_FAILED' });
        await vi.waitFor(() => expect(log.warn).toHaveBeenCalledWith('layout.save_failed', { data: expect.objectContaining({
            reasonCode: 'LAYOUT_SETTINGS_SAVE_FAILED', result: 'layout_applied_not_saved',
        }) }));
        expect(log.warn).toHaveBeenCalledWith('theme.save_failed', { data: expect.objectContaining({
            reasonCode: 'THEME_SETTINGS_SAVE_FAILED', result: 'previous_theme_restored',
        }) });
        expect(JSON.stringify(log.warn.mock.calls)).not.toContain('private storage detail');
        expect(host.globalSet).toHaveBeenCalledTimes(1);
        expect(saved.theme).toBe('host');
        expect(saved.workspace.mobile.mode).toBe('fullscreen');
        const status = doc.querySelector('[role="status"]');
        await vi.waitFor(() => expect(status.hidden).toBe(false));
        expect(status.textContent).toContain('重启后可能恢复旧布局');

        button(doc, '重试保存布局').click();
        await vi.waitFor(() => expect(saved.workspace.mobile.mode).toBe('floating'));
        await vi.waitFor(() => expect(status.hidden).toBe(true));
        expect(saved.theme).toBe('host');
    });

    it('keeps an applied feature toggle, warns and offers retry when its preference save fails', async () => {
        const feature = {
            id: 'world-info-ai', label: '决策激活', description: 'ai', icon: '○', order: 10,
            category: { id: 'world-info', label: '世界书', order: 30 },
            defaultEnabled: false,
            activate: vi.fn(async () => undefined),
            deactivate: vi.fn(async () => undefined),
        };
        saved.enabledFeatures['world-info-ai'] = false;
        const doc = await start([feature]);
        host.globalSet.mockRejectedValueOnce(new Error('private storage detail'));
        await shell.setFeatureEnabled('world-info-ai', true);
        expect(feature.activate).toHaveBeenCalledOnce();
        expect(log.warn).toHaveBeenCalledWith('feature.save_failed', { data: expect.objectContaining({
            featureId: 'world-info-ai', reasonCode: 'FEATURE_SETTINGS_SAVE_FAILED',
            result: 'feature_applied_not_saved', recoveryAction: 'retry_layout_save',
        }) });
        expect(JSON.stringify(log.warn.mock.calls)).not.toContain('private storage detail');
        expect(saved.enabledFeatures['world-info-ai']).toBe(false);
        const status = doc.querySelector('[role="status"]');
        await vi.waitFor(() => expect(status.hidden).toBe(false));
        expect(status.textContent).toContain('功能启用设置保存失败');

        button(doc, '重试保存布局').click();
        await vi.waitFor(() => expect(saved.enabledFeatures['world-info-ai']).toBe(true));
        await vi.waitFor(() => expect(status.hidden).toBe(true));
    });
});
