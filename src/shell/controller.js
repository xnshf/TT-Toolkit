import { parseShellSettings, validateTheme, DEFAULT_WORKSPACE_SIZE, WORKSPACE_SIZES, defaultMobileWorkspace } from '../kernel/settings.js';
import { errorKind, ToolkitError } from '../kernel/errors.js';
import { installKeyboardInset } from '../ui/keyboard.js';
import { applyThemeDocument } from '../ui/theme.js';
import { mountLauncher, mountWorkbench } from './mount.js';
import { clampPoint } from './pointer.js';
import { insetBounds, createSerialWriter, setStyleIfChanged, workspacePlacement } from './layout.js';
import { applyEntryMode, hasSettingsNoticeField, markEntryWarning, notifySettingsNotices, setEntryMode, settingsNoticeMessage } from './entry.js';
import { recordActivationFailure, recordFeatureSaveFailure } from './availability.js';
import { measureSafeArea, mobile } from './viewport.js';

const SETTINGS_KEY = 'shell-settings-v1';
const LAUNCHER_SIZE = 52;

export class ShellController {
  host;
  features;
  version;
  settings;
  persistWriter = null;
  enabled = {};
  // 用户偏好（enabled）之外的本次运行状态：启动/切换激活失败只标记这里，不回写偏好。
  runtimeUnavailable = {};
  launcher;
  launcherButton;
  wandEntry = null;
  entryWarning = '';
  returnFocus = null;
  overlay;
  iframe;
  workspace;
  safeInsets = { top: 0, right: 0, bottom: 0, left: 0 };
  safeInsetsCached = null;
  safeAreaObserver = null;
  handleViewportChange = null;
  viewportFrame = null;
  viewportCancel = null;
  saveTimer = null;
  themeBridge = null;
  hostScheme = 'dark';
  settingsNotices = [];
  disposeHostKeyboardInset = null;
  disposeFrameKeyboardInset = null;
  backgroundInert = null;
  handleHostKeyDown = null;
  disposeLauncherDrag = null;
  disposeWorkspaceDrag = null;
  disposeWorkspaceResize = null;
  app;
  log;

  constructor(host, features, logger, version = '') {
    this.host = host;
    this.features = features;
    this.version = version;
    this.log = logger.scoped({ featureId: 'system', source: 'shell' });
  }

  async initialize() {
    this.settings = parseShellSettings(
      await this.host.globalGet(SETTINGS_KEY),
      issue => this.reportSettingsIssue(issue),
    );
    // 先在宿主文档写入主题，悬浮球随后挂载时就能取到正确令牌。
    // 宿主自身的 color-scheme 不改，避免影响宿主原生控件外观。
    applyThemeDocument(document, this.settings.theme, this.hostScheme, { colorScheme: false });
    this.safeInsets = measureSafeArea();
    this.safeInsetsCached = this.safeInsets;
    this.handleViewportChange = () => {
      this.safeInsetsCached = null;
      this.scheduleViewportSync();
    };
    window.addEventListener('resize', this.handleViewportChange);
    // 焦点偶尔落到宿主文档（例如浏览器把 Tab 移出 iframe）时仍能按 Esc 关闭。
    this.handleHostKeyDown = event => {
      if (this.overlay?.style.display === 'none' || event.key !== 'Escape' || event.isComposing || event.keyCode === 229)
        return;
      if (document.querySelector('dialog[open]'))
        return;
      void this.closeWorkbench();
    };
    document.addEventListener('keydown', this.handleHostKeyDown);
    this.safeAreaObserver = new MutationObserver(this.handleViewportChange);
    this.safeAreaObserver.observe(document.documentElement, { attributes: true, attributeFilter: ['style'] });
    // 软键盘只压缩可视视口：把被遮挡高度发布为 --ttk-keyboard-inset 供工具页避让。
    this.disposeHostKeyboardInset = installKeyboardInset();
    for (const feature of this.features) {
      this.enabled[feature.id] = this.settings.enabledFeatures[feature.id] ?? feature.defaultEnabled;
    }
    for (const feature of this.features) {
      if (feature.activationPhase === 'bootstrap' && this.enabled[feature.id]) {
        await this.activateStartupFeature(feature, 'bootstrap');
      }
    }
    this.log.info('initializing', {
      data: { featureCount: this.features.length, lastRoute: this.settings.lastRoute },
    });
    this.mountLauncher();
    await this.mountWorkbench();
    try {
      await applyEntryMode(this, this.settings.entryMode);
    } catch (error) {
      // 缺少宿主导出属于宿主构建能力缺失，不能引导用户重载宿主。
      markEntryWarning(this, error);
    }
    for (const feature of this.features) {
      if (feature.activationPhase !== 'bootstrap' && this.enabled[feature.id]) {
        await this.activateStartupFeature(feature, 'startup');
      }
    }
    if (Object.keys(this.runtimeUnavailable).length > 0)
      await this.app?.refreshFeatureStatus?.();
    try {
      await this.persist();
    } catch (error) {
      // 此时界面已完整挂载，失败只影响设置落盘，不升级为初始化失败。
      this.log.warn('settings.save_failed', { data: {
        operation: 'shell.initialize', phase: 'persist', sourceLocation: 'src/shell/controller.js',
        reasonCode: 'SHELL_SETTINGS_SAVE_FAILED', field: SETTINGS_KEY, expected: 'successful-json-write',
        actualType: error instanceof Error ? 'Error' : typeof error,
        result: 'shell_initialized_not_saved', recoveryAction: 'retry_layout_save',
      } });
      this.app?.setLayoutWarning('设置保存失败，本次修改在重启后可能丢失。请点击“重试保存布局”。');
    }
    this.log.info('initialized', {
      data: {
        enabledFeatures: Object.entries(this.enabled)
          .filter(([, enabled]) => enabled)
          .map(([id]) => id),
      },
    });
  }

