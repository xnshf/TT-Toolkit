import { h } from '../../ui/dom.js';
import { searchField } from '../../ui/search-field.js';
import { option, optionUpdater } from './log-dom.js';

export function createLogToolbar({ view, featureCatalog, onFilterChange, onSessionChange }) {
    const features = h('select', { dataset: { control: 'feature-filter' }, attrs: { 'aria-label': '按功能筛选日志' } },
        option('', '全部功能', !view.featureFilter),
        featureCatalog.map(feature => option(feature.id, feature.label, view.featureFilter === feature.id)),
    );
    features.addEventListener('change', () => { view.featureFilter = features.value; onFilterChange(); });
    const sessions = h('select', { dataset: { control: 'session-filter' }, ariaLabel: '选择日志会话' });
    sessions.addEventListener('change', () => {
        view.selectedSession = sessions.value;
        onSessionChange(sessions.value);
    });
    const source = h('select', { dataset: { control: 'source-filter' }, ariaLabel: '按来源筛选日志' });
    source.addEventListener('change', () => { view.sourceFilter = source.value; onFilterChange(); });
    const search = searchField({
        value: view.search,
        placeholder: '搜索事件或数据',
        ariaLabel: '搜索日志事件或数据',
        dataset: { control: 'search' },
        onQuery: value => { view.search = value; onFilterChange(); },
    });
    return {
        element: h('div', { className: 'log-toolbar' }, features, sessions, source, search),
        updateSessions: optionUpdater(sessions, '全部会话'),
        updateSources: optionUpdater(source, '全部来源'),
    };
}
