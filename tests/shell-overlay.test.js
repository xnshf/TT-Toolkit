import { describe, expect, it } from 'vitest';
import { readFileSync, readdirSync } from 'node:fs';

// style.css 会经 manifest.css 注入宿主文档；全局表单控件规则必须限定作用域或挂在插件自有类名下。
const cssFiles = readdirSync('src', { recursive: true })
    .map(path => String(path).replaceAll('\\', '/'))
    .filter(path => path.endsWith('.css'))
    .sort();

function stripComments(css) {
    return css.replace(/\/\*[\s\S]*?\*\//g, '');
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
function hasScope(selector) {
    const withoutNegation = selector.replace(/:not\([^()]*\)/g, '');
    return /\.[a-zA-Z_-]|#[a-zA-Z_-]|\[data-ttk-surface\b/.test(withoutNegation);
}
function targetsFormControl(selector) {
    const withoutNegation = selector.replace(/:not\([^()]*\)/g, '');
    return /(^|[\s>+~,(])(input|button|select|textarea)(?=$|[\s>+~,:.\[)])/.test(withoutNegation);
}

describe('stylesheet host isolation', () => {
    it('keeps generic form control rules scoped to the workbench surface or a plugin class', () => {
        const violations = [];
        for (const file of cssFiles) {
            const css = stripComments(readFileSync(`src/${file}`, 'utf8'));
            for (const rule of cssRules(css)) {
                for (const selector of rule.selectors) {
                    if (targetsFormControl(selector) && !hasScope(selector))
                        violations.push(`${file}: ${selector}`);
                }
            }
        }
        expect(violations).toEqual([]);
    });
});