  async activateStartupFeature(feature, phase = 'startup') {
    try {
      await feature.activate();
      delete this.runtimeUnavailable[feature.id];
      this.log.info('feature.activated', {
        data: { featureId: feature.id, phase: feature.activationPhase },
      });
    } catch (error) {
      recordActivationFailure(this, feature.id, phase, error);
    }
  }

  // 偏好仍为启用时由界面上的恢复入口重试激活；不改写用户的启用偏好。
  async retryFeatureActivation(id) {
    const feature = this.features.find(item => item.id === id);
    if (!feature || !this.enabled[id])
      return false;
    if (!this.runtimeUnavailable[id])
      return true;
    try {
      await feature.activate();
      delete this.runtimeUnavailable[id];
      this.log.info('feature.activated', { data: { featureId: id, phase: 'retry' } });
      return true;
    } catch (error) {
      recordActivationFailure(this, id, 'retry', error);
      return false;
    }
  }

  persist() {
    this.persistWriter ??= createSerialWriter(async () => {
      this.settings.enabledFeatures = { ...this.enabled };
      await this.host.globalSet(SETTINGS_KEY, structuredClone(this.settings));
      this.log.debug('settings.saved', { data: { enabledFeatureCount: Object.values(this.enabled).filter(Boolean).length } });
    });
    return this.persistWriter();
  }

  // 持久化设置里的枚举取值异常只影响外观，已由 kernel 回退到安全默认。
  // 这里负责把它变成可定位的 warn 和用户可见提示，不假设异常内容。
  reportSettingsIssue(issue) {
    const message = settingsNoticeMessage(issue.field);
    if (!this.settingsNotices.includes(message)) {
      this.settingsNotices.push(message);
      notifySettingsNotices(this);
    }
    this.log.warn('settings.value_unrecognized', {
      data: {
        operation: 'shell.parseSettings', phase: 'parse', sourceLocation: 'src/kernel/settings.js',
        reasonCode: 'SETTINGS_VALUE_UNRECOGNIZED', field: issue.field, expected: issue.expected,
        actualType: issue.actualType, fallbackUsed: issue.fallback,
        result: 'fallback_applied', recoveryAction: issue.field === 'workspace.mobile.mode'
          ? 'switch_mode_in_titlebar_or_reset_layout' : 'reselect_in_settings_page',
      },
    });
  }

