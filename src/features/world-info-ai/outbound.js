// Safe, key-free summary shared by enable confirmations and the persistent status notice.
export function decisionOutboundSummary(state) {
    const rounds = state?.settings?.historyRounds ?? 3;
    const selected = state?.settings?.presetId ?? state?.activePresetId;
    const model = state?.presetOptions?.find(item => item.id === selected)?.model ?? '未选择';
    return `每轮支持的生成会把最近 ${rounds} 轮对话、当前聊天挂载的常驻世界书正文与接管条件发送到所选模型服务（模型：${model}；连接地址与密钥在“设置 / 模型服务”管理），可能产生费用；不重试，不在后台自动测试。`;
}

export function enabledMountedWorldNames(state) {
    return (state?.activeWorlds ?? []).filter(world => world.routerEnabled).map(world => world.name);
}
