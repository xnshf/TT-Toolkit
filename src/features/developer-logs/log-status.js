// 日志运行状态到界面提示的映射：区分钟题库契约失败、宿主 ABI 缺失与运行期启动失败。
export function hostRuntimeIssues({ hostFrontendStatus: host, configurationError, legacyLogsDetected, persistenceError }) {
    const issues = [];
    if (host?.phase === 'degraded') {
        issues.push({ kind: 'warning', message: `宿主日志流已停止：${host.message || '运行期宿主日志契约错误'}。当前会话继续记录 TT-Toolkit 自身事件，不会自动重连；请关闭后重新启用日志。` });
    }
    else if (host?.phase === 'unavailable') {
        if (host.code === 'HOST_FRONTEND_LOGS_MISSING')
            issues.push({ kind: 'danger', retry: true, message: `宿主前端日志 ABI 不可用：${host.message}。请升级或更换 TauriTavern 构建；重载宿主不会恢复。日志功能已停用，其它工具不受影响。` });
        else
            issues.push({ kind: 'danger', retry: true, message: `宿主前端日志契约失败（${host.code || '未知原因'}）：${host.message}。日志功能已停用，其它工具不受影响；可点击“重新探测”重试。` });
    }
    else if (host?.phase === 'start_failed') {
        issues.push({ kind: 'warning', retry: true, message: `日志启动失败：${host.message}。日志功能未启用，其它工具不受影响。请检查日志存储；若索引或存储写入失败，可在“会话与设置”清空日志后重试。` });
    }
    if (configurationError)
        issues.push({ kind: 'danger', message: `日志设置损坏：${configurationError}` });
    if (legacyLogsDetected)
        issues.push({ kind: 'danger', message: '检测到旧版日志结构。旧日志不会被推断归类；请清空日志后重新启用记录。' });
    if (persistenceError)
        issues.push({ kind: 'danger', message: persistenceError });
    return issues;
}