  clearSettingsNotice(field) {
    if (!hasSettingsNoticeField(field))
      return;
    const index = this.settingsNotices.indexOf(settingsNoticeMessage(field));
    if (index >= 0) {
      this.settingsNotices.splice(index, 1);
      notifySettingsNotices(this);
    }
  }

  // 把主题同时写到宿主文档（悬浮球）与工作台 iframe。
  applyTheme(themeId = this.settings.theme) {
    applyThemeDocument(document, themeId, this.hostScheme, { colorScheme: false });
    const frameDocument = this.iframe?.contentDocument;
    if (frameDocument)
      applyThemeDocument(frameDocument, themeId, this.hostScheme);
  }

  // 主题是立即可见且易回退的纯外观选项，选择即保存，不进入草稿保存栏。
  async setTheme(themeId) {
    validateTheme(themeId);
    const previous = this.settings.theme;
    if (themeId === previous)
      return;
    this.settings.theme = themeId;
    try {
      await this.persist();
    }
    catch (error) {
      this.settings.theme = previous;
      this.log.warn('theme.save_failed', {
        data: {
          operation: 'shell.setTheme', phase: 'persist', sourceLocation: 'src/shell/controller.js',
          reasonCode: 'THEME_SETTINGS_SAVE_FAILED', field: 'shell-settings-v1',
          expected: 'successful-json-write', actualType: error instanceof Error ? 'Error' : typeof error,
          result: 'previous_theme_restored', recoveryAction: 'retry_theme_selection',
        },
      });
      throw new ToolkitError('THEME_SETTINGS_SAVE_FAILED', '主题设置保存失败，已恢复原来的主题。');
    }
    this.applyTheme(themeId);
    this.clearSettingsNotice('theme');
    this.log.info('theme.changed', { data: { theme: themeId, result: 'applied' } });
  }

  mountLauncher() {
    mountLauncher(this);
  }

  async setEntryMode(mode) {
    return setEntryMode(this, mode);
  }

  launcherPoint() {
    return (mobile() ? this.settings.launcher.mobile : this.settings.launcher.desktop)
      ?? { x: 18, y: Math.max(80, innerHeight * 0.55) };
  }

  // 悬浮球避开四边安全区；挂载、视口同步、重置与拖动共用同一范围。
  launcherBounds() {
    return insetBounds(this.safeInsets, { innerWidth, innerHeight });
  }

  // 同一帧内的连续 resize/安全区变更合并为一次测量与写入。
  scheduleViewportSync() {
    if (this.viewportFrame !== null)
      return;
    const run = () => {
      this.viewportFrame = null;
      this.viewportCancel = null;
      this.syncViewport({ refresh: false });
    };
    if (typeof window.requestAnimationFrame === 'function') {
      this.viewportCancel = () => window.cancelAnimationFrame?.(this.viewportFrame);
      this.viewportFrame = window.requestAnimationFrame(run);
    } else {
      this.viewportCancel = () => clearTimeout(this.viewportFrame);
      this.viewportFrame = setTimeout(run, 16);
    }
  }

  cancelViewportSync() {
    if (this.viewportFrame === null)
      return;
    this.viewportCancel?.();
    this.viewportFrame = null;
    this.viewportCancel = null;
  }

  // 视口变化(旋转、分屏、跨断点):重测安全区,重新约束悬浮球与工作台。
  syncViewport({ refresh = true } = {}) {
    if (refresh || !this.safeInsetsCached)
      this.safeInsetsCached = measureSafeArea();
    this.safeInsets = this.safeInsetsCached;
    const root = this.iframe?.contentDocument?.documentElement;
    // iframe 不继承宿主契约；只桥接安全区输入，宽高由 CSS 四边约束。
    if (root) {
      for (const [side, value] of Object.entries(this.safeInsets))
        setStyleIfChanged(root, `--ttk-safe-${side}`, `${value}px`);
    }
    const safe = clampPoint(this.launcherPoint(), LAUNCHER_SIZE, LAUNCHER_SIZE, 8, 8, this.launcherBounds());
    if (this.launcher) {
      setStyleIfChanged(this.launcher, 'left', `${safe.x}px`, 'important');
      setStyleIfChanged(this.launcher, 'top', `${safe.y}px`, 'important');
    }
    if (this.workspace && this.overlay.style.display !== 'none')
      this.applyWorkspaceSize();
  }

