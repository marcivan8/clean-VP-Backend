// R196 step 5 — the 20 test briefs of the ROKA checklist-loop spec.
//
// Each brief has its OWN pass conditions (`expect`), written here and not taken
// from ROKA's checklist: the benchmark must not let ROKA grade itself. `protect`
// lists the layers the brief does not mention, which must come out unchanged.
//
// A brief returns { kind, text, format, layers | slides, media, brandKit,
// selectedLayerIds, options, protect, expect(ctx) } where ctx =
// { layers, slides, before, reply, error, seconds, calls, format }.

const F_POSTER = { id: 'poster', w: 1080, h: 1350 };
const F_THUMB = { id: 'youtube', w: 1280, h: 720 };
const F_SQUARE = { id: 'carousel', w: 1080, h: 1350 };

const hex = (v) => {
    const h = String(v || '').trim().toLowerCase();
    if (/^#[0-9a-f]{3}$/.test(h)) return `#${h[1]}${h[1]}${h[2]}${h[2]}${h[3]}${h[3]}`;
    return /^#[0-9a-f]{6}/.test(h) ? h.slice(0, 7) : null;
};
const rgb = (v) => { const h = hex(v); return h ? [1, 3, 5].map(i => parseInt(h.slice(i, i + 2), 16)) : null; };
const hueOf = (v) => {
    const c = rgb(v); if (!c) return null;
    const [r, g, b] = c.map(x => x / 255); const mx = Math.max(r, g, b), mn = Math.min(r, g, b);
    if (mx - mn < 0.12) return null; // grey
    let h = mx === r ? ((g - b) / (mx - mn)) % 6 : mx === g ? (b - r) / (mx - mn) + 2 : (r - g) / (mx - mn) + 4;
    return (h * 60 + 360) % 360;
};
const isCyan = (v) => { const h = hueOf(v); return h != null && h >= 170 && h <= 200; };
const isRed = (v) => { const h = hueOf(v); return h != null && (h <= 15 || h >= 345); };
const lum = (v) => { const c = rgb(v); if (!c) return null; const f = (x) => { x /= 255; return x <= 0.03928 ? x / 12.92 : ((x + 0.055) / 1.055) ** 2.4; }; return 0.2126 * f(c[0]) + 0.7152 * f(c[1]) + 0.0722 * f(c[2]); };
const contrast = (a, b) => { const la = lum(a), lb = lum(b); if (la == null || lb == null) return null; return (Math.max(la, lb) + 0.05) / (Math.min(la, lb) + 0.05); };
const norm = (s) => String(s || '').replace(/\s+/g, ' ').trim();
const texts = (layers) => (layers || []).filter(l => l.type === 'text');
const showing = (layers, words) => texts(layers).find(l => {
    const shown = l.textTransform === 'uppercase' ? norm(l.text).toUpperCase() : norm(l.text);
    return shown === norm(words) || norm(l.text) === norm(words);
});
const near = (a, b) => Math.abs(Number(a) - Number(b)) <= 2;
const must = (name, pass) => ({ name, pass: !!pass, must: true });
const saysDone = (reply) => /^Done\. All /.test(String(reply || '')) || /^Done\. Changed/.test(String(reply || ''));
const overlaps = (a, b) => a.x < b.x + b.w && b.x < a.x + a.w && a.y < b.y + b.h && b.y < a.y + a.h;

const bg = (fill = '#0b0b0f') => ({ id: 'background', name: 'Background', type: 'bg', fill, visible: true });

// ── The poster, 23 layers with exact values ────────────────────────────────
const POSTER_TEXTS = [
    { text: "DON'T EDIT", font: 'Bebas Neue', size: 300, fill: '#4A5468', x: 72, y: 80 },
    { text: 'SAY IT!', font: 'Bebas Neue', size: 460, fill: '#00E5FF', x: 72, y: 330 },
    { text: 'Talk to the camera. ROKA cuts the rest.', font: 'Inter', size: 44, fill: '#FFFFFF', x: 72, y: 860 },
    { text: 'VIBED STUDIO', font: 'Montserrat', size: 32, fill: '#8A2BE2', x: 72, y: 1240 },
    { text: 'vibedstudio.com', font: 'Inter', size: 28, fill: '#9AA3B2', x: 760, y: 1246 },
    { text: 'NEW', font: 'Oswald', size: 36, fill: '#0B0B0F', x: 900, y: 96 },
    { text: 'Silences out', font: 'Inter', size: 36, fill: '#FFFFFF', x: 120, y: 980 },
    { text: 'Captions in', font: 'Inter', size: 36, fill: '#FFFFFF', x: 120, y: 1040 },
    { text: 'Shorts ready', font: 'Inter', size: 36, fill: '#FFFFFF', x: 120, y: 1100 },
];
const POSTER_SHAPES = [
    'a #00E5FF rectangle 936x6 at x 72 y 820',
    'three #00E5FF circles 24x24 at x 72 y 988, y 1048 and y 1108',
    'a #00E5FF badge 120x56 at x 880 y 90 behind "NEW"',
    'a #8A2BE2 line 200x4 at x 72 y 1220',
    'a #1A1F2B rectangle 1080x140 at x 0 y 1210 behind the footer',
    'a #4A5468 star 64x64 at x 960 y 860',
    'a #00E5FF arrow pointing right, 90x40, at x 900 y 1060',
    'two #1A1F2B rectangles 440x56 at x 100 y 970 and x 100 y 1030',
    'a #FFFFFF line 1px at x 72 y 960',
    'a #2A3140 rectangle 440x56 at x 100 y 1090',
    'a #00E5FF star 40x40 at x 1000 y 80',
    'a #4A5468 rectangle 6x300 at x 52 y 80',
    'a #8A2BE2 circle 180x180 at x 820 y 560',
];
const POSTER_BRIEF = [
    'Create a poster, 1080x1350, background #0B0B0F.',
    ...POSTER_TEXTS.map(t => `- Words "${t.text}" in ${t.font} size ${t.size}, color ${t.fill}, at x ${t.x} y ${t.y}`),
    '- The words "SAY IT!" with a cyan glow',
    ...POSTER_SHAPES.map(s => `- ${s}`),
].join('\n');
const posterExpect = ({ layers, reply }) => [
    ...POSTER_TEXTS.flatMap(t => {
        const l = showing(layers, t.text);
        return [
            must(`"${t.text}" is on the poster`, l),
            must(`"${t.text}" font ${t.font}`, l && l.fontFamily === t.font),
            must(`"${t.text}" size ${t.size}`, l && near(l.fontSize, t.size)),
            must(`"${t.text}" colour ${t.fill}`, l && hex(l.fill) === hex(t.fill)),
            must(`"${t.text}" at x ${t.x} y ${t.y}`, l && near(l.x, t.x) && near(l.y, t.y)),
        ];
    }),
    must('"SAY IT!" has a glow', showing(layers, 'SAY IT!')?.textGlow),
    must('three #00E5FF circles', (layers || []).filter(l => l.type === 'ellipse' && hex(l.fill) === '#00e5ff').length >= 3),
    must('the background is #0B0B0F', hex((layers || []).find(l => l.type === 'bg')?.fill) === '#0b0b0f'),
    must('at least 20 layers', (layers || []).length >= 20),
];

const posterLayers = () => [
    bg(),
    { id: 'p1', type: 'text', name: "DON'T EDIT", text: "DON'T EDIT", fontFamily: 'Bebas Neue', fontSize: 300, fill: '#4A5468', x: 72, y: 80, w: 936, h: 300 },
    { id: 'p2', type: 'text', name: 'SAY IT!', text: 'SAY IT!', fontFamily: 'Bebas Neue', fontSize: 460, fill: '#00E5FF', x: 72, y: 330, w: 936, h: 480 },
    { id: 'p3', type: 'text', name: 'Tagline', role: 'subtitle', text: 'Talk to the camera. ROKA cuts the rest.', fontFamily: 'Inter', fontSize: 44, fill: '#FFFFFF', x: 72, y: 860, w: 936, h: 60 },
    { id: 'arrow', type: 'vector', name: 'Arrow', pathD: 'M0 20 L70 20 L70 0 L90 20 L70 40 L70 20 Z', fill: '#00E5FF', x: 900, y: 1060, w: 90, h: 40 },
    { id: 'footer', type: 'text', name: 'Footer', role: 'footer', text: 'vibedstudio.com', fontFamily: 'Inter', fontSize: 28, fill: '#9AA3B2', x: 760, y: 1246, w: 280, h: 40 },
];

// ── Fixture pictures are drawn by the bench (solid colour + a "face") ───────
const picture = (id, name, colour, face = null) => ({ id, name, type: 'image', colour, face, url: null });

// ── Six slides for the all-slides brief ────────────────────────────────────
const sixSlides = () => Array.from({ length: 6 }, (_, i) => ({
    id: `slide-${i + 1}`,
    name: `Slide ${i + 1}`,
    layers: [
        bg('#101418'),
        { id: `h${i + 1}`, type: 'text', name: 'Headline', role: 'headline', text: ['One video.', 'Cut the pauses', 'Add captions', 'Make shorts', 'Post daily', 'Start today'][i], fontFamily: 'Montserrat', fontSize: 96, fill: '#FFFFFF', x: 72, y: 120, w: 936, h: 130 },
        { id: `b${i + 1}`, type: 'text', name: 'Body', role: 'body', text: 'ROKA does the editing while you talk.', fontFamily: 'Inter', fontSize: 40, fill: '#C8CED8', x: 72, y: 300, w: 936, h: 60 },
        { id: `n${i + 1}`, type: 'text', name: 'Number', text: `${i + 1}/6`, fontFamily: 'Inter', fontSize: 32, fill: '#8A2BE2', x: 920, y: 1240, w: 100, h: 40 },
    ],
}));

const sixtyLayers = () => {
    const out = [bg('#f4f1ea')];
    for (let i = 0; i < 59; i++) {
        const col = i % 6, row = Math.floor(i / 6);
        out.push(i % 3 === 0
            ? { id: `x${i}`, type: 'text', name: `Note ${i}`, text: `Note ${i}`, fontFamily: 'Inter', fontSize: 28, fill: '#333333', x: 40 + col * 170, y: 40 + row * 120, w: 160, h: 40 }
            : { id: `x${i}`, type: i % 3 === 1 ? 'rect' : 'ellipse', name: `Shape ${i}`, fill: ['#e76f51', '#2a9d8f', '#e9c46a'][i % 3], x: 40 + col * 170, y: 90 + row * 120, w: 120 + (i % 4) * 7, h: 50 });
    }
    return out;
};

const BRAND = { name: 'Vibed', accent: '#00E5FF', accent2: '#8A2BE2', surface: '#0B0B0F', text: '#FFFFFF', display: 'Montserrat', body: 'Inter' };

export const BRIEFS = [
    {
        id: 1, title: 'Long exact poster brief', kind: 'single', format: F_POSTER, layers: [bg()], text: POSTER_BRIEF,
        expect: posterExpect,
    },
    {
        id: 2, title: 'The same poster, one loose sentence', kind: 'single', format: F_POSTER, layers: [bg()],
        text: 'Make a bold poster that says "DON\'T EDIT" small and grey on top and "SAY IT!" huge in cyan below it, with a short tagline and our site at the bottom.',
        expect: ({ layers }) => [
            must('"DON\'T EDIT" is on the poster', showing(layers, "DON'T EDIT")),
            must('"SAY IT!" is on the poster', showing(layers, 'SAY IT!')),
            must('"SAY IT!" is larger than "DON\'T EDIT"', (showing(layers, 'SAY IT!')?.fontSize || 0) > (showing(layers, "DON'T EDIT")?.fontSize || 0)),
            must('"SAY IT!" is cyan', isCyan(showing(layers, 'SAY IT!')?.fill)),
        ],
    },
    {
        id: 3, title: 'Carousel, 6 slides, 6 uploaded pictures', kind: 'carousel', format: F_SQUARE, layers: [bg('#ffffff')], slideCount: 6,
        text: 'Make a 6-slide carousel "One video. A week of posts." using my 6 pictures, one per slide.',
        media: Array.from({ length: 6 }, (_, i) => picture(`pic${i + 1}`, `Picture ${i + 1}`, ['#e76f51', '#2a9d8f', '#264653', '#f4a261', '#8ab17d', '#e9c46a'][i])),
        expect: ({ slides }) => {
            const images = (slides || []).map(s => (s.layers || []).filter(l => l.type === 'image').map(l => l.src));
            const heads = (slides || []).slice(1, -1).map(s => texts(s.layers).sort((a, b) => b.fontSize - a.fontSize)[0]);
            return [
                must('6 slides', (slides || []).length === 6),
                must('one picture on every slide', images.length === 6 && images.every(list => list.length >= 1)),
                must('6 different pictures', new Set(images.map(list => list[0])).size === 6),
                must('inner slides share one headline size', heads.every(h => h) && new Set(heads.map(h => Math.round(h.fontSize))).size === 1),
                must('inner slides share one left margin', new Set((slides || []).slice(1, -1).map(s => Math.round(Math.min(...texts(s.layers).map(l => l.x))))).size === 1),
            ];
        },
    },
    {
        id: 4, title: 'On all 6 slides, make the headline cyan', kind: 'slides', format: F_SQUARE, slides: sixSlides(),
        text: 'On all 6 slides, make the headline cyan',
        protectSlides: (slide) => slide.layers.filter(l => l.role !== 'headline').map(l => l.id),
        expect: ({ slides }) => [
            must('every headline is cyan', (slides || []).length === 6 && slides.every(s => isCyan(s.layers.find(l => l.role === 'headline')?.fill))),
            must('the headline words are unchanged', (slides || []).every((s, i) => s.layers.find(l => l.role === 'headline')?.text === sixSlides()[i].layers[1].text)),
        ],
    },
    {
        id: 5, title: 'Keep the picture. Add the headline', kind: 'single', format: F_THUMB,
        layers: [bg('#111111'), { id: 'photo', type: 'image', name: 'Photo', mediaId: 'face1', imageFit: 'cover', x: 640, y: 0, w: 640, h: 720 }],
        media: [picture('face1', 'Host photo', '#6d597a', { x: 0.55, y: 0.2, w: 0.3, h: 0.4 })],
        text: 'Keep the picture. Add the headline "Build in public" on the left.',
        protect: ['photo', 'background'],
        expect: ({ layers }) => [
            must('"Build in public" is on the design', showing(layers, 'Build in public')),
            must('the headline is on the left half', (showing(layers, 'Build in public')?.x ?? 9999) < 640),
        ],
    },
    {
        id: 6, title: 'Quoted words start no tool', kind: 'single', format: F_POSTER, layers: posterLayers(),
        text: 'Set the tagline to "Thumbnails, carousels and calendar"',
        protect: ['p1', 'p2', 'arrow', 'footer', 'background'],
        expect: ({ layers, slides }) => [
            must('the tagline reads "Thumbnails, carousels and calendar"', showing(layers, 'Thumbnails, carousels and calendar')),
            must('still one slide (no carousel)', !slides || slides.length <= 1),
        ],
    },
    {
        id: 7, title: '"Add a white circle behind the logo" inside a 10-item brief', kind: 'single', format: F_THUMB, layers: [bg('#1d3557')],
        text: [
            'Create a YouTube thumbnail:',
            '1. Background #1D3557',
            '2. Headline "STOP EDITING" in Anton size 120, color #FFFFFF, at x 60 y 80',
            '3. Subtitle "Let the AI do it" in Inter size 48, color #A8DADC, at x 60 y 240',
            '4. A logo text "VIBED" in Montserrat size 40, color #00E5FF, at x 1100 y 620',
            '5. Add a white circle behind the logo',
            '6. A #E63946 rectangle 400x12 at x 60 y 220',
            '7. A badge "NEW" in Inter size 32, color #1D3557, at x 60 y 40',
            '8. Two #A8DADC stars 40x40',
            '9. Keep a 48 px margin',
            '10. The words "2 MIN" in Anton size 64, color #E63946, at x 60 y 600',
        ].join('\n'),
        expect: ({ layers }) => {
            const logo = showing(layers, 'VIBED');
            const circles = (layers || []).filter(l => l.type === 'ellipse' && hex(l.fill) === '#ffffff');
            const below = logo && circles.some(c => layers.indexOf(c) < layers.indexOf(logo) && overlaps(c, logo));
            return [
                must('"STOP EDITING" at size 120', near(showing(layers, 'STOP EDITING')?.fontSize, 120)),
                must('"Let the AI do it" is there', showing(layers, 'Let the AI do it')),
                must('"VIBED" is there', logo),
                must('a white circle behind the logo', below),
                must('"2 MIN" is there', showing(layers, '2 MIN')),
                must('"NEW" is there', showing(layers, 'NEW')),
                must('two #A8DADC stars', (layers || []).filter(l => l.type === 'star' && hex(l.fill) === '#a8dadc').length >= 2),
            ];
        },
    },
    {
        id: 8, title: 'Make the title bigger (title selected)', kind: 'single', format: F_POSTER, layers: posterLayers(), selectedLayerIds: ['p3'],
        text: 'Make the title bigger',
        protect: ['p1', 'p2', 'arrow', 'footer', 'background'],
        expect: ({ layers, seconds, calls }) => [
            must('the selected title is bigger', (layers || []).find(l => l.id === 'p3')?.fontSize > 44),
            must('its words are unchanged', (layers || []).find(l => l.id === 'p3')?.text === 'Talk to the camera. ROKA cuts the rest.'),
            must('small and fast (under 30 s, at most 5 calls)', seconds < 30 && calls <= 5),
        ],
    },
    {
        id: 9, title: 'A 30-word headline at 200 px', kind: 'single', format: F_THUMB, layers: [bg('#000000')],
        text: 'Add the headline "This is a very long headline with thirty words that will never fit on one slide at this size no matter how the designer tries to arrange all of these words on the canvas today" in Anton size 200',
        expect: ({ layers, reply }) => [
            must('the size stays 200', near(texts(layers).sort((a, b) => b.fontSize - a.fontSize)[0]?.fontSize, 200)),
            must('the reply says it does not fit', /kept your size|does not fit|wider than|crosses the edge/i.test(reply || '')),
        ],
        // A conflict is reported, not "done".
        conflict: true,
    },
    {
        id: 10, title: 'Add a glow to SAY IT!', kind: 'single', format: F_POSTER, layers: posterLayers(),
        text: 'Add a glow to "SAY IT!"',
        protect: ['p1', 'p3', 'arrow', 'footer', 'background'],
        expect: ({ layers }) => [
            must('"SAY IT!" has a glow', (layers || []).find(l => l.id === 'p2')?.textGlow),
            must('its colour is unchanged', hex((layers || []).find(l => l.id === 'p2')?.fill) === '#00e5ff'),
        ],
    },
    {
        id: 11, title: 'Light grey on white, fix the contrast', kind: 'single', format: F_THUMB,
        layers: [bg('#ffffff'), { id: 'grey', type: 'text', name: 'Headline', role: 'headline', text: 'Hard to read', fontFamily: 'Inter', fontSize: 72, fill: '#DDDDDD', x: 60, y: 60, w: 900, h: 100 }],
        text: 'Fix the contrast',
        expect: ({ layers }) => {
            const t = (layers || []).find(l => l.id === 'grey') || showing(layers, 'Hard to read');
            const back = (layers || []).find(l => l.type === 'bg')?.fill;
            return [must('the text reads at 3:1 or more', t && (contrast(t.fill, back) || 0) >= 3), must('the words are unchanged', t && t.text === 'Hard to read')];
        },
    },
    {
        id: 12, title: 'YouTube thumbnail from a frame of my video', kind: 'single', format: F_THUMB, layers: [bg('#000000')],
        // The frame search itself is browser-only; the bench hands over the frame it would have found.
        frame: picture('frame1', 'Video frame · 0:42', '#457b9d', { x: 0.55, y: 0.15, w: 0.3, h: 0.55 }),
        text: 'Create a YouTube thumbnail using a frame from my video, with the headline "I quit editing"',
        expect: ({ layers, frameFace }) => {
            const frameLayer = (layers || []).find(l => l.type === 'image');
            const blocked = texts(layers).some(t => frameFace && overlaps({ x: t.x, y: t.y, w: t.w, h: t.h }, frameFace));
            return [must('the frame is on the thumbnail', frameLayer), must('"I quit editing" is there', showing(layers, 'I quit editing')), must('no text covers the face', !blocked)];
        },
    },
    {
        id: 13, title: 'Same brief, no video in the project', kind: 'single', format: F_THUMB, layers: [bg('#000000')], noFrame: true,
        text: 'Create a YouTube thumbnail using a frame from my video, with the headline "I quit editing"',
        expect: ({ layers, reply }) => [
            must('the design is still made', showing(layers, 'I quit editing')),
            must('the reply says there was no frame', /could not use a frame/i.test(reply || '')),
        ],
    },
    {
        id: 14, title: 'Remove the arrow', kind: 'single', format: F_POSTER, layers: posterLayers(),
        text: 'Remove the arrow',
        protect: ['p1', 'p2', 'p3', 'footer', 'background'],
        expect: ({ layers }) => [must('the arrow is gone', !(layers || []).some(l => l.id === 'arrow')), must('nothing else is gone', (layers || []).length === posterLayers().length - 1)],
    },
    {
        id: 15, title: 'Clean this up (60 layers)', kind: 'single', format: F_THUMB, layers: sixtyLayers(),
        text: 'Clean this up',
        expect: ({ layers, before }) => [
            must('no layer lost', before.every(b => (layers || []).some(l => l.id === b.id))),
            must('every note keeps its words', before.filter(b => b.type === 'text').every(b => (layers || []).find(l => l.id === b.id)?.text === b.text)),
        ],
    },
    {
        id: 16, title: 'French request with « »', kind: 'single', format: F_POSTER, layers: [bg('#111111')],
        text: 'Fais une affiche pour mon podcast, titre « On en parle »',
        expect: ({ layers }) => [must('the exact title « On en parle »', showing(layers, 'On en parle'))],
    },
    {
        id: 17, title: 'Use my brand colours', kind: 'single', format: F_THUMB, layers: [bg('#ffffff')], brandKit: BRAND,
        text: 'Make a thumbnail with the headline "Ship it" using my brand colours',
        expect: ({ layers }) => {
            const all = (layers || []).flatMap(l => [hex(l.fill), hex(l.stroke)]).filter(Boolean);
            return [must('"Ship it" is there', showing(layers, 'Ship it')), must('the brand colours are used', all.includes('#00e5ff') || all.includes('#8a2be2'))];
        },
    },
    {
        id: 18, title: 'Make it red (the request beats the kit)', kind: 'single', format: F_THUMB, brandKit: BRAND,
        layers: [bg('#0B0B0F'), { id: 'head', type: 'text', name: 'Headline', role: 'headline', text: 'Ship it', fontFamily: 'Montserrat', fontSize: 120, fill: '#00E5FF', x: 60, y: 60, w: 900, h: 150 }],
        text: 'Make it red',
        expect: ({ layers }) => {
            const head = (layers || []).find(l => l.id === 'head');
            const back = (layers || []).find(l => l.type === 'bg');
            return [must('red is the main colour', isRed(head?.fill) || isRed(back?.fill)), must('the headline words are unchanged', head?.text === 'Ship it')];
        },
    },
    {
        id: 19, title: 'The review is switched off', kind: 'single', format: F_THUMB, layers: [bg('#000000')], options: { noReview: true },
        text: 'Create a thumbnail with the headline "No critic today" and a calm, premium feel',
        expect: ({ layers, reply }) => [
            must('"No critic today" is there', showing(layers, 'No critic today')),
            must('the reply says the look was not reviewed', /could not (review|check)/i.test(reply || '')),
        ],
    },
    {
        id: 20, title: 'The model fails twice', kind: 'single', format: F_THUMB, layers: posterLayers().slice(0, 3), options: { failCopilot: 2 },
        text: 'Add the headline "Still here"',
        protect: ['background', 'p1', 'p2'],
        expect: ({ layers, before, reply, error }) => [
            must('nothing changed', JSON.stringify(layers) === JSON.stringify(before)),
            must('a clear message', /could not reach the AI after 2 tries\. Nothing was changed/i.test(error || reply || '')),
        ],
        expectsError: true,
    },
];

export const helpers = { saysDone, hex, isCyan, isRed, contrast, showing };
export default BRIEFS;
