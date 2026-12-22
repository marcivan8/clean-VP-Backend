#!/usr/bin/env node
// ROKA's mark ("The Clip", design direction B): the component renders each
// state, and every ROKA surface Marc chose uses it instead of the sparkle.
import fs from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';
import { createRequire } from 'module';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const read = (p) => fs.readFileSync(path.join(root, p), 'utf8');
const require = createRequire(path.join(root, 'client/package.json'));
let failures = 0;
const check = (label, pass) => { console.log(`${pass ? '✓' : '✗'} ${label}`); if (!pass) failures++; };

// 1. Render the real component.
const esbuild = require('esbuild');
const React = require('react');
const { renderToStaticMarkup } = require('react-dom/server');
const out = esbuild.transformSync(read('client/src/components/Assistant/RokaMark.jsx'), { loader: 'jsx', format: 'cjs', jsx: 'transform' });
const mod = { exports: {} };
new Function('module', 'exports', 'require', out.code)(mod, mod.exports, (n) => (n === 'react' ? React : require(n)));
const RokaMark = mod.exports.default;
const html = (props) => renderToStaticMarkup(React.createElement(RokaMark, props));

const idle = html({});
check('idle: two eye bars, no smile, decorative', (idle.match(/<rect/g) || []).length === 4 && !/<path/.test(idle) && /aria-hidden="true"/.test(idle) && /roka-mark--listening/.test(idle));
check('working is an alias of reading', /roka-mark--reading/.test(html({ state: 'working' })));
check('cutting, reading and needs-you states exist', ['cutting','reading','needs-you'].every(st => new RegExp('roka-mark--' + st).test(html({ state: st }))));
const done = html({ state: 'done' });
check('done: eyes become the smile', (done.match(/<path/g) || []).length === 2 && (done.match(/<rect/g) || []).length === 2);
check('unknown state falls back to listening', /roka-mark--listening/.test(html({ state: 'dancing' })));
const labelled = html({ label: 'ROKA is working' });
check('label makes it an image with a name', /role="img"/.test(labelled) && /aria-label="ROKA is working"/.test(labelled) && !/aria-hidden/.test(labelled));
check('uses the brand cyan and violet', /#00E5FF/.test(idle) && /#8A2BE2/.test(idle));
check('size keeps the clip proportion', /width="20" height="15"/.test(html({ size: 20 })));

// 2. Wiring: the chosen surfaces use the mark; the empty state and logo do not change.
const desktop = read('client/src/components/Assistant/ReasoningPanel.jsx');
const mobile = read('client/src/components/MobileAIBar.jsx');
const brain = read('client/src/components/BrainPanel.jsx');
const journal = read('client/src/components/Assistant/RokaWorkJournal.jsx');
const indicator = read('client/src/components/Assistant/RokaWorkingIndicator.jsx');
const css = read('client/src/index.css');
check('desktop chat header uses the mark', /roka-chat-message__head">\s*<RokaMark/.test(desktop));
check('mobile chat header uses the mark', /roka-chat-message__head"><RokaMark/.test(mobile));
check('mobile empty state shows the ROKA mark', /mobile-roka-empty__mark"><RokaMark state="listening"/.test(mobile) && !/SparklesIcon/.test(mobile));
check('no sparkle left in the desktop assistant or the Brain card', !/Sparkles/.test(desktop) && !/Sparkles/.test(brain));
check('working indicator uses the working mark', /<RokaMark state="working"/.test(indicator) && !/roka-working-dot/.test(indicator));
check('work journal shows one mark, no wand', !/WandSparkles/.test(journal) && /<RokaWorkingIndicator \/>/.test(journal));
check('edit applied card smiles', /<RokaMark state="done"/.test(desktop));
check('motion stops under reduced motion', /prefers-reduced-motion: reduce\)\s*\{\s*\.roka-mark__body, \.roka-mark__eyes rect, \.roka-mark__eyes--reading, \.roka-mark__cut-left, \.roka-mark__cut-right \{ animation: none !important; \}/.test(css));
check('old dot styles are gone', !/roka-working-dot/.test(css));

console.log(failures ? `\n${failures} check(s) failed` : '\nAll ROKA mark checks passed');
process.exit(failures ? 1 : 0);