  async mountWorkbench() {
    await mountWorkbench(this);
  }

  async setFeatureEnabled(id, value) {
    const feature = this.features.find(item => item.id === id);
    if (!feature) return;
    try {
      if (value) {
        await feature.activate();
      } else {
        this.log.info('feature.disabling', { data: { featureId: id } });
        await feature.deactivate();
      }
    } catch (error) {
      if (value) {
        recordActivationFailure(this, id, 'toggle', error);
      } else {
        this.log.warn('feature.deactivation_failed', { data: {
          featureId: id, operation: 'feature.deactivate', phase: 'toggle', sourceLocation: 'src/shell/controller.js',
          reasonCode: 'FEATURE_DEACTIVATE_FAILED', field: `features.${id}`,
          expected: 'feature-deactivate-resolves', ...errorKind(error),
          result: 'preference_unchanged', recoveryAction: 'retry_toggle_from_feature_page',
        } });
      }
      throw error;
    }
    this.enabled[id] = value;
    delete this.runtimeUnavailable[id];
    try {
      await this.persist();
    } catch (error) {
      recordFeatureSaveFailure(this, id, value, error);
      return;
    }
    this.log.info('feature.toggled', { data: { featureId: id, enabled: value } });
  }

  toggleWorkbench() {
    if (this.overlay.style.display === 'none') this.openWorkbench();
    else void this.closeWorkbench();
  }

  openWorkbench(focusTarget = this.launcherButton) {
    this.returnFocus = focusTarget;
    const wasClosed = this.overlay.style.display === 'none';
    // display:none 下尺寸为零；必须先显示，再读取 iframe 与窗口的实际尺寸。
    this.overlay.style.setProperty('display', 'block', 'important');
    if (wasClosed)
      this.setBackgroundInert(true);
    this.syncViewport();
    this.iframe?.contentWindow?.focus();
  }

  // 打开期间隔离遮罩后的宿主页面与悬浮球；关闭时恢复打开前的状态。
  setBackgroundInert(inert) {
    if (inert) {
      if (this.backgroundInert)
        return;
      this.backgroundInert = new Map();
      for (const element of [document.body, this.launcher]) {
        if (!element)
          continue;
        this.backgroundInert.set(element, element.hasAttribute('inert'));
        element.inert = true;
        element.setAttribute('inert', '');
      }
      return;
    }
    if (!this.backgroundInert)
      return;
    for (const [element, hadInert] of this.backgroundInert) {
      element.inert = hadInert;
      if (hadInert)
        element.setAttribute('inert', '');
      else
        element.removeAttribute('inert');
    }
    this.backgroundInert = null;
  }

  // 关闭前询问当前功能的未保存草稿（询问在 iframe 内进行）；
  // 被拒绝时工作台保持原样，不隐藏、不迁移焦点。
  async closeWorkbench() {
    if (this.app?.hasLeaveGuard() && !await this.app.requestLeave()) return;
    this.overlay.style.setProperty('display', 'none', 'important');
    this.setBackgroundInert(false);
    const target = this.launcher.style.display === 'none'
      ? this.wandEntry?.focusTarget
      : (this.returnFocus?.isConnected ? this.returnFocus : this.launcherButton);
    target?.focus({ preventScroll: true });
  }

  workspaceBounds() {
    return insetBounds(this.safeInsets, this.workspace.ownerDocument.defaultView);
  }

