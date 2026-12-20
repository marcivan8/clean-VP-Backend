const VISUAL_FORMATS = [
    { id: 'thumbnail', label: 'thumbnail', w: 1280, h: 720, title: 'Video thumbnail', sourceFrame: true, match: /\b(?:thumbnails?|miniatures?)\b/ },
    { id: 'social', label: 'social graphic', w: 1080, h: 1080, title: 'Social graphic', sourceFrame: true, match: /\b(?:social posts?|social graphics?|social media (?:posts?|graphics?)|instagram (?:posts?|graphics?|stories?|story)|facebook (?:posts?|covers?|post graphics?)|community posts?|publication sociale|posts? social|post instagram)\b/ },
    { id: 'cover', label: 'cover', w: 800, h: 1200, title: 'Cover design', sourceFrame: true, match: /\b(?:book covers?|album covers?|podcast covers?|cover art|cover images?|posters?|affiche|covers?|couverture|pochette)\b/ },
    { id: 'banner', label: 'banner', w: 1500, h: 500, title: 'Banner', match: /\b(?:banners?|channel art|header graphics?|cover banners?|banniere)\b/ },
    { id: 'logo', label: 'logo', w: 1024, h: 1024, title: 'Logo', match: /\b(?:logos?|wordmarks?|brand marks?|logotypes?|icons?|symbols?|avatars?|profile pictures?)\b/ },
    { id: 'illustration', label: 'illustration', w: 1200, h: 800, title: 'Vector illustration', match: /\b(?:vector illustrations?|illustrations?|vector art|vector drawings?|vector|dessin vectoriel|illustration vectorielle)\b/ },
    { id: 'infographic', label: 'infographic', w: 1080, h: 1350, title: 'Infographic', match: /\b(?:infographics?|diagrams?|diagram graphics?|explainer graphics?|charts?|graphs?|infographie|schema explicatif)\b/ },
    { id: 'title-card', label: 'title card', w: 1280, h: 720, title: 'Title card', match: /\b(?:title cards?|intro cards?|end cards?)\b/ },
    { id: 'illustration', label: 'sticker', w: 1200, h: 800, title: 'Illustrated sticker', match: /\b(?:stickers?|sticker art)\b/ },
    { id: 'social', label: 'graphic', w: 1080, h: 1080, title: 'Graphic', match: /\b(?:graphics?|visuals?|visuels?|graphiques?|illustrations?|graphic design)\b/ },
];

// The design noun must be what is being created: "make a logo", not "make the
// logo smaller" or "make a short and a thumbnail" (that stays an edit).
const CREATE = String.raw`\b(?:create|design|generate|build|draw|illustrate|give me|cree|creer|concois|concevoir|dessine|dessiner)(?:\s+(?:me|us))?\s+(?:(?:a|an|another|some|new|un|une|des)\s+)?`;
// "make", "want" and "need" are too loose without "a/an".
const MAKE_ONE = String.raw`\b(?:make|want|need|fais|faire)(?:[\s-]+(?:me|us|moi))?\s+(?:a|an|another|some|un|une|des)\s+`;
const MODIFIERS = String.raw`(?:(?!(?:and|then|short|shorts|reel|reels|with|to|for|on|of|from|the|this|that|my|your)\b)[\w'’-]+\s+){0,4}?`;
const asksFor = (text, format) => new RegExp(`(?:${CREATE}|${MAKE_ONE})${MODIFIERS}(?:${format.match.source})`).test(text);
const TIMELINE_INTENT = /\b(?:add|place|put|overlay|insert|animate|show|ajoute|place|insere|anime)\b.{0,50}\b(?:on|in|over|onto|to|sur|dans)\b.{0,20}\b(?:timeline|video|edit|footage|screen|frame|video|montage|ecran)\b|\b(?:timeline|video|edit|footage|montage)\b.{0,30}\b(?:overlay|place|add|insert|animate|ajoute|insere|anime)\b/;

export function backgroundVisualRequest(prompt) {
    const text = String(prompt || '').normalize('NFD').replace(/[\u0300-\u036f]/g, '').toLowerCase();
    if (/\b(?:edit|editing|clean|cleanup|caption|subtitle|cut|trim|multicam|reframe|animate|animation|animated|motion graphics?|title sequence)\b/.test(text)) return null;
    const format = VISUAL_FORMATS.find(item => asksFor(text, item));
    if (!format) return null;
    const timecode = text.match(/\b(?:at|from|starting at)\s+((?:\d{1,2}:)?\d{1,2}:\d{2})\b/);
    const secondsMatch = text.match(/\b(?:at|from|starting at)\s+(\d+(?:\.\d+)?)\s*(?:seconds?|secs?)\b/);
    const hasTimedPlacementVerb = Boolean((timecode || secondsMatch) && /\b(?:add|place|put|overlay|insert|ajoute|place|insere)\b/.test(text));
    const placementRequested = TIMELINE_INTENT.test(text) || hasTimedPlacementVerb;
    const useVideo = Boolean(format.sourceFrame && /\b(?:this|the current|my)\s+(?:video|interview|clip|edit)\b/.test(text));
    const frenchVideo = /\b(?:cette|la|mon|ma)\s+(?:video|interview|sequence)\b/.test(text);
    const size = text.match(/\b(\d{3,4})\s*[x×]\s*(\d{3,4})\b/);
    const width = size ? Number(size[1]) : 0, height = size ? Number(size[2]) : 0;
    const customFormat = width >= 256 && height >= 256 && width <= 4096 && height <= 4096
        ? { id: 'custom', label: `Custom ${width} × ${height}`, res: `${width} × ${height}`, w: width, h: height, aspect: `${width}/${height}` }
        : null;
    const timeParts = timecode?.[1].split(':').map(Number) || [];
    const placementStartSeconds = timeParts.length === 3 ? timeParts[0] * 3600 + timeParts[1] * 60 + timeParts[2]
        : timeParts.length === 2 ? timeParts[0] * 60 + timeParts[1]
            : secondsMatch ? Number(secondsMatch[1]) : null;
    const position = /\b(?:top|upper)[ -](?:left|right)\b/.test(text) ? { x: /left/.test(text) ? 10 : 78, y: 10 }
        : /\b(?:bottom|lower)[ -](?:left|right)\b/.test(text) ? { x: /left/.test(text) ? 10 : 78, y: 78 }
            : null;
    const assetClipKind = ['logo', 'illustration'].includes(format.id) ? 'sticker' : 'image';
    return { ...format, ...(customFormat || {}), id: customFormat ? 'custom' : format.id, visualKind: format.id, useVideo: useVideo || (format.sourceFrame && frenchVideo), placementRequested, placementStartSeconds, position, assetClipKind, prompt: String(prompt || '').trim(), customFormat };
}
