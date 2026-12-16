/** Pick review beats across the edit instead of spending every sample on the opener's layers. */
export function selectAutoFinishReviewLayers(generatedLayers = [], limit = 4) {
    const candidates = generatedLayers.filter(item => {
        const clip = item?.clip;
        if (!clip?.id || !String(clip.id).startsWith('short-') || /caption/i.test(String(clip.id))) return false;
        if (['video', 'audio'].includes(String(item?.track?.type || '').toLowerCase())) return false;
        const label = `${clip.name || ''} ${clip.template?.kind || ''}`.toLowerCase();
        return !/(?:animated )?background|underline|highlight-box|\bburst\b|gradient-wash|particle/i.test(label);
    });
    const hooks = candidates.filter(item => /short-hook/.test(String(item.clip.id)));
    const outros = candidates.filter(item => /short-cta/.test(String(item.clip.id)));
    const body = candidates.filter(item => !/short-hook|short-cta/.test(String(item.clip.id)))
        .sort((a, b) => (Number(a.clip.start) || 0) - (Number(b.clip.start) || 0));
    const max = Math.max(1, Math.min(8, Number(limit) || 4));
    const reserveOutro = outros.length > 0 && max > 1 ? 1 : 0;
    const selected = [];
    const add = item => {
        if (item && !selected.some(existing => existing.clip.id === item.clip.id) && selected.length < max) selected.push(item);
    };
    add(hooks.find(item => item.track?.type === 'text') || hooks.find(item => item.clip.content || item.clip.template?.params?.text) || hooks[0]);

    const bodySlots = Math.max(0, max - selected.length - reserveOutro);
    if (bodySlots > 0 && body.length) {
        const count = Math.min(bodySlots, body.length);
        for (let index = 0; index < count; index += 1) {
            const position = count === 1 ? Math.floor((body.length - 1) / 2)
                : Math.round(index * (body.length - 1) / (count - 1));
            add(body[position]);
        }
    }
    if (reserveOutro) add(outros[outros.length - 1]);
    for (const item of candidates) add(item);
    return selected;
}

