export function h(tag, properties = {}, ...children) {
    const node = document.createElement(tag);
    for (const [key, value] of Object.entries(properties)) {
        if (value === undefined || value === null || value === false)
            continue;
        if (key === 'className')
            node.className = value;
        else if (key === 'text')
            node.textContent = value;
        else if (key === 'dataset')
            Object.assign(node.dataset, value);
        else if (key === 'attrs')
            for (const [name, attribute] of Object.entries(value))
                node.setAttribute(name, String(attribute));
        // ariaLabel 走属性通道：它既不是 DOM 属性，也不是合法的 JS 属性名，
        // 直接 setAttribute('ariaLabel') 会写成 arialabel，读屏器读不到。
        else if (key === 'ariaLabel')
            node.setAttribute('aria-label', String(value));
        else if (key === 'on')
            for (const [event, listener] of Object.entries(value))
                node.addEventListener(event, listener);
        else if (key in node)
            node[key] = value;
        else
            node.setAttribute(key, String(value));
    }
    const append = child => {
        if (Array.isArray(child))
            child.forEach(append);
        else if (child instanceof Node)
            node.append(child);
        else if (child !== undefined && child !== null && child !== false)
            node.append(document.createTextNode(String(child)));
    };
    children.forEach(append);
    return node;
}

export function actionButton(text, onClick, options = {}) {
    return h('button', { type: 'button', text, on: { click: onClick }, ...options });
}

// 统一分页条：实时视图可以更新页码而不更换按钮。
export function createPagerBar({ onPrevious, onNext }) {
    const previous = actionButton('上一页', onPrevious);
    const next = actionButton('下一页', onNext);
    const label = h('span');
    return {
        element: h('div', { className: 'pager' }, previous, label, next),
        update(page, pageCount) {
            const text = `${page + 1} / ${pageCount}`;
            if (label.textContent !== text)
                label.textContent = text;
            if (previous.disabled !== (page === 0))
                previous.disabled = page === 0;
            if (next.disabled !== (page + 1 >= pageCount))
                next.disabled = page + 1 >= pageCount;
        },
    };
}

export function pagerBar({ page, pageCount, onPrevious, onNext }) {
    const pager = createPagerBar({ onPrevious, onNext });
    pager.update(page, pageCount);
    return pager.element;
}

// 横向滚动容器两端的渐隐提示:滚动未到端点时对应侧出现渐隐。
// 返回 update 以便内容替换(如导航重渲染)后重新判定,窗口尺寸变化由 ResizeObserver 覆盖。
export function bindScrollFade(element) {
    const update = () => {
        const max = element.scrollWidth - element.clientWidth;
        element.classList.toggle('fade-left', element.scrollLeft > 1);
        element.classList.toggle('fade-right', element.scrollLeft < max - 1);
    };
    element.addEventListener('scroll', update, { passive: true });
    if (typeof ResizeObserver === 'function') {
        const observer = new ResizeObserver(update);
        observer.observe(element);
    }
    update();
    return update;
}

// 统一功能页头：标题与主开关同行，说明独立通栏，避免窄屏把开关挤到描述下方。
export function featureHeader({ eyebrow = '', title, description = '', toggle = null }) {
    const titleBlock = h('div', { className: 'feature-header-title' },
        eyebrow ? h('p', { className: 'eyebrow', text: eyebrow }) : null,
        h('h2', { text: title }),
    );
    let control = null;
    if (toggle) {
        const input = toggle.input ?? h('input', {
            type: 'checkbox',
            checked: Boolean(toggle.checked),
            disabled: Boolean(toggle.disabled),
            dataset: toggle.control ? { control: toggle.control } : undefined,
        });
        if (!input.hasAttribute('role'))
            input.setAttribute('role', 'switch');
        if (toggle.onChange)
            input.addEventListener('change', () => toggle.onChange(input.checked, input));
        const labelNode = toggle.label instanceof Node
            ? toggle.label
            : h('span', { text: toggle.label ?? (input.checked ? '已启用' : '未启用') });
        if (labelNode instanceof Element)
            labelNode.classList.add('master-toggle-label');
        control = h('label', { className: 'master-toggle' }, labelNode, input);
    }
    return h('header', { className: 'feature-header' },
        h('div', { className: 'feature-header-top' }, titleBlock, control),
        description ? h('p', { className: 'feature-description', text: description }) : null,
    );
}

// 统一页内标签栏：窄容器横向溢出时显示边缘渐隐提示。
export function featureTabs(tabs, { active, onSelect, ariaLabel = '' }) {
    const nav = h('nav', {
        className: 'feature-tabs',
        attrs: ariaLabel ? { 'aria-label': ariaLabel } : undefined,
    }, tabs.map(([id, label]) => actionButton(label, () => onSelect(id), {
        className: active === id ? 'active' : '',
        dataset: { control: `tab-${id}` },
    })));
    bindScrollFade(nav);
    return nav;
}

export function callout(text, kind = '') {
    return h('div', { className: `callout${kind ? ` ${kind}` : ''}`, text });
}
