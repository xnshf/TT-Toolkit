import { afterEach, describe, expect, it } from 'vitest';
import { readFileSync, readdirSync } from 'node:fs';
import { HOST_THEME_ID, THEME_IDS, parseShellSettings, validateTheme } from '../src/kernel/settings.js';
import { THEMES, applyThemeDocument, themeById } from '../src/ui/theme.js';
import { createThemeBridge } from '../src/ui/theme-bridge.js';
import { ToolkitError } from '../src/kernel/errors.js';

const tokensCss = readFileSync('src/ui/tokens.css', 'utf8');
const stripComments = css => css.replace(/\/\*[\s\S]*?\*\//g, '');
const styleCss = stripComments(readFileSync('src/style.css', 'utf8'));
const cssFileSources = readdirSync('src', { recursive: true })
    .map(path => String(path).replaceAll('\\', '/'))
    .filter(path => path.endsWith('.css'))
    .sort()
    .map(path => ({ path, css: stripComments(readFileSync(`src/${path}`, 'utf8')) }));
const jsFileSources = readdirSync('src', { recursive: true })
    .map(path => String(path).replaceAll('\\', '/'))
    .filter(path => path.endsWith('.js'))
    .map(path => readFileSync(`src/${path}`, 'utf8'));

afterEach(() => {
    document.documentElement.removeAttribute('data-ttk-theme');
    document.documentElement.removeAttribute('style');
});

// 相对亮度与对比度：用于锁定“文字在它实际出现的底色上可读”。
function luminance(hex) {
    const channels = [0, 2, 4].map(index => parseInt(hex.slice(1 + index, 3 + index), 16) / 255)
        .map(value => (value <= 0.03928 ? value / 12.92 : ((value + 0.055) / 1.055) ** 2.4));
    return 0.2126 * channels[0] + 0.7152 * channels[1] + 0.0722 * channels[2];
}
function contrast(a, b) {
    const [bright, dark] = [luminance(a), luminance(b)].sort((x, y) => y - x);
    return (bright + 0.05) / (dark + 0.05);
}
function splitTopLevel(value) {
    const parts = [];
    let depth = 0;
    let current = '';
    for (const char of value) {
        if (char === '(' || char === '[')
            depth += 1;
        else if (char === ')' || char === ']')
            depth = Math.max(0, depth - 1);
        if (char === ',' && depth === 0) {
            parts.push(current.trim());
            current = '';
        }
        else {
            current += char;
        }
    }
    if (current.trim())
        parts.push(current.trim());
    return parts;
}
function cssRules(css) {
    return [...css.matchAll(/([^{}]+)\{([^{}]*)\}/g)].map(match => ({
        selectors: splitTopLevel(match[1]),
        body: match[2],
    }));
}
function declarationsOf(body) {
    return body.split(';').map(part => {
        const colon = part.indexOf(':');
        if (colon === -1)
            return null;
        return {
            property: part.slice(0, colon).trim().toLowerCase(),
            value: part.slice(colon + 1).trim(),
        };
    }).filter(Boolean);
}
// 非颜色属性中的 #/字面色值只是遮罩 alpha 或资源文本，不作为配色检查对象。
const NON_COLOR_PROPERTIES = new Set(['mask-image', '-webkit-mask-image']);
const LITERAL_COLOR = /(#[0-9a-f]{3,8}\b|\b(?:rgb|rgba|hsl|hsla|hwb|oklch|oklab|lch|lab|color)\(|\b(?:white|black|red|green|blue|gray|grey|silver|maroon|olive|lime|aqua|teal|navy|fuchsia|purple|yellow|orange)\b)/i;
const STATUS_TEXT_COLOR = /^var\(\s*--ttk-(?:accent|success|warning|info|danger)\s*(?:,[^)]*)?\)$/;
function specificity(selector) {
    const withoutWhere = selector.replace(/:where\([^()]*\)/g, ' ');
    const ids = (withoutWhere.match(/#[a-zA-Z0-9_-]+/g) || []).length;
    const classes = (withoutWhere.match(/\.[a-zA-Z0-9_-]+/g) || []).length
        + (withoutWhere.match(/\[[^\]]*\]/g) || []).length
        + (withoutWhere.match(/:(?!:)[a-zA-Z-]+/g) || []).length;
    const elements = (withoutWhere
        .replace(/\[[^\]]*\]/g, ' ')
        .replace(/\.[a-zA-Z0-9_-]+/g, ' ')
        .replace(/#[a-zA-Z0-9_-]+/g, ' ')
        .replace(/:[a-zA-Z-]+/g, ' ')
        .match(/\b[a-zA-Z][a-zA-Z0-9-]*\b/g) || []).length;
    return [ids, classes, elements];
}
function compareSpecificity(a, b) {
    for (let index = 0; index < 3; index++) {
        if (a[index] !== b[index])
            return a[index] - b[index];
    }
    return 0;
}
function paletteOf(themeId) {
    const block = new RegExp(`:root\\[data-ttk-theme="${themeId}"\\]\\s*\\{([\\s\\S]*?)\\n\\}`).exec(tokensCss);
    if (!block)
        return null;
    const palette = {};
    for (const match of block[1].matchAll(/(--ttk-[a-z0-9-]+):\s*(#[0-9a-fA-F]{6})\s*;/g))
        palette[match[1]] = match[2].toLowerCase();
    return palette;
}

describe('theme palette readability', () => {
    // 这些是实际会同时出现在屏幕上的“文字 / 底色”组合。
    const REQUIRED_PAIRS = [
        ['正文/画布', '--ttk-text', '--ttk-bg'],
        ['正文/面板', '--ttk-text', '--ttk-panel'],
        ['正文/卡片', '--ttk-text', '--ttk-card'],
        ['正文/凹陷', '--ttk-text', '--ttk-inset'],
        ['强调按钮反白', '--ttk-accent-contrast', '--ttk-accent'],
        ['危险按钮反白', '--ttk-danger-contrast', '--ttk-danger'],
    ];

    it('covers every non-host theme with a literal palette', () => {
        for (const theme of THEMES) {
            if (theme.id === HOST_THEME_ID)
                continue;
            expect(paletteOf(theme.id), `${theme.id} 缺少可解析的色板`).not.toBeNull();
        }
    });

    it('keeps every text/surface pair at or above the AA 4.5:1 floor', () => {
        const failures = [];
        for (const theme of THEMES) {
            if (theme.id === HOST_THEME_ID)
                continue;
            const palette = paletteOf(theme.id);
            for (const [label, foreground, background] of REQUIRED_PAIRS) {
                const ratio = contrast(palette[foreground], palette[background]);
                if (ratio < 4.5)
                    failures.push(`${theme.id} ${label}: ${ratio.toFixed(2)}:1`);
            }
        }
        expect(failures).toEqual([]);
    });

    it('keeps muted secondary text at or above the AA 4.5:1 floor on every surface', () => {
        const failures = [];
        for (const theme of THEMES) {
            if (theme.id === HOST_THEME_ID)
                continue;
            const palette = paletteOf(theme.id);
            if (!/^#[0-9a-f]{6}$/.test(palette['--ttk-muted'] ?? '')) {
                failures.push(`${theme.id} 缺少固定的 --ttk-muted 字面色`);
                continue;
            }
            for (const surface of ['--ttk-bg', '--ttk-panel', '--ttk-card', '--ttk-inset']) {
                const ratio = contrast(palette['--ttk-muted'], palette[surface]);
                if (ratio < 4.5)
                    failures.push(`${theme.id} muted/${surface}: ${ratio.toFixed(2)}:1`);
            }
        }
        expect(failures).toEqual([]);
    });
});

describe('stylesheet host isolation', () => {
    it('keeps the eyebrow label readable instead of using accent as text', () => {
        const rule = cssRules(styleCss).find(item => item.selectors.includes('.eyebrow'));
        expect(rule, '缺少 .eyebrow 规则').toBeTruthy();
        const color = /(?:^|[;\s])color\s*:\s*([^;]+)/.exec(rule.body)?.[1].trim();
        const token = /^var\((--ttk-[a-z0-9-]+)\)$/.exec(color ?? '')?.[1];
        expect(token, `.eyebrow 必须使用不透明的语义文字令牌，实际：${color}`).toBeTruthy();
        const failures = [];
        for (const theme of THEMES) {
            if (theme.id === HOST_THEME_ID)
                continue;
            const palette = paletteOf(theme.id);
            if (!(token in palette)) {
                failures.push(`${theme.id} ${token} 无字面色值，无法校验对比度`);
                continue;
            }
            for (const surface of ['--ttk-bg', '--ttk-panel']) {
                const ratio = contrast(palette[token], palette[surface]);
                if (ratio < 4.5)
                    failures.push(`${theme.id} .eyebrow ${token}/${surface}: ${ratio.toFixed(2)}:1`);
            }
        }
        expect(failures).toEqual([]);
    });

    it('keeps generic button typography below component font-size rules', () => {
        const rules = cssRules(styleCss);
        const genericButton = /^(?::where\(html\[data-ttk-surface\]\)|html\[data-ttk-surface\])\s+button$/;
        const genericRules = rules.filter(rule => rule.selectors.some(selector => genericButton.test(selector))
            && /(?:^|[;\s])font(?:-size)?\s*:/.test(rule.body));
        expect(genericRules.length).toBeGreaterThan(0);
        const overrides = [];
        for (const selector of ['.workbench-titlebar button', '.workbench-resize-handle']) {
            for (const rule of genericRules) {
                for (const genericSelector of rule.selectors.filter(item => genericButton.test(item))) {
                    if (compareSpecificity(specificity(genericSelector), specificity(selector)) >= 0)
                        overrides.push(`${genericSelector} 盖过 ${selector}`);
                }
            }
            const declaresIconSize = rules.some(rule => rule.selectors.includes(selector)
                && /(?:^|[;\s])font-size\s*:\s*20px/.test(rule.body));
            expect(declaresIconSize, `${selector} 应声明 20px 图标字号`).toBe(true);
        }
        expect(overrides).toEqual([]);
    });

    it('keeps color-scheme declarations scoped to the workbench surface', () => {
        const violations = [];
        for (const { path, css } of cssFileSources) {
            for (const rule of cssRules(css)) {
                if (!/(?:^|[;\s])color-scheme\s*:/.test(rule.body))
                    continue;
                if (rule.selectors.some(selector => !selector.startsWith('html[data-ttk-surface]')))
                    violations.push(`${path}: ${rule.selectors.join(', ')}`);
            }
        }
        expect(violations).toEqual([]);
    });

    it('forbids literal colors outside the token layer', () => {
        const violations = [];
        for (const { path, css } of cssFileSources) {
            if (path === 'ui/tokens.css')
                continue;
            for (const rule of cssRules(css)) {
                for (const { property, value } of declarationsOf(rule.body)) {
                    if (NON_COLOR_PROPERTIES.has(property))
                        continue;
                    const inspected = value.replace(/url\([^)]*\)/g, '');
                    if (LITERAL_COLOR.test(inspected))
                        violations.push(`${path}: ${rule.selectors.join(', ')} -> ${property}: ${value}`);
                }
            }
        }
        expect(violations).toEqual([]);
    });

    it('forbids accent and status tokens as text color', () => {
        const violations = [];
        for (const { path, css } of cssFileSources) {
            for (const rule of cssRules(css)) {
                for (const { property, value } of declarationsOf(rule.body)) {
                    if (property !== 'color' && property !== '-webkit-text-fill-color')
                        continue;
                    const trimmed = value.replace(/\s*!important\s*$/i, '').trim();
                    if (STATUS_TEXT_COLOR.test(trimmed))
                        violations.push(`${path}: ${rule.selectors.join(', ')} -> ${property}: ${value}`);
                }
            }
        }
        expect(violations).toEqual([]);
    });

    it('declares no unused design tokens', () => {
        const declared = [...new Set([...tokensCss.matchAll(/(--ttk-[a-z0-9-]+)\s*:/g)].map(match => match[1]))].sort();
        const referenced = new Set();
        for (const { css } of cssFileSources)
            for (const match of css.matchAll(/var\(\s*(--ttk-[a-z0-9-]+)/g))
                referenced.add(match[1]);
        // 宿主通道与动态变量由 JS 以字符串名称读写，也要计入引用。
        for (const js of jsFileSources)
            for (const match of js.matchAll(/--ttk-[a-z0-9-]+(?![a-z0-9-])/g))
                referenced.add(match[0]);
        expect(declared.filter(token => !referenced.has(token))).toEqual([]);
    });
});

describe('theme registry contract', () => {
    it('keeps the display registry aligned with the kernel id order and dark-before-light grouping', () => {
        expect(THEMES.map(theme => theme.id)).toEqual([...THEME_IDS]);
        const grouped = THEMES.filter(theme => theme.scheme === 'dark' || theme.scheme === 'light')
            .map(theme => theme.scheme);
        expect(grouped).toEqual([...grouped].sort((left, right) => (left === 'dark' ? 0 : 1) - (right === 'dark' ? 0 : 1)));
    });

    it('rejects unknown theme ids instead of silently guessing', () => {
        expect(() => validateTheme('neon')).toThrow(ToolkitError);
        expect(validateTheme('midnight')).toBe('midnight');
    });

    it('falls back to safe defaults and reports each unrecognized enum instead of guessing', () => {
        const base = parseShellSettings(undefined);
        expect(base.theme).toBe(HOST_THEME_ID);

        // 旧版 v1 未存储 theme：补齐为“跟随宿主”，不算异常。
        const withoutTheme = { ...base };
        delete withoutTheme.theme;
        const issues = [];
        expect(parseShellSettings(withoutTheme, issue => issues.push(issue)).theme).toBe(HOST_THEME_ID);
        expect(issues).toEqual([]);

        expect(parseShellSettings({ ...base, theme: 'slate' }).theme).toBe('slate');

        // 取值异常只影响观感：回退到安全默认并上报，不阻断工具箱启动。
        const reported = [];
        const degraded = parseShellSettings({ ...base, theme: 'neon' }, issue => reported.push(issue));
        expect(degraded.theme).toBe(HOST_THEME_ID);
        expect(reported).toEqual([{
            field: 'theme',
            expected: [...THEME_IDS].join('|'),
            actualType: 'string',
            fallback: HOST_THEME_ID,
        }]);
        // 不记录原始取值，只记录字段、期望集合与类型。
        expect(JSON.stringify(reported)).not.toContain('neon');
    });
});

describe('applying a theme to a document', () => {
    it('writes the theme attribute and the resolved color scheme', () => {
        applyThemeDocument(document, 'midnight', 'light');
        expect(document.documentElement.dataset.ttkTheme).toBe('midnight');
        expect(document.documentElement.style.colorScheme).toBe('dark');
    });

    it('resolves the host theme scheme from the host instead of hardcoding one', () => {
        applyThemeDocument(document, HOST_THEME_ID, 'light');
        expect(document.documentElement.style.colorScheme).toBe('light');
        applyThemeDocument(document, HOST_THEME_ID, 'dark');
        expect(document.documentElement.style.colorScheme).toBe('dark');
    });

    it('leaves the host document color-scheme untouched when asked to', () => {
        document.documentElement.style.colorScheme = 'only light';
        applyThemeDocument(document, 'latte', 'dark', { colorScheme: false });
        expect(document.documentElement.dataset.ttkTheme).toBe('latte');
        expect(document.documentElement.style.colorScheme).toBe('only light');
    });

    it('exposes a fallback theme for unknown ids without throwing', () => {
        expect(themeById('missing').id).toBe(HOST_THEME_ID);
    });
});

describe('host token bridge', () => {
    it('does not pollute the document it reads from when source and target are the same', () => {
        const bridge = createThemeBridge(document);
        const snapshot = bridge.read();
        expect(['dark', 'light']).toContain(snapshot.scheme);
        // 宿主文档内变量本就能解析，写内联值会污染宿主根节点。
        expect(document.documentElement.style.getPropertyValue('--ttk-host-body')).toBe('');
        bridge.dispose();
    });
});
