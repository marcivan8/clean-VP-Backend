// Design Studio: ROKA lives in the right panel as a tab next to Properties,
// instead of floating over the canvas (where its collapsed button covered the
// slide strip's "Make a carousel" and export buttons).
import { register } from 'node:module';
register('./lib/jsxLoaderHooks.mjs', import.meta.url);
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
let failed = 0;
const check = (name, ok) => { console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}`); if (!ok) failed++; };

globalThis.localStorage = { _m: {}, getItem(k) { return this._m[k] ?? null; }, setItem(k, v) { this._m[k] = String(v); }, removeItem(k) { delete this._m[k]; } };
globalThis.window = globalThis; globalThis.addEventListener = () => {}; globalThis.removeEventListener = () => {};
const quiet = { log: console.log, warn: console.warn };
console.warn = () => {};

const React = (await import('../client/node_modules/react/index.js')).default;
const { renderToStaticMarkup } = await import('../client/node_modules/react-dom/server.js');
const { default: Director } = await import('../client/src/design-studio/components/DesignStudioAiDirector.jsx');
Object.assign(console, quiet);

const props = { layers: [], setLayers: () => {}, selectedLayerIds: [], setSelectedLayerIds: () => {}, showToast: () => {} };

// 1. The chat component
const docked = renderToStaticMarkup(React.createElement(Director, { ...props, docked: true }));
check('docked: renders the chat, open', /ds-roka-chat ds-roka-chat--docked/.test(docked) && /Message ROKA/.test(docked));
check('docked: no floating launcher', !/ds-roka-launcher/.test(docked));
check('docked: no minimize button (the tab is how you leave it)', !/Minimize ROKA chat/.test(docked));
const floating = renderToStaticMarkup(React.createElement(Director, props));
check('floating stays the default: collapsed launcher', /ds-roka-launcher/.test(floating) && !/ds-roka-chat__composer/.test(floating));

const css = fs.readFileSync(path.join(root, 'client/src/design-studio/components/DesignStudioAiDirector.css'), 'utf8');
const dockedRule = css.slice(css.indexOf('.ds-roka-chat.ds-roka-chat--docked {'), css.indexOf('}', css.indexOf('.ds-roka-chat.ds-roka-chat--docked {')));
check('docked CSS: in the page flow, not floating', /position:\s*static/.test(dockedRule) && /height:\s*100%/.test(dockedRule) && /max-height:\s*none/.test(dockedRule));
check('docked CSS: message list fills the panel', /\.ds-roka-chat--docked \.ds-roka-chat__messages \{[^}]*flex:\s*1 1 auto[^}]*max-height:\s*none/.test(css));

// 2. The page
const page = fs.readFileSync(path.join(root, 'client/src/pages/DesignStudioPage.jsx'), 'utf8');
check('right column is 320px, like the video editor', page.includes("gridTemplateColumns: 'auto 1fr 320px'"));
check('opens on the ROKA tab', /useState\('roka'\)/.test(page));
check('a ROKA prompt handed to the page shows the chat', /if \(rokaPrompt\) openRightTab\('roka'\)/.test(page));
check('ROKA | Properties tabs', /id: 'roka', label: 'ROKA'/.test(page) && /id: 'properties', label: 'Properties'/.test(page));
check('Properties gets a dot when a layer is selected while ROKA is open', /dot: rightTab === 'roka' && selectedLayerIds\.length > 0/.test(page));
check('ROKA tab gets a dot for a reply that lands while Properties is open', /if \(rightTabRef\.current !== 'roka'\) setRokaUnread\(true\)/.test(page) && /dot: rokaUnread/.test(page));
check('opening ROKA clears that dot', /if \(tab === 'roka'\) setRokaUnread\(false\)/.test(page));
check('selecting a layer never switches tabs', !/setSelectedLayerIds[^;\n]*setRightTab|setRightTab\('properties'\)/.test(page.replace(/onClick=\{\(\) => openRightTab\(tab\.id\)\}/, '')));
const stage = page.slice(page.indexOf('className="ds-center-stage"'), page.indexOf('3. Right Panel'));
check('the chat is no longer inside the canvas area', !stage.includes('<DesignStudioAiDirector'));
check('the canvas no longer shrinks for the chat', !/rokaChatExpanded|is-chat-expanded|padding-right 180ms/.test(page));
const panel = page.slice(page.indexOf('3. Right Panel'));
const roka = panel.indexOf('<DesignStudioAiDirector'), props2 = panel.slice(roka, panel.indexOf('/>', roka));
check('the chat is docked in the ROKA tab and reports replies', roka > 0 && /\bdocked\b/.test(props2) && /onAssistantReply=\{handleRokaReply\}/.test(props2));
check('both tabs stay mounted (a running request survives switching)', /display: rightTab === 'roka' \? 'flex' : 'none'/.test(panel) && /display: rightTab === 'properties' \? 'block' : 'none'/.test(panel) && panel.includes('<PropertiesInspector'));
check('tabs are announced as tabs', /role="tablist"/.test(panel) && /role="tab"/.test(panel) && /aria-selected=\{rightTab === tab\.id\}/.test(panel) && /role="tabpanel"/.test(panel));

const strip = fs.readFileSync(path.join(root, 'client/src/design-studio/components/SlideStrip.jsx'), 'utf8');
check('the slide-strip workaround for the floating button is gone', !/reserveRight/.test(strip) && !/reserveRight/.test(page));

console.log(failed ? `\n${failed} failed` : '\nall passed');
process.exit(failed ? 1 : 0);
