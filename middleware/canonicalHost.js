// The app is served on one address. Cookies, sessions and browser storage are
// per origin, so the short form of the domain forwards to www instead of
// serving a second copy. 308 keeps the method and body.
const REDIRECT_HOSTS = { 'vibedstudio.com': 'www.vibedstudio.com' };

function canonicalHost(req, res, next) {
    const target = REDIRECT_HOSTS[String(req.hostname || '').toLowerCase()];
    if (!target) return next();
    return res.redirect(308, `https://${target}${req.originalUrl}`);
}

module.exports = { canonicalHost };
