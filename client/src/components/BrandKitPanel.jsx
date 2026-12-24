import React, { useEffect, useRef, useState } from 'react';
import { ImagePlus, RotateCcw, Save, Trash2 } from 'lucide-react';
import { useTranslation } from 'react-i18next';
import useTimelineStore from '../store/useTimelineStore.js';
import { BRAND_DEFAULTS, normalizeBrand } from '../motion/BrandKit.js';

const COLOR_FIELDS = [
    ['accent', 'Accent'],
    ['accent2', 'Second accent'],
    ['text', 'Text'],
    ['surface', 'Surface'],
];

const FONT_OPTIONS = [
    'Anton', 'Bebas Neue', 'Cormorant Garamond', 'DM Sans', 'Geist', 'Inter',
    'JetBrains Mono', 'Montserrat', 'Oswald', 'Playfair Display', 'Plus Jakarta Sans', 'Poppins',
];

const DEFAULT_KIT = normalizeBrand({ ...BRAND_DEFAULTS, name: 'My Brand' });
// The logo is saved inline with the project, and localStorage holds about 5 MB.
const MAX_LOGO_BYTES = 500 * 1024;

/** Project-level brand identity used by ROKA and newly created graphics. */
export default function BrandKitPanel() {
    const { t } = useTranslation('editor');
    const savedBrand = useTimelineStore(state => state.brandKit);
    const setBrandKit = useTimelineStore(state => state.setBrandKit);
    const [draft, setDraft] = useState(() => savedBrand ? normalizeBrand(savedBrand) : DEFAULT_KIT);
    const [notice, setNotice] = useState('');
    const logoInputRef = useRef(null);

    useEffect(() => {
        setDraft(savedBrand ? normalizeBrand(savedBrand) : DEFAULT_KIT);
    }, [savedBrand]);

    const update = (key, value) => setDraft(current => ({ ...current, [key]: value }));
    const save = () => {
        if (!String(draft.name || '').trim()) {
            setNotice(t('brandKit.nameRequired', 'Give this kit a name before saving.'));
            return;
        }
        setBrandKit(normalizeBrand(draft));
        setNotice(t('brandKit.saved', 'Brand Kit saved for this project.'));
    };

    const reset = () => {
        setDraft(DEFAULT_KIT);
        setNotice(t('brandKit.defaultsRestored', 'Default brand values restored. Save to apply them.'));
    };

    const clear = () => {
        setBrandKit(null);
        setNotice(t('brandKit.cleared', 'Brand Kit cleared for this project.'));
    };

    const chooseLogo = event => {
        const file = event.target.files?.[0];
        event.target.value = '';
        if (!file) return;
        if (!/^image\/(?:png|jpeg|webp|svg\+xml)$/i.test(file.type)) {
            setNotice(t('brandKit.logoTypeError', 'Choose a PNG, JPEG, WebP, or SVG logo.'));
            return;
        }
        if (file.size > MAX_LOGO_BYTES) {
            setNotice(t('brandKit.logoSizeError', 'Logo files must be 500 KB or smaller.'));
            return;
        }
        const reader = new FileReader();
        reader.onload = () => {
            if (typeof reader.result === 'string') {
                update('logoUrl', reader.result);
                setNotice(t('brandKit.logoReady', 'Logo added. Save the kit to keep it.'));
            } else {
                setNotice(t('brandKit.logoReadError', 'That logo could not be read.'));
            }
        };
        reader.onerror = () => setNotice(t('brandKit.logoReadError', 'That logo could not be read.'));
        reader.readAsDataURL(file);
    };

    return (
        <section className="space-y-5 p-4" aria-labelledby="brand-kit-heading">
            <header className="space-y-1">
                <h2 id="brand-kit-heading" className="text-sm font-semibold text-foreground">
                    {t('brandKit.title', 'Brand Kit')}
                </h2>
                <p className="text-xs text-muted-foreground">
                    {t('brandKit.description', 'ROKA uses these colors, fonts, and logo for new graphics and designs in this project.')}
                </p>
            </header>

            <label className="block space-y-1.5">
                <span className="text-xs font-medium text-foreground">{t('brandKit.name', 'Kit name')}</span>
                <input
                    value={draft.name || ''}
                    onChange={event => update('name', event.target.value)}
                    maxLength={60}
                    className="w-full min-w-0 box-border rounded-md border border-slate-600 bg-slate-900 px-3 py-2 text-sm text-white outline-none placeholder:text-slate-400 focus:border-cyan-400 focus:ring-2 focus:ring-cyan-400/30"
                    placeholder={t('brandKit.namePlaceholder', 'My Brand')}
                />
            </label>

            <div className="space-y-2">
                <h3 className="text-xs font-semibold uppercase tracking-wide text-muted-foreground">
                    {t('brandKit.colorsHeading', 'Colors')}
                </h3>
                <div className="grid grid-cols-2 gap-2">
                    {COLOR_FIELDS.map(([key, fallback]) => (
                        <label key={key} className="flex min-w-0 items-center gap-2 rounded-md border border-border bg-secondary/40 p-2">
                            <input
                                type="color"
                                aria-label={t(`brandKit.colors.${key}`, fallback)}
                                value={/^#[\da-f]{6}$/i.test(draft[key] || '') ? draft[key] : BRAND_DEFAULTS[key]}
                                onChange={event => update(key, event.target.value.toUpperCase())}
                                className="h-8 w-9 shrink-0 cursor-pointer rounded border-0 bg-transparent p-0"
                            />
                            <span className="min-w-0">
                                <span className="block truncate text-[11px] text-muted-foreground">{t(`brandKit.colors.${key}`, fallback)}</span>
                                <span className="block font-mono text-[11px] text-foreground">{draft[key]}</span>
                            </span>
                        </label>
                    ))}
                </div>
            </div>

            <div className="space-y-2">
                <h3 className="text-xs font-semibold uppercase tracking-wide text-muted-foreground">
                    {t('brandKit.typographyHeading', 'Typography')}
                </h3>
                {['display', 'label', 'body', 'mono'].map(key => (
                    <label key={key} className="flex items-center justify-between gap-3">
                        <span className="text-xs text-foreground">{t(`brandKit.fonts.${key}`, key)}</span>
                        <select
                            value={draft[key] || BRAND_DEFAULTS[key]}
                            onChange={event => update(key, event.target.value)}
                            className="min-w-0 max-w-[65%] rounded-md border border-border bg-secondary px-2 py-2 text-xs text-foreground outline-none focus:ring-1 focus:ring-primary"
                        >
                            {!FONT_OPTIONS.includes(draft[key]) && <option value={draft[key]}>{draft[key]}</option>}
                            {FONT_OPTIONS.map(font => <option key={font} value={font}>{font}</option>)}
                        </select>
                    </label>
                ))}
            </div>

            <div className="space-y-2">
                <h3 className="text-xs font-semibold uppercase tracking-wide text-muted-foreground">
                    {t('brandKit.logoHeading', 'Logo')}
                </h3>
                {draft.logoUrl ? (
                    <div className="flex items-center gap-3 rounded-md border border-border bg-secondary/40 p-2">
                        <img src={draft.logoUrl} alt={t('brandKit.logoPreviewAlt', 'Brand logo preview')} className="h-12 w-12 rounded bg-white object-contain p-1" />
                        <span className="min-w-0 flex-1 truncate text-xs text-muted-foreground">{t('brandKit.logoAdded', 'Logo ready')}</span>
                        <button type="button" onClick={() => update('logoUrl', '')} className="rounded p-2 text-muted-foreground hover:bg-white/10 hover:text-foreground" aria-label={t('brandKit.removeLogo', 'Remove logo')}>
                            <Trash2 size={15} />
                        </button>
                    </div>
                ) : <p className="text-xs text-muted-foreground">{t('brandKit.noLogo', 'Add a logo for branded title and end cards.')}</p>}
                <button type="button" onClick={() => logoInputRef.current?.click()} className="inline-flex items-center gap-2 rounded-md border border-border px-3 py-2 text-xs text-foreground hover:bg-secondary">
                    <ImagePlus size={15} /> {t('brandKit.uploadLogo', 'Upload logo')}
                </button>
                <input ref={logoInputRef} type="file" accept="image/png,image/jpeg,image/webp,image/svg+xml" onChange={chooseLogo} className="hidden" />
            </div>

            {notice && <p role="status" className="text-xs text-muted-foreground">{notice}</p>}

            <div className="flex flex-wrap gap-2 border-t border-border pt-4">
                <button type="button" onClick={save} className="inline-flex flex-1 items-center justify-center gap-2 rounded-md bg-primary px-3 py-2 text-xs font-semibold text-primary-foreground hover:opacity-90">
                    <Save size={14} /> {t('brandKit.save', 'Save Brand Kit')}
                </button>
                <button type="button" onClick={reset} className="inline-flex items-center justify-center gap-2 rounded-md border border-border px-3 py-2 text-xs text-foreground hover:bg-secondary" title={t('brandKit.resetHint', 'Restore the default values')}>
                    <RotateCcw size={14} /> {t('brandKit.reset', 'Reset')}
                </button>
                {savedBrand && <button type="button" onClick={clear} className="inline-flex items-center justify-center gap-2 rounded-md border border-border px-3 py-2 text-xs text-muted-foreground hover:bg-secondary hover:text-foreground">
                    <Trash2 size={14} /> {t('brandKit.clear', 'Clear')}
                </button>}
            </div>
        </section>
    );
}
