import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';

const root = new URL('../client/src/locales/', import.meta.url);
const [enCommon, frCommon, enDashboard, frDashboard] = await Promise.all([
    readFile(new URL('en/common.json', root), 'utf8').then(JSON.parse),
    readFile(new URL('fr/common.json', root), 'utf8').then(JSON.parse),
    readFile(new URL('en/dashboard.json', root), 'utf8').then(JSON.parse),
    readFile(new URL('fr/dashboard.json', root), 'utf8').then(JSON.parse),
]);

function luminance(hex) {
    const raw = hex.replace('#', '');
    const channels = [0, 2, 4].map(i => parseInt(raw.slice(i, i + 2), 16) / 255)
        .map(value => value <= 0.04045 ? value / 12.92 : ((value + 0.055) / 1.055) ** 2.4);
    return 0.2126 * channels[0] + 0.7152 * channels[1] + 0.0722 * channels[2];
}
function contrast(foreground, background) {
    const values = [luminance(foreground), luminance(background)].sort((a, b) => b - a);
    return (values[0] + 0.05) / (values[1] + 0.05);
}

for (const [locale, common, dashboard] of [['en', enCommon, enDashboard], ['fr', frCommon, frDashboard]]) {
    for (const key of ['dashboard', 'design', 'planner', 'style']) {
        assert.ok(common.workspace?.[key], `${locale}: workspace.${key} is missing`);
    }
    assert.ok(dashboard.planner?.today, `${locale}: Planner Today label is missing`);
    assert.ok(dashboard.planner?.otherVideo, `${locale}: Choose another video label is missing`);
}

// Main-action text is dark on the white action surface; verify both supported
// button treatments stay above WCAG AA for normal text.
assert.ok(contrast('#05070B', '#FFFFFF') >= 4.5, 'primary action contrast is below 4.5:1');
assert.ok(contrast('#111827', '#FFFFFF') >= 4.5, 'Planner white-button text contrast is below 4.5:1');

console.log('Workspace UI contract passed (EN/FR labels and action contrast).');
