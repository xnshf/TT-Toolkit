function singleLine(value, fallback) {
    const text = String(value ?? '').replace(/[\r\n]+/g, ' ').replace(/\s+/g, ' ').trim();
    return text || fallback;
}

function escapeMarkdownInline(value) {
    return singleLine(value, '').replace(/([\\\`*_{}\[\]<>])/g, '\\$1');
}

function escapeMarkdownLine(line) {
    if (/^ {0,3}<(?:!--|\/?[A-Za-z][A-Za-z0-9-]*(?=[\s/>]|$))/.test(line))
        return line.replace(/^( {0,3})</, '$1\\<');
    if (line.includes('|')) {
        const trimmed = line.trim();
        const cells = trimmed.split('|');
        if (cells[0] === '')
            cells.shift();
        if (cells.at(-1) === '')
            cells.pop();
        if (cells.length > 0 && cells.every(cell => /^:?-+:?$/.test(cell.trim())))
            return line.replace(/([|:-])/g, '\\$1');
    }
    const fence = line.match(/^( {0,3})(`{3,}|~{3,})/);
    if (fence)
        return `${fence[1]}${fence[2].replace(/./g, '\\$&')}${line.slice(fence[0].length)}`;
    if (/^ {0,3}#{1,6}(?=[ \t]|$)/.test(line))
        return line.replace(/^( {0,3})#/, '$1\\#');
    if (/^ {0,3}>/.test(line))
        return line.replace(/^( {0,3})>/, '$1\\>');
    if (/^ {0,3}[-+*](?=[ \t]|$)/.test(line))
        return line.replace(/^( {0,3})([-+*])/, '$1\\$2');
    const ordered = line.match(/^( {0,3}\d{1,9})([.)])(?=[ \t]|$)/);
    if (ordered)
        return `${ordered[1]}\\${ordered[2]}${line.slice(ordered[0].length)}`;
    if (/^ {0,3}(?:=+|-+)[ \t]*$/.test(line)
        || /^ {0,3}(?:(?:-[ \t]*){3,}|(?:\*[ \t]*){3,}|(?:_[ \t]*){3,})[ \t]*$/.test(line))
        return line.replace(/^( {0,3})/, '$1\\');
    return line;
}

export function escapeMarkdownBody(text) {
    if (typeof text !== 'string')
        return text;
    return text.split(/(\r\n|\n|\r)/).map((part, index) => index % 2 === 0 ? escapeMarkdownLine(part) : part).join('');
}

export function formatMessageBody(text, format) {
    return format === 'markdown' ? escapeMarkdownBody(text) : text;
}

export function exportSpeaker(item, anonymous) {
    if (anonymous)
        return item.role === 'user' ? '用户' : '助手';
    return singleLine(item.name, item.role === 'user' ? '用户' : '助手');
}

export function serializeChatDocument(plan, options) {
    const title = singleLine(options?.title, '聊天记录');
    const format = options?.format ?? plan.settings.format;
    if (!['markdown', 'text'].includes(format))
        throw new TypeError('不支持的聊天文档格式');
    const blocks = plan.items.map((item, index) => {
        const speaker = exportSpeaker(item, plan.settings.anonymous);
        if (format === 'markdown')
            return `## 消息 ${index + 1}\n\n> **${escapeMarkdownInline(speaker)}**\n\n${formatMessageBody(item.text, 'markdown')}`;
        return `消息 ${index + 1}\n[${singleLine(speaker, '未知')}]\n${item.text}`;
    });
    const heading = format === 'markdown' ? `# ${escapeMarkdownInline(title)}` : title;
    return `${heading}\n\n${blocks.join('\n\n')}\n`;
}

export function chatDocumentFilename(titleInput, format, date = new Date()) {
    const title = singleLine(titleInput, '聊天记录')
        .split('')
        .map(character => character.charCodeAt(0) < 32 ? ' ' : character)
        .join('')
        .replace(/[<>:"/\\|?*]/g, ' ')
        .replace(/\s+/g, ' ')
        .trim()
        .slice(0, 48) || '聊天记录';
    const pad = value => String(value).padStart(2, '0');
    const stamp = `${date.getFullYear()}${pad(date.getMonth() + 1)}${pad(date.getDate())}-${pad(date.getHours())}${pad(date.getMinutes())}${pad(date.getSeconds())}`;
    return `${title}-${stamp}.${format === 'markdown' ? 'md' : 'txt'}`;
}
