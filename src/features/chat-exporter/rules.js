import { cleanWithRules } from '../chat-cleaner/rules.js';

function mergeIntervals(intervals) {
    const sorted = intervals.sort((left, right) => left[0] - right[0] || left[1] - right[1]);
    const merged = [];
    for (const interval of sorted) {
        const previous = merged.at(-1);
        if (!previous || interval[0] > previous[1])
            merged.push([...interval]);
        else
            previous[1] = Math.max(previous[1], interval[1]);
    }
    return merged;
}

export function includeWithRules(text, rules) {
    const intervals = [];
    let unmatchedStartCount = 0;
    let unmatchedEndCount = 0;
    let matchCount = 0;
    for (const rule of rules.filter(item => item.enabled)) {
        let cursor = 0;
        while (cursor <= text.length) {
            const start = text.indexOf(rule.start, cursor);
            const strayEnd = text.indexOf(rule.end, cursor);
            if (strayEnd !== -1 && (start === -1 || strayEnd < start)) {
                unmatchedEndCount += 1;
                cursor = strayEnd + rule.end.length;
                continue;
            }
            if (start === -1)
                break;
            const contentStart = start + rule.start.length;
            const end = text.indexOf(rule.end, contentStart);
            if (end === -1) {
                unmatchedStartCount += 1;
                break;
            }
            intervals.push([contentStart, end]);
            matchCount += 1;
            cursor = end + rule.end.length;
        }
    }
    const merged = mergeIntervals(intervals);
    return {
        text: merged.map(([start, end]) => text.slice(start, end)).join('\n\n'),
        matchCount,
        unmatchedStartCount,
        unmatchedEndCount,
        noMatch: matchCount === 0,
    };
}

export function excludeWithRules(text, rules) {
    const result = cleanWithRules(text, rules);
    return { ...result, noMatch: result.matchCount === 0 };
}

function stripMarkers(text, rules) {
    const markers = [];
    for (const rule of rules.filter(item => item.enabled)) {
        let cursor = 0;
        while (cursor < text.length) {
            const start = text.indexOf(rule.start, cursor);
            if (start < 0)
                break;
            const end = text.indexOf(rule.end, start + rule.start.length);
            if (end < 0)
                break;
            markers.push([start, start + rule.start.length], [end, end + rule.end.length]);
            cursor = end + rule.end.length;
        }
    }
    let cursor = 0;
    let result = '';
    for (const [start, end] of mergeIntervals(markers)) {
        result += text.slice(cursor, start);
        cursor = end;
    }
    return result + text.slice(cursor);
}

// 组合处理：先按顺序执行反选删除，再对结果做正选提取。
// 正选提取后一并去掉正选规则的标记本身，使嵌套的正选标记（如外层
// <a> 内的 <c>）只保留内部文本，不残留标签。
export function combineWithRules(text, includeRules, excludeRules) {
    const activeInclude = includeRules.filter(item => item.enabled);
    const activeExclude = excludeRules.filter(item => item.enabled);
    const excluded = activeExclude.length
        ? excludeWithRules(text, activeExclude)
        : { text, matchCount: 0, unmatchedStartCount: 0, unmatchedEndCount: 0, noMatch: true };
    const included = activeInclude.length
        ? includeWithRules(excluded.text, activeInclude)
        : { text: excluded.text, matchCount: 0, unmatchedStartCount: 0, unmatchedEndCount: 0, noMatch: false };
    return {
        text: activeInclude.length ? stripMarkers(included.text, activeInclude) : included.text,
        matchCount: excluded.matchCount + included.matchCount,
        unmatchedStartCount: excluded.unmatchedStartCount + included.unmatchedStartCount,
        unmatchedEndCount: excluded.unmatchedEndCount + included.unmatchedEndCount,
        noMatch: activeInclude.length ? included.noMatch : excluded.noMatch,
    };
}
