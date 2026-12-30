// The desktop "New project" window: every pick or drop used to REPLACE the
// files chosen before it, so choosing clips one at a time kept only the last.
import fs from 'node:fs';
let failed = 0;
const check = (name, ok) => { console.log(`${ok ? 'ok  ' : 'FAIL'} ${name}`); if (!ok) failed++; };
const { isProjectMedia, mergePickedFiles, fileKey, formatFileSize } = await import('../client/src/utils/newProjectFiles.js');

const f = (name, type, size = 1000, lastModified = 1) => ({ name, type, size, lastModified });
const a = f('interview.mp4', 'video/mp4');
const b = f('broll.MOV', '');              // Chrome gives some .mov no type
const c = f('logo.png', 'image/png');
const d = f('notes.pdf', 'application/pdf');

check('video, image and untyped .mov are media', isProjectMedia(a) && isProjectMedia(c) && isProjectMedia(b));
check('a PDF is not', !isProjectMedia(d));
let files = mergePickedFiles([], [a]);
files = mergePickedFiles(files, [b, d]);
files = mergePickedFiles(files, [c, a]);
check('picks add up in pick order', files.map(x => x.name).join(',') === 'interview.mp4,broll.MOV,logo.png');
check('the same file picked twice is kept once', files.length === 3);
check('a same-named but different file is kept', mergePickedFiles(files, [f('interview.mp4', 'video/mp4', 2000)]).length === 4);
check('merging does not change the current list', files.length === 3);
check('file keys differ by size', fileKey(a) !== fileKey(f('interview.mp4', 'video/mp4', 2000)));
check('sizes read plainly', formatFileSize(2048) === '2 KB' && formatFileSize(5 * 1024 ** 2) === '5.0 MB' && formatFileSize(1.5 * 1024 ** 3) === '1.5 GB');

const page = fs.readFileSync(new URL('../client/src/pages/DashboardPage.jsx', import.meta.url), 'utf8');
const modal = page.slice(page.indexOf('function NewProjectModal'), page.indexOf('function NewProjectModal') + 6000);
check('the window merges new picks into the chosen files', /mergePickedFiles\(files, picked\)/.test(modal));
check('...lists each chosen file with a remove button', /files\.map\(file =>/.test(modal) && /removeFile\(key\)/.test(modal));
check('...clears the input so the same file can be picked again', /event\.target\.value = ''/.test(modal));
check('...and the picker allows several files', /type="file" accept="video\/\*,audio\/\*,image\/\*" multiple/.test(modal));
for (const lang of ['en', 'fr']) {
    const j = JSON.parse(fs.readFileSync(new URL(`../client/src/locales/${lang}/dashboard.json`, import.meta.url), 'utf8'));
    check(`${lang}: list and remove labels exist`, !!j.newModal.selectedList && /\{\{name\}\}/.test(j.newModal.removeFile));
}
console.log(failed ? `\n${failed} failed` : '\nall passed');
process.exit(failed ? 1 : 0);
