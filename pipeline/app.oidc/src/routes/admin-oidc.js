const express = require('express');
const { Issuer, generators } = require('openid-client');

const router = express.Router();

let oidcIssuer;
let oidcIssuerUrl;

const getSetting = (req, key, fallback) => {
    if(!req || !req.app || !req.app.config || !req.app.config.oidc){
        return fallback;
    }
    const value = req.app.config.oidc[key];
    return typeof value === 'undefined' || value === null || value === '' ? fallback : value;
};

const getEnv = (names, fallback) => {
    for(const name of names){
        if(process.env[name]){
            return process.env[name];
        }
    }
    return fallback;
};

const oidcConfig = (req) => {
    const issuerUrl = getEnv(['OIDC_ISSUER_URL', 'OIDC_ISSUER'], getSetting(req, 'issuerUrl', ''));
    const clientId = getEnv(['OIDC_CLIENT_ID'], getSetting(req, 'clientId', ''));
    const enabledSetting = getEnv(['OIDC_ENABLED'], getSetting(req, 'enabled', false));
    const enabled = typeof enabledSetting === 'boolean'
        ? enabledSetting
        : String(enabledSetting).toLowerCase() === 'true';

    return {
        enabled,
        issuerUrl,
        clientId,
        clientSecret: getEnv(['OIDC_CLIENT_SECRET'], getSetting(req, 'clientSecret', '')),
        redirectUri: getEnv(['OIDC_REDIRECT_URI', 'OIDC_CALLBACK_URL'], getSetting(req, 'redirectUri', '')),
        scope: getEnv(['OIDC_SCOPE'], getSetting(req, 'scope', 'openid profile email')),
        adminClaim: getEnv(['OIDC_ADMIN_CLAIM'], getSetting(req, 'adminClaim', 'groups')),
        adminValue: getEnv(['OIDC_ADMIN_VALUE'], getSetting(req, 'adminValue', 'admin')),
        adminEmails: getEnv(['OIDC_ADMIN_EMAILS'], getSetting(req, 'adminEmails', '')),
        autoLogin: getEnv(['OIDC_AUTO_LOGIN'], getSetting(req, 'autoLogin', false)),
        postLogoutRedirectUri: getEnv(['OIDC_POST_LOGOUT_REDIRECT_URI'], getSetting(req, 'postLogoutRedirectUri', ''))
    };
};

const getCallbackUrl = (req) => {
    const config = oidcConfig(req);
    if(config.redirectUri){
        return config.redirectUri;
    }
    const baseUrl = req.app.config && req.app.config.baseUrl;
    if(baseUrl){
        return `${baseUrl.replace(/\/$/, '')}/admin/oidc/callback`;
    }
    const host = req.get('host');
    const protocol = req.secured || req.protocol === 'https' ? 'https' : req.protocol;
    return `${protocol}://${host}/admin/oidc/callback`;
};

const getClient = async (req) => {
    const config = oidcConfig(req);
    if(!config.issuerUrl || !config.clientId){
        throw new Error('OIDC is not configured. Set OIDC_ISSUER_URL and OIDC_CLIENT_ID.');
    }

    if(!oidcIssuer || oidcIssuerUrl !== config.issuerUrl){
        oidcIssuerUrl = config.issuerUrl;
        oidcIssuer = await Issuer.discover(config.issuerUrl);
    }

    return new oidcIssuer.Client({
        client_id: config.clientId,
        client_secret: config.clientSecret,
        redirect_uris: [getCallbackUrl(req)],
        response_types: ['code']
    });
};

const claimValues = (claims, claimName) => {
    const value = claims[claimName];
    if(Array.isArray(value)){
        return value;
    }
    if(typeof value === 'string'){
        return value.split(/[,\s]+/).filter(Boolean);
    }
    return [];
};

const isOidcAdmin = (claims, req) => {
    const config = oidcConfig(req);
    const adminEmails = config.adminEmails
        .split(',')
        .map((email) => email.trim().toLowerCase())
        .filter(Boolean);

    const email = (claims.email || claims.preferred_username || '').toLowerCase();
    if(adminEmails.length > 0){
        return adminEmails.includes(email);
    }

    const requiredValues = claimValues(claims, config.adminClaim);
    return requiredValues.includes(config.adminValue);
};

