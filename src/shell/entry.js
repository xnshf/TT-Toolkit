// 外壳入口切换、提示文案与白名单诊断映射；不展开未知异常或宿主数据。
import { validateEntryMode } from '../kernel/settings.js';
import { ToolkitError } from '../kernel/errors.js';

const SETTINGS_NOTICE_MESSAGES = {
  'workspace.mobile.mode': '手机工作台模式包含无法识别的值，已回退为全屏。',
  theme: '主题设置包含无法识别的值，已回退为“跟随宿主”。请在下方重新选择主题。',
  entryMode: '入口方式设置包含无法识别的值，已回退为“悬浮球”。',
  'workspace.size': '工作台尺寸档位包含无法识别的值，已回退为“标准”。',
};

export function subscribeSettingsNotices(shell, listener) {
  const listeners = shell.settingsNoticeListeners ??= new Set();
  listeners.add(listener);
  return () => listeners.delete(listener);
}

export function notifySettingsNotices(shell) {
  for (const listener of shell.settingsNoticeListeners ?? [])
    listener();
}

export function settingsNoticeMessage(field) {
  return SETTINGS_NOTICE_MESSAGES[field] ?? '部分界面设置包含无法识别的值，已回退为默认值。';
}

export function hasSettingsNoticeField(field) {
  return Object.hasOwn(SETTINGS_NOTICE_MESSAGES, field);
}

export function entryRecoveryHint(error) {
  return error?.code === 'HOST_WAND_EXPORT_MISSING'
    ? '当前 TauriTavern 构建不提供魔棒菜单接口，请升级或更换宿主构建后重试。'
    : '请在“设置 / 界面与入口”重试，或重载宿主。';
}

const ENTRY_DIAGNOSTICS = {
  HOST_WAND_EXPORT_MISSING: { field: 'extensions.ensureExtensionsUiReady/showHideExtensionsMenu', expected: 'function', actualType: 'missing-function', recoveryAction: 'upgrade_or_replace_host_build' },
  HOST_WAND_DOM_MISSING: { field: '#extensionsMenu/#extensionsMenuButton', expected: 'existing-dom-elements', actualType: 'missing-element', recoveryAction: 'retry_settings_or_reload' },
  HOST_WAND_ENTRY_DUPLICATE: { field: '#tt-toolkit-wand-entry', expected: 'absent-before-mount', actualType: 'existing-element', recoveryAction: 'reload_host_then_retry' },
  ENTRY_SETTINGS_SAVE_FAILED: { field: 'shell-settings-v1', expected: 'successful-json-write', actualType: 'failed-write', recoveryAction: 'retry_settings_or_reload' },
};

export function entryFailureData(error) {
  if (Object.hasOwn(ENTRY_DIAGNOSTICS, error?.code))
    return { reasonCode: error.code, ...ENTRY_DIAGNOSTICS[error.code] };
  return {
    reasonCode: 'ENTRY_SETUP_FAILED',
    field: 'entryMode',
    expected: 'floating|wand|both',
    actualType: error instanceof Error ? 'Error' : typeof error,
    recoveryAction: 'retry_settings_or_reload',
  };
}

export function logEntryFailure(shell, error, phase, result) {
  // 恢复动作随原因区分：缺少宿主导出只能换宿主构建，重载宿主不会恢复。
  shell.log.warn('entry.failed', { data: {
    operation: 'shell.entry', phase, sourceLocation: 'src/shell/controller.js',
    ...entryFailureData(error),
    result,
    hostAbiVersion: shell.host.hostAbiVersion?.() ?? null,
  } });
}

// 悬浮球的 title 在触屏不可见，降级原因与恢复动作必须同时进入无障碍名称。
export function syncLauncherEntryAccessibility(shell) {
  const button = shell.launcherButton;
  if (!button)
    return;
  const warning = shell.entryWarning;
  button.title = warning || '打开 TT-Toolkit';
  button.setAttribute('aria-label', warning ? `打开 TT-Toolkit，${warning}` : '打开 TT-Toolkit');
}

export function markEntryWarning(shell, error) {
  shell.entryWarning = `魔棒入口暂不可用，已保留悬浮球供你打开工具箱。${entryRecoveryHint(error)}`;
  logEntryFailure(shell, error, 'initialize', 'floating_retained');
  syncLauncherEntryAccessibility(shell);
  shell.app?.showEntryWarningNotice?.(shell.entryWarning);
}

export function clearEntryWarning(shell) {
  shell.entryWarning = '';
  syncLauncherEntryAccessibility(shell);
  shell.app?.clearEntryWarningNotice?.();
}

export async function applyEntryMode(shell, mode, save = false) {
  validateEntryMode(mode);
  let prepared = shell.wandEntry;
  if (mode !== 'floating' && !prepared) {
    prepared = await shell.host.mountToolkitWandEntry(focusTarget => shell.openWorkbench(focusTarget));
  }
  if (save) {
    const previous = shell.settings.entryMode;
    shell.settings.entryMode = mode;
    try {
      await shell.persist();
    } catch {
      shell.settings.entryMode = previous;
      if (prepared !== shell.wandEntry) prepared?.dispose();
      throw new ToolkitError('ENTRY_SETTINGS_SAVE_FAILED', '入口设置保存失败，原入口已保留。请重试。');
    }
  }
  if (mode === 'floating') {
    shell.wandEntry?.dispose();
    shell.wandEntry = null;
  } else {
    shell.wandEntry = prepared;
  }
  shell.launcher.style.setProperty('display', mode === 'wand' ? 'none' : 'block', 'important');
  clearEntryWarning(shell);
}

export async function setEntryMode(shell, mode) {
  try {
    await applyEntryMode(shell, mode, true);
    shell.clearSettingsNotice('entryMode');
    shell.log.info('entry.changed', { data: { entryMode: mode, result: 'applied' } });
  } catch (error) {
    logEntryFailure(shell, error, 'change', 'previous_entry_retained');
    throw error;
  }
}
