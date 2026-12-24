/** Split assistant text into plain text and strict video timecode tokens. */
export function splitTimecodeText(value) {
    const text = String(value ?? '');
    const pattern = /(?<![\d:])((?:\d{1,2}:)?[0-5]?\d:[0-5]\d(?:\.\d{1,2})?)(?![\d:])/g;
    const parts = [];
    let cursor = 0;
    for (const match of text.matchAll(pattern)) {
        const index = match.index ?? 0;
        if (index > cursor) parts.push({ type: 'text', value: text.slice(cursor, index) });
        const token = match[1];
        const fields = token.split(':').map(Number);
        const seconds = fields.length === 3
            ? fields[0] * 3600 + fields[1] * 60 + fields[2]
            : fields[0] * 60 + fields[1];
        parts.push({ type: 'timecode', value: token, seconds });
        cursor = index + token.length;
    }
    if (cursor < text.length) parts.push({ type: 'text', value: text.slice(cursor) });
    return parts.length ? parts : [{ type: 'text', value: text }];
}
