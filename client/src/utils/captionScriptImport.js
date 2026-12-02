import { unzipSync, strFromU8 } from 'fflate';

const MAX_FILE_BYTES = 2 * 1024 * 1024;
const MAX_SCRIPT_CHARS = 24_000;

function cleanText(text) {
    return String(text || '')
        .split(String.fromCharCode(0)).join('')
        .replace(/\r\n?/g, '\n')
        .replace(/[\t\u00a0 ]+\n/g, '\n')
        .replace(/\n{3,}/g, '\n\n')
        .trim();
}

function extractRtf(text) {
    let output = '';
    let skip = 0;
    let depth = 0;
    for (let i = 0; i < text.length; i += 1) {
        const char = text[i];
        if (char === '{') { depth += 1; continue; }
        if (char === '}') { depth = Math.max(0, depth - 1); continue; }
        if (char !== '\\') {
            if (skip === 0 && char !== '\n' && char !== '\r') output += char;
            continue;
        }
        const next = text[i + 1];
        if (next === "'" && /^[\da-f]{2}$/i.test(text.slice(i + 2, i + 4))) {
            output += new TextDecoder('windows-1252').decode(new Uint8Array([parseInt(text.slice(i + 2, i + 4), 16)]));
            i += 3;
            continue;
        }
        if (next === '\\' || next === '{' || next === '}') {
            if (skip === 0) output += next;
            i += 1;
            continue;
        }
        const match = text.slice(i + 1).match(/^([a-z]+)(-?\d+)? ?/i);
        if (!match) { i += 1; continue; }
        i += match[0].length;
        const command = match[1].toLowerCase();
        const parameter = match[2] == null ? null : Number(match[2]);
        if (command === 'ansicpg') continue;
        if (command === 'uc') { skip = Math.max(0, parameter || 0); continue; }
        if (command === 'u' && Number.isFinite(parameter)) {
            if (skip === 0) output += String.fromCharCode(parameter < 0 ? parameter + 65536 : parameter);
            const fallback = text.slice(i).match(/^[^\\{}]*/)?.[0] || '';
            i += Math.min(skip, fallback.length);
            continue;
        }
        if (['par', 'line'].includes(command)) output += '\n';
        else if (command === 'tab') output += '\t';
        // Skip destinations such as font/color tables, pictures and metadata.
        if (['fonttbl', 'colortbl', 'stylesheet', 'info', 'pict', 'object', 'header', 'footer'].includes(command)) {
            const groupStart = text.lastIndexOf('{', i);
            if (groupStart >= 0) {
                let nested = 0;
                let end = i;
                for (; end < text.length; end += 1) {
                    if (text[end] === '{') nested += 1;
                    else if (text[end] === '}' && --nested === 0) break;
                }
                i = end;
            }
        }
    }
    return output;
}

function extractSubtitleText(text) {
    const blocks = text.replace(/^\uFEFF?WEBVTT[^\n]*\n?/i, '').split(/\n\s*\n/);
    return blocks.map(block => {
        const lines = block.split('\n');
        const cueStart = lines.findIndex(line => /^\s*(?:\d{2}:)?\d{2}:\d{2}[,.]\d{3}\s+-->\s+(?:\d{2}:)?\d{2}:\d{2}[,.]\d{3}/.test(line));
        if (cueStart >= 0) return lines.slice(cueStart + 1).join(' ');
        if (/^\s*(?:NOTE|STYLE|REGION)(?:\s|$)/i.test(lines[0] || '')) return '';
        return lines.filter(line => !/^\s*\d+\s*$/.test(line)).join(' ');
    }).map(block => block.replace(/<[^>]*>/g, '').trim()).filter(Boolean).join('\n');
}

function extractOpenXml(bytes, path, paragraphName) {
    const archive = unzipSync(bytes, {
        // Extract only the document body and cap decompressed size to guard
        // against oversized or hostile ZIP entries in user-provided files.
        filter: file => file.name === path && file.originalSize <= 3_000_000,
    });
    const documentXml = archive[path];
    if (!documentXml) throw new Error('This document does not contain readable text.');
    const xml = new DOMParser().parseFromString(strFromU8(documentXml), 'application/xml');
    if (xml.querySelector('parsererror')) throw new Error('This Word file could not be read.');
    const paragraphs = [...xml.getElementsByTagNameNS('*', paragraphName)].map(paragraph => {
        let line = '';
        for (const node of paragraph.getElementsByTagName('*')) {
            if (node.localName === 't') line += node.textContent || '';
            else if (node.localName === 'tab') line += '\t';
            else if (node.localName === 'br' || node.localName === 'cr') line += '\n';
        }
        return line.trim();
    }).filter(Boolean);
    return paragraphs.join('\n\n');
}

export async function readCaptionScriptFile(file) {
    if (!file) throw new Error('Choose a file first.');
    if (file.size > MAX_FILE_BYTES) throw new Error('The script file must be 2 MB or smaller.');
    const extension = file.name.split('.').pop()?.toLowerCase();
    let text;
    if (extension === 'docx') {
        text = extractOpenXml(new Uint8Array(await file.arrayBuffer()), 'word/document.xml', 'p');
    } else if (extension === 'odt') {
        text = extractOpenXml(new Uint8Array(await file.arrayBuffer()), 'content.xml', 'p');
    } else if (['txt', 'md'].includes(extension)) {
        text = await file.text();
    } else if (['html', 'htm'].includes(extension)) {
        const document = new DOMParser().parseFromString(await file.text(), 'text/html');
        document.querySelectorAll('script,style,noscript').forEach(node => node.remove());
        text = document.body?.innerText || document.body?.textContent || '';
    } else if (extension === 'rtf') {
        text = extractRtf(await file.text());
    } else if (['srt', 'vtt'].includes(extension)) {
        text = extractSubtitleText(await file.text());
    } else if (extension === 'pdf') {
        throw new Error('PDF text extraction is not available yet. Save or export the document as DOCX, TXT, RTF, SRT or VTT.');
    } else {
        throw new Error('Use a DOCX, ODT, TXT, Markdown, HTML, RTF, SRT or VTT file.');
    }
    const script = cleanText(text);
    if (!script) throw new Error('No readable text was found in that file.');
    if (script.length > MAX_SCRIPT_CHARS) throw new Error('The extracted script is too long (24,000 characters maximum).');
    return script;
}