router.get('/admin/oidc', (req, res) => {
    res.redirect('/admin/oidc/login');
});

router.get('/admin/oidc/login', async (req, res, next) => {
    const config = oidcConfig(req);
    if(!config.enabled){
        res.redirect('/admin/login');
        return;
    }

    try{
        const client = await getClient(req);
        const state = generators.state();
        const nonce = generators.nonce();
        req.session.oidcState = state;
        req.session.oidcNonce = nonce;
        req.session.oidcReturnTo = req.query.returnTo || '/admin/dashboard';

        res.redirect(client.authorizationUrl({
            scope: config.scope,
            state,
            nonce
        }));
    }catch(ex){
        next(ex);
    }
});

router.get('/admin/oidc/callback', async (req, res, next) => {
    try{
        const client = await getClient(req);
        const params = client.callbackParams(req);
        const tokenSet = await client.callback(getCallbackUrl(req), params, {
            state: req.session.oidcState,
            nonce: req.session.oidcNonce
        });
        const claims = tokenSet.claims();

        const email = claims.email || claims.preferred_username || claims.upn;
        if(!email){
            throw new Error('OIDC user is missing an email, preferred_username, or upn claim.');
        }

        const db = req.app.db;
        const userEmail = email.toLowerCase();
        let user = await db.users.findOne({ userEmail });

        if(!user){
            const userCount = await db.users.countDocuments({});
            const oidcAdmin = isOidcAdmin(claims, req);
            const doc = {
                usersName: claims.name || claims.given_name || userEmail,
                userEmail,
                userPassword: null,
                isAdmin: userCount === 0 ? true : oidcAdmin,
                isOwner: userCount === 0
            };
            const inserted = await db.users.insertOne(doc);
            user = Object.assign({}, doc, { _id: inserted.insertedId });
        }

        req.session.user = user.userEmail;
        req.session.loginEmail = user.userEmail;
        req.session.usersName = user.usersName;
        req.session.userId = user._id.toString();
        req.session.isAdmin = user.isAdmin;

        delete req.session.oidcState;
        delete req.session.oidcNonce;

        const returnTo = req.session.oidcReturnTo || '/admin/dashboard';
        delete req.session.oidcReturnTo;
        res.redirect(returnTo.startsWith('/') ? returnTo : '/admin/dashboard');
    }catch(ex){
        req.session.message = 'OIDC authentication failed.';
        req.session.messageType = 'danger';
        next(ex);
    }
});

router.post('/admin/oidc/callback', (req, res, next) => {
    req.method = 'GET';
    req.url = '/admin/oidc/callback';
    router.handle(req, res, next);
});

router.get('/adminoidc/callback', (req, res, next) => {
    req.url = '/admin/oidc/callback';
    router.handle(req, res, next);
});

router.post('/adminoidc/callback', (req, res, next) => {
    req.method = 'GET';
    req.url = '/admin/oidc/callback';
    router.handle(req, res, next);
});

router.get('/admin/logout', async (req, res) => {
    const config = oidcConfig(req);
    req.session.user = null;
    req.session.usersName = null;
    req.session.userId = null;
    req.session.isAdmin = null;
    req.session.loginEmail = null;

    if(config.enabled){
        try{
            const client = await getClient(req);
            const endSessionEndpoint = client.issuer.metadata.end_session_endpoint;
            if(endSessionEndpoint){
                const postLogoutRedirectUri = config.postLogoutRedirectUri ||
                    `${req.protocol}://${req.get('host')}/`;
                res.redirect(`${endSessionEndpoint}?${new URLSearchParams({
                    post_logout_redirect_uri: postLogoutRedirectUri,
                    client_id: config.clientId
                }).toString()}`);
                return;
            }
        }catch(ex){
            console.error('OIDC logout discovery failed:', ex.message);
        }
    }

    res.redirect('/');
});

module.exports = router;
