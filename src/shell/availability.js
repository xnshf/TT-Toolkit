import { CAPABILITY_LABELS } from '../kernel/capabilities.js';
import { errorKind } from '../kernel/errors.js';

function knownCapabilityIds(error) {
    const raw = error?.context?.capabilities;
    return Array.isArray(raw)
        ? raw.filter(id => typeof id === 'string' && Object.hasOwn(CAPABILITY_LABELS, id))
        : [];
}

export function markRuntimeUnavailable(shell, featureId, phase, error) {
    shell.runtimeUnavailable[featureId] = true;
    shell.log.warn('feature.activation_failed', { data: {
        featureId, operation: 'feature.activate', phase, sourceLocation: 'src/shell/controller.js',
        reasonCode: 'FEATURE_ACTIVATE_FAILED', field: `features.${featureId}`,
        expected: 'feature-activate-resolves', ...errorKind(error),
        result: 'preference_retained_runtime_unavailable', recoveryAction: 'retry_activation_from_navigation',
    } });
}

export function markCapabilityUnavailable(shell, featureId, phase, error) {
    const missingCapabilities = knownCapabilityIds(error);
    shell.runtimeUnavailable[featureId] = { reason: 'capability', capabilities: missingCapabilities };
    shell.log.warn('feature.capability_unavailable', { data: {
        featureId, operation: 'feature.activate', phase, sourceLocation: 'src/kernel/features.js:activate',
        reasonCode: 'HOST_CAPABILITY_MISSING', field: `features.${featureId}`, expected: 'host-capabilities',
        actualType: 'missing-capability', missingCapabilities,
        result: 'preference_retained_feature_unavailable', recoveryAction: 'upgrade_or_replace_host_build',
    } });
}

export function recordActivationFailure(shell, featureId, phase, error) {
    if (error?.code === 'HOST_CAPABILITY_MISSING')
        markCapabilityUnavailable(shell, featureId, phase, error);
    else
        markRuntimeUnavailable(shell, featureId, phase, error);
}
