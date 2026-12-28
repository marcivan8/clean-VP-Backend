// "What's the clip where the guest says she's from Sierra Leone?" must be
// answered from the transcripts, not sent to the edit parser.
import { register } from 'node:module';
register('./lib/clientLoaderHooks.mjs', import.meta.url);
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const mod = await import(pathToFileURL(path.join(root, 'client/src/agent/spokenMomentSearch.js')).href);
const {
    isSpokenMomentQuestion, extractSpokenPhrase, phraseTerms, normalizeTerm, termMatches,
    searchTranscript, findSpokenMoments, formatSpokenMomentsAnswer,
} = mod;

let failed = 0;
const check = (name, ok) => { console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}`); if (!ok) failed++; };

// 1. Questions vs edits
const QUESTION = "what's the clip where the guest says she's from Siera Leonne";
check('the reported question is a spoken-moment question', isSpokenMomentQuestion(QUESTION));
for (const q of [
    'which clip does she mention her mother in',
    'where does he talk about the budget?',
    'find the moment where she says she loves Paris',
    'at what point does the host say thank you',
    'quel clip où elle dit qu’elle vient de Dakar',
    'où est-ce qu’il parle de son enfance ?',
]) check(`question: "${q}"`, isSpokenMomentQuestion(q));
for (const e of [
    'cut the part where she says she is from Sierra Leone',
    'remove the clip where he says um',
    'find where she says hello and cut it',
    'add captions',
    'what is this video about',
    'make it punchy',
]) check(`not a question: "${e}"`, !isSpokenMomentQuestion(e));
check('the quote may contain an edit verb', isSpokenMomentQuestion('where does he say he cut his hair'));

// 2. Phrase and terms
const phrase = extractSpokenPhrase(QUESTION);
check('phrase is what the guest says', phrase === "she's from Siera Leonne");
check('terms drop pronouns and "from"', JSON.stringify(phraseTerms(phrase)) === JSON.stringify(['siera', 'leone']));

// 3. Typo tolerance, without matching everything
check('"Siera" matches "Sierra"', termMatches(normalizeTerm('Siera'), normalizeTerm('Sierra')));
check('"Leonne" matches "Leone"', termMatches(normalizeTerm('Leonne'), normalizeTerm('Leone')));
check('"budjet" matches "budget"', termMatches('budjet', 'budget'));
check('"cat" does not match "car"', !termMatches('cat', 'car'));
check('"siera" does not match "series"', !termMatches('siera', 'series'));

const words = (text, start = 0, step = 0.4) => text.split(' ').map((w, i) => ({ word: w, start: start + i * step, end: start + i * step + 0.35 }));
const guest = [
    ...words('Thanks for having me today it is great to be here', 2),
    ...words('So I grew up in Freetown, Sierra Leone and moved to London at twelve', 40),
    ...words('Leone was my grandmother’s name actually', 120),
];
const host = words('Welcome back to the show everyone today we have a special guest', 0);

const hits = searchTranscript(guest, ['siera', 'leone']);
check('finds the sentence in the guest transcript', hits.length >= 1 && Math.abs(hits[0].start - (40 + 6 * 0.4)) < 0.01);
check('a lone partial match ("Leone" alone) is not reported', hits.length === 1);
check('quote carries the surrounding words', /Freetown, Sierra Leone/.test(hits[0].quote));

// 4. Whole project: timeline position, asset name, bin assets
const assets = [
    { id: 'a-host', name: 'host_intro.mp4', type: 'video' },
    { id: 'a-guest', name: 'guest_interview.mov', type: 'video' },
    { id: 'a-bin', name: 'broll_market.mp4', type: 'video' },
];
const placements = [
    { assetId: 'a-host', assetName: 'host_intro.mp4', sourceStart: 0, sourceEnd: 10, timelineStart: 0, timelineEnd: 10, speed: 1 },
    { assetId: 'a-guest', assetName: 'guest_interview.mov', sourceStart: 30, sourceEnd: 60, timelineStart: 10, timelineEnd: 40, speed: 1 },
];
const result = findSpokenMoments({
    phrase, placements, assets,
    transcriptsByAsset: { 'a-guest': guest },
    transcripts: { 'host_intro.mp4': host },
});
check('searched both transcripts (by asset id and by file name)', result.transcriptCount === 2);
check('the answer names the guest clip', result.results[0]?.assetName === 'guest_interview.mov');
check('timeline time follows the clip trim', Math.abs(result.results[0].timelineStart - (10 + 42.4 - 30)) < 0.01);

const answer = formatSpokenMomentsAnswer({ phrase, ...result });
check('answer lists the clip and quote', /guest_interview\.mov/.test(answer) && /Sierra Leone/.test(answer) && /timeline 0:22/.test(answer));

const offTimeline = findSpokenMoments({ phrase, placements: [], assets, transcriptsByAsset: { 'a-guest': guest } });
check('a clip only in the media bin is still found', offTimeline.results[0]?.onTimeline === false
    && /not on the timeline yet/.test(formatSpokenMomentsAnswer({ phrase, ...offTimeline })));

const none = findSpokenMoments({ phrase: 'she won the lottery', placements, assets, transcriptsByAsset: { 'a-guest': guest } });
check('no match says so plainly', none.results.length === 0 && /couldn’t find anyone saying/.test(formatSpokenMomentsAnswer({ phrase: 'she won the lottery', ...none })));

const noTranscript = findSpokenMoments({ phrase, placements, assets });
check('no transcript asks for captions first', /no(ne of your clips has a)? transcript/i.test(formatSpokenMomentsAnswer({ phrase, ...noTranscript })));

check('French answer', /C’est dans ce clip/.test(formatSpokenMomentsAnswer({ phrase, ...result }, { french: true })));

// 5. Wiring: answered before the registry, the visual search and the API
const parser = fs.readFileSync(path.join(root, 'client/src/agent/IntentParser.js'), 'utf8');
const parseBody = parser.slice(parser.indexOf('static async parse('), parser.indexOf('static async parseViaAPI('));
const spokenAt = parseBody.indexOf('this.trySpokenMomentQuestion(prompt)');
check('parse() checks spoken-moment questions', spokenAt > 0);
check('...before the visual target search', spokenAt < parseBody.indexOf('this.tryVisualTargetSearch(prompt)'));
check('...before the registry', spokenAt < parseBody.indexOf('this.tryRegistry(prompt)'));
check('...before the API', spokenAt < parseBody.indexOf('this.parseViaAPI('));


// 6. End to end through the real IntentParser, with no network allowed
globalThis.localStorage = { _m: {}, getItem(k) { return this._m[k] ?? null; }, setItem(k, v) { this._m[k] = String(v); }, removeItem(k) { delete this._m[k]; } };
globalThis.window = globalThis; globalThis.addEventListener = () => {}; globalThis.removeEventListener = () => {}; globalThis.innerWidth = 1200;
let fetchCalls = 0;
globalThis.fetch = async () => { fetchCalls++; throw new Error('network not allowed in this test'); };
const quiet = { log: console.log, warn: console.warn, info: console.info };
console.log = () => {}; console.warn = () => {}; console.info = () => {};
const { IntentParser } = await import('../client/src/agent/IntentParser.js');
const { default: useTimelineStore } = await import('../client/src/store/useTimelineStore.js');
useTimelineStore.setState({
    assets,
    tracks: [{ id: 'v1', type: 'video', clips: [
        { id: 'c1', assetId: 'a-host', start: 0, duration: 10, offset: 0 },
        { id: 'c2', assetId: 'a-guest', start: 10, duration: 30, offset: 30 },
    ] }],
    transcriptsByAsset: { 'a-guest': guest },
    transcripts: { 'host_intro.mp4': host },
});
const parsed = await IntentParser.parse(QUESTION);
const cutParsed = await IntentParser.parse('cut the part where she says she is from Sierra Leone').catch(() => null);
Object.assign(console, quiet);
check('parse() answers in chat', parsed?.operation === 'chat');
check('...naming the guest clip and the quote', /guest_interview\.mov/.test(parsed?.message || '') && /Sierra Leone/.test(parsed?.message || ''));
check('...without calling the server', fetchCalls === 0);
check('an edit about the same words is not turned into a chat answer', cutParsed?.operation !== 'chat');

console.log(failed ? `\n${failed} failed` : '\nall passed');
process.exit(failed ? 1 : 0);
