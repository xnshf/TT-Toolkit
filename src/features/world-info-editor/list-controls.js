import { actionButton, createPagerBar, h } from '../../ui/dom.js';
import { searchField } from '../../ui/search-field.js';

const SEARCH_DEBOUNCE_MS = 200;

export function createListControls({ runtime, view, target, renderCards }) {
    let searchTimer = null;
    let currentPager = null;

    function rerenderCards() {
        const list = target.querySelector('.wie-card-list');
        if (list && currentPager)
            renderCards(list, currentPager);
    }

    function renderSearchAndFilter() {
        const state = runtime.state;
        const applySearch = (value, { immediate = false } = {}) => {
            runtime.setSearchQuery(value);
            view.listPage = 0;
            view.listScrollTop = 0;
            updateClear();
            if (searchTimer) {
                clearTimeout(searchTimer);
                searchTimer = null;
            }
            const refresh = () => {
                searchTimer = null;
                const list = target.querySelector('.wie-card-list');
                if (list)
                    list.scrollTop = 0;
                rerenderCards();
            };
            if (immediate || value === '')
                refresh();
            else
                searchTimer = setTimeout(refresh, SEARCH_DEBOUNCE_MS);
        };
        const searchInput = searchField({
            value: state.searchQuery,
            placeholder: '搜索标题、关键词或正文…',
            ariaLabel: '搜索世界书条目',
            dataset: { control: 'search' },
            onQuery: applySearch,
            onEnter: value => applySearch(value, { immediate: true }),
        });

        const clearBtn = h('button', {
            type: 'button',
            className: 'wie-search-clear',
            text: '×',
            attrs: { 'aria-label': '清空搜索', title: '清空搜索' },
        });
        clearBtn.addEventListener('click', () => {
            searchInput.value = '';
            searchInput.dispatchEvent(new Event('input'));
            searchInput.focus();
        });
        const updateClear = () => clearBtn.toggleAttribute('hidden', !searchInput.value);
        updateClear();

        const chips = [
            ['all', '全部'],
            ['constant', '常驻'],
            ['active', '已启用'],
            ['disabled', '已禁用'],
            ['depth', '@深度'],
            ['image', '含图片'],
        ].map(([key, label]) => actionButton(label, () => {
            view.listPage = 0;
            view.listScrollTop = 0;
            runtime.setFilter(key);
        }, { className: `wie-chip${state.filter === key ? ' active' : ''}` }));

        return h('div', { className: 'wie-list-header' },
            h('div', { className: 'wie-search-box' },
                h('span', { className: 'wie-search-icon', text: '🔍', attrs: { 'aria-hidden': 'true' } }),
                searchInput,
                clearBtn,
            ),
            h('div', { className: 'wie-filter-chips' }, chips),
        );
    }

    function renderCardList() {
        const cardList = h('div', { className: 'wie-card-list' });
        const pager = createPagerBar({
            onPrevious: () => { view.listPage -= 1; view.listScrollTop = 0; cardList.scrollTop = 0; renderCards(cardList, pager); },
            onNext: () => { view.listPage += 1; view.listScrollTop = 0; cardList.scrollTop = 0; renderCards(cardList, pager); },
        });
        pager.element.classList.add('wie-pager');
        currentPager = pager;
        renderCards(cardList, pager);
        return { cardList, pagerElement: pager.element };
    }

    function cancelPendingSearch() {
        if (searchTimer) {
            clearTimeout(searchTimer);
            searchTimer = null;
        }
    }

    function dispose() {
        cancelPendingSearch();
        currentPager = null;
    }

    return { renderSearchAndFilter, renderCardList, cancelPendingSearch, dispose };
}