  applyWorkspaceSize() {
    const isMobile = mobile();
    const bounds = this.workspaceBounds();
    const placement = workspacePlacement(this.settings, { isMobile, bounds });
    this.workspace.classList.toggle('is-fullscreen', placement.fullscreen);
    this.workspace.setAttribute('data-tt-mobile-surface', placement.fullscreen ? 'fullscreen-window' : 'free-window');
    this.app?.updateLayout({ mobile: isMobile, fullscreen: placement.fullscreen });
    if (placement.fullscreen) {
      // 不计算全屏宽高：清除悬浮几何，由 CSS inset 消费四边安全区。
      for (const property of ['width', 'height', 'left', 'top']) {
        if (this.workspace.style.getPropertyValue(property))
          this.workspace.style.removeProperty(property);
      }
      return;
    }
    setStyleIfChanged(this.workspace, 'width', `${placement.width}px`);
    setStyleIfChanged(this.workspace, 'height', `${placement.height}px`);
    setStyleIfChanged(this.workspace, 'left', `${placement.point.x}px`);
    setStyleIfChanged(this.workspace, 'top', `${placement.point.y}px`);
  }

  cycleSize() {
    if (mobile()) {
      const layout = this.settings.workspace.mobile;
      layout.mode = layout.mode === 'fullscreen' ? 'floating' : 'fullscreen';
      this.clearSettingsNotice('workspace.mobile.mode');
    } else {
      const index = WORKSPACE_SIZES.indexOf(this.settings.workspace.size);
      this.settings.workspace.size = WORKSPACE_SIZES[(index + 1) % WORKSPACE_SIZES.length] ?? DEFAULT_WORKSPACE_SIZE;
      this.clearSettingsNotice('workspace.size');
    }
    this.applyWorkspaceSize();
    void this.saveLayout();
  }

  scheduleSaveLayout(delay = 200) {
    this.cancelScheduledSave();
    this.saveTimer = setTimeout(() => {
      this.saveTimer = null;
      void this.saveLayout();
    }, delay);
  }

  cancelScheduledSave() {
    if (this.saveTimer === null)
      return;
    clearTimeout(this.saveTimer);
    this.saveTimer = null;
  }

  async saveLayout() {
    this.cancelScheduledSave();
    try {
      await this.persist();
      this.app?.setLayoutWarning('');
    } catch (error) {
      this.log.warn('layout.save_failed', { data: {
        operation: 'shell.saveLayout', phase: 'persist', sourceLocation: 'src/shell/controller.js',
        reasonCode: 'LAYOUT_SETTINGS_SAVE_FAILED', field: SETTINGS_KEY, expected: 'successful-json-write',
        actualType: error instanceof Error ? 'Error' : typeof error,
        result: 'layout_applied_not_saved', recoveryAction: 'retry_layout_save',
      } });
      this.app?.setLayoutWarning('布局已在当前窗口应用，但保存失败，重启后可能恢复旧布局。');
    }
  }

  dispose() {
    window.removeEventListener('resize', this.handleViewportChange);
    this.cancelViewportSync();
    this.cancelScheduledSave();
    if (this.handleHostKeyDown)
      document.removeEventListener('keydown', this.handleHostKeyDown);
    this.setBackgroundInert(false);
    this.safeAreaObserver?.disconnect();
    this.disposeHostKeyboardInset?.();
    this.disposeHostKeyboardInset = null;
    this.disposeFrameKeyboardInset?.();
    this.disposeFrameKeyboardInset = null;
    this.disposeLauncherDrag?.();
    this.disposeWorkspaceDrag?.();
    this.disposeWorkspaceResize?.();
    this.wandEntry?.dispose();
    this.wandEntry = null;
    this.themeBridge?.dispose();
    this.themeBridge = null;
    this.app?.unmount();
    this.launcher?.remove();
    this.overlay?.remove();
  }

  resetLayout() {
    this.settings.launcher = { desktop: null, mobile: null };
    this.settings.workspace = { position: null, size: DEFAULT_WORKSPACE_SIZE, mobile: defaultMobileWorkspace() };
    this.clearSettingsNotice('workspace.size');
    const safe = clampPoint(this.launcherPoint(), LAUNCHER_SIZE, LAUNCHER_SIZE, 8, 8, this.launcherBounds());
    this.launcher.style.setProperty('left', `${safe.x}px`, 'important');
    this.launcher.style.setProperty('top', `${safe.y}px`, 'important');
    this.clearSettingsNotice('workspace.mobile.mode');
    if (this.overlay.style.display !== 'none') this.applyWorkspaceSize();
    void this.saveLayout();
  }
}
