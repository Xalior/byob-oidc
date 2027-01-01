import * as path from 'node:path';
import * as url from 'node:url';
import { existsSync, mkdtempSync, readdirSync, copyFileSync } from 'node:fs';
import cors from 'cors';
import express, { Request, Response, NextFunction, Application } from 'express';
import session from 'express-session';
import flash from 'connect-flash';
import helmet from 'helmet';
import { dirname } from 'desm';
import mustacheExpress from 'mustache-express';
import Provider from 'oidc-provider';
import * as log from './lib/log.js';
import provider_routes from './provider/express.js';
import client_routes from './controller/routes.js';
import morgan from 'morgan';
import csrf from "@dr.pogodin/csurf";

import { config } from './lib/config.js';
import { buildOIDCConfig } from './lib/oidc-config.js';
import { verifyTransporter } from './lib/email.js';
import { initializePlugins, getTheme, getSession, getProvider, getExtensions } from './plugins/registry.js';
import { Client } from './models/clients.js';
import type { LoginField } from './plugins/provider/interface.js';

/** What the login form asks for when a provider does not define it. */
const DEFAULT_LOGIN_FIELD: LoginField = {
    type: 'email',
    label: 'Email address',
    placeholder: 'name@example.com',
    autocomplete: 'username',
};

import * as openidClient from 'openid-client';
import passport from 'passport';
import { Strategy } from 'openid-client/passport';
import type { User as AccountUser } from './plugins-available/providers/simple-sql/account.js';
import * as http from "node:http";
import { tmpdir } from 'node:os';

/**
 * Merge default content partials with data-volume overrides.
 * Copies all files from defaultDir, then overlays any files from overrideDir.
 * Returns a temp directory containing the merged result.
 */
function mergeContentDirs(defaultDir: string, overrideDir: string): string {
    const merged = mkdtempSync(path.join(tmpdir(), 'byob-content-'));

    // Copy defaults
    if (existsSync(defaultDir)) {
        for (const file of readdirSync(defaultDir)) {
            copyFileSync(path.join(defaultDir, file), path.join(merged, file));
        }
    }

    // Overlay with data-volume overrides
    if (existsSync(overrideDir)) {
        for (const file of readdirSync(overrideDir)) {
            copyFileSync(path.join(overrideDir, file), path.join(merged, file));
        }
    }

    return merged;
}


// Extend Express Request type to include user and flash
declare global {
  namespace Express {
    interface Request {
        // @ts-ignore
      user?: AccountUser;
        // @ts-ignore
      logout: (done: (err: any) => void) => void;
      csrfToken: () => string;
    }
    interface Response {
      locals: {
        csrfToken?: string;
        [key: string]: any;
      };
    }
  }
}

declare module 'express-session' {
    interface SessionData {
        destination_path: string;
        remember_me: boolean;
        __mfa_accountId?: string;
        __interaction_uid?: string;
    }
}

const __dirname = dirname(import.meta.url);

let server: http.Server;
let issuer: openidClient.Configuration;

try {
    // ── 1. Initialize all plugins ──────────────────────────────────────
    const pluginConfig = {
        hostname: config.hostname,
        site_name: config.site_name,
        mode: config.mode,
        provider_url: config.provider_url,
        smtp: config.smtp,
        debug: config.debug,
    };

    await initializePlugins({
        provider: config.provider,
        session: config.session,
        theme: config.theme,
        mfa: config.mfa,
        extensions: config.extensions,
        plugin_dir: config.plugin_dir,
    }, pluginConfig);

    // Not awaited: a slow or unreachable mail server must not hold up startup.
    void verifyTransporter();

    // ── 2. Wire client finder into session adapter ─────────────────────
    const sessionPlugin = getSession();
    sessionPlugin.setClientFinder(async (clientId: string) => {
        return Client.findByClientId(clientId);
    });

    // ── 3. Build OIDC config ───────────────────────────────────────────
    const oidcConfig = buildOIDCConfig(config);
    const providerPlugin = getProvider();
    oidcConfig.findAccount = providerPlugin.findAccount.bind(providerPlugin);

    // ── 4. Create Express app ──────────────────────────────────────────
    const app: Application = express();

    // Logger
    // Queries stay out of the access log: they hold reset codes, login codes and CSRF tokens
    const withoutQuery = (address: string | undefined): string | undefined => address?.split('?')[0];
    morgan.token('url', (req: Request) => withoutQuery(req.originalUrl || req.url));
    morgan.token('referrer', (req: Request) => withoutQuery(req.headers.referer));
    app.use(morgan('combined', { stream: log.logstream }));

    // Session
    app.use(session({
        secret: config.session_secret,
        resave: false,
        saveUninitialized: true,
        cookie: { secure: true },
    }));

    // Body parsing for app routes (oidc-provider has its own)
    app.use(
        ['/register', '/profile', '/lost_password', '/reset_password', '/reconfirm', '/interaction'],
        express.urlencoded({ extended: true })
    );

    // CSRF protection
    const csrfProtection = csrf({
        cookie: false,
        ignoreMethods: ['GET', 'HEAD', 'OPTIONS']
    });

    app.use((req: Request, res: Response, next: NextFunction) => {
        if (req.path.startsWith('/token') ||
            req.path.startsWith('/session/end/confirm')
        ) {
            next();
        } else {
            csrfProtection(req, res, next);
        }
    });

    app.use((req: Request, res: Response, next: NextFunction) => {
        if (!req.path.startsWith('/token')
            && !req.path.startsWith('/session/end/confirm')
        ) {
            res.locals.csrfToken = req.csrfToken();
        }
        next();
    });

    app.use(flash());
    app.use(cors());

    // ── 5. Theme static assets ─────────────────────────────────────────
    const theme = getTheme();
    const assetsDir = theme.assetsDir();
    if (assetsDir) {
        app.use('/theme', express.static(assetsDir));
    }

    // Helmet security
    const directives = helmet.contentSecurityPolicy.getDefaultDirectives();
    delete directives['form-action'];
    app.use(helmet({
        contentSecurityPolicy: {
            useDefaults: false,
            directives,
        },
    }));

    app.use(passport.authenticate('session'));

    // ── 6. Template engine ─────────────────────────────────────────────
    // Merge default content partials with data-volume overrides
    const defaultContentDir = path.join(__dirname, '../content');
    const dataContentDir = path.join(__dirname, '../data/content');
    const contentDir = mergeContentDirs(defaultContentDir, dataContentDir);
    app.engine('mustache', mustacheExpress(contentDir));
    app.set('view engine', 'mustache');

    // Use theme-specific layouts if they exist, otherwise fall back to default views
    const themeLayoutsDir = theme.layoutsDir();
    const defaultViewsDir = path.join(__dirname, 'views');
    const viewsDir = themeLayoutsDir && existsSync(themeLayoutsDir) ? themeLayoutsDir : defaultViewsDir;
    app.set('views', viewsDir);

    // What the login form asks a person to type. LOGIN_LABEL overrides the
    // label and placeholder the provider gives.
    const providerLoginField = getProvider().loginField ?? DEFAULT_LOGIN_FIELD;
    app.locals.login_field = config.login_label
        ? { ...providerLoginField, label: config.login_label, placeholder: config.login_label.toLowerCase() }
        : providerLoginField;

    // Which account management links the pages may show. A provider that does
    // not serve a route must not be linked to it, or the link is a 404.
    const capabilities = getProvider().capabilities ?? {};
    app.locals.registration_enabled = Boolean(config.client_features.registration && capabilities.registration);
    app.locals.password_reset_enabled = Boolean(capabilities.passwordReset);
    app.locals.profile_enabled = Boolean(capabilities.profile);

    // ── 7. Render locals injection ─────────────────────────────────────
    const hide_headers: string[] = ['login', 'mfa', 'register'];

    app.use((req: Request, res: Response, next: NextFunction) => {
        const orig = res.render;

        res.render = async (view: string, locals?: Record<string, any>) => {
            locals = locals || {};

            if (req.user) {
                const account = await providerPlugin.findAccount(req, (req.user as any).sub);
                if (account) {
                    const claims = await account.claims('id_token', 'email');
                    req.user = claims as any;
                }
            }

            const renderLocals = {
                ...locals,
                errors: req.flash('error'),
                infos: req.flash('info'),
                warnings: req.flash('warning'),
                successes: req.flash('success'),
                user: req.user,
                csrfToken: res.locals.csrfToken,
                site_name: config.site_name,
                hide_header: hide_headers.includes(view)
            };

            app.render(view, renderLocals, (err: Error | null, html?: string) => {
                if (err) throw err;
                if (!html) throw new Error('No HTML rendered');
                orig.call(res, '_layout', {
                    ...renderLocals,
                    // @ts-ignore
                    body: html,
                });
            });
        };

        next();
    });

    // ── 8. Routes ──────────────────────────────────────────────────────
    const provider_url = new URL(config.provider_url);

    // Core + provider + extension routes
    client_routes(app);

    // Passport SSO login/callback/logout
    app.get('/login',
        passport.authenticate(provider_url.host, {
            failureRedirect: '/login',
            failureFlash: true,
            keepSessionInfo: true
        })
    );

    app.get('/callback',
        passport.authenticate(provider_url.host, {
            failureRedirect: '/login',
            failureFlash: true,
            keepSessionInfo: true
        }),
        function(req: Request, res: Response) {
            // Clear any stale flash messages from prior failed attempts
            req.flash('error');
            req.flash('warning');
            res.redirect('/');
        }
    );

    app.get('/logout', (req: Request, res: Response) => {
        req.logout(() => {
            res.redirect(
                openidClient.buildEndSessionUrl(issuer, {
                    post_logout_redirect_uri: `${req.protocol}://${req.get('host')}`,
                }).href,
            );
        });
    });

    passport.serializeUser((user: any, cb: (err: any, user: any) => void) => {
        cb(null, user);
    });

    passport.deserializeUser((user: any, cb: (err: any, user: any) => void) => {
        return cb(null, user);
    });

    // ── 9. OIDC Provider ───────────────────────────────────────────────
    const adapter = sessionPlugin.getAdapterConstructor();

    // Strip app-only keys that would confuse oidc-provider
    const oidcProvider = new Provider(config.provider_url, { adapter, ...oidcConfig });

    app.enable('trust proxy');
    oidcProvider.proxy = true;

    oidcProvider.addListener('server_error', (ctx: any, error: any) => {
        // Not ctx itself: it holds the request's cookies and credentials
        console.error(`ERROR: ${ctx.method} ${ctx.path}`, error);
    });

    // HTTPS redirect
    app.use((req: Request, res: Response, next: NextFunction) => {
        if (req.secure) {
            next();
        } else if (['GET', 'HEAD'].includes(req.method)) {
            res.redirect(url.format({
                protocol: 'https',
                host: req.get('host'),
                pathname: req.originalUrl,
            }));
        } else {
            res.status(400).json({
                error: 'invalid_request',
                error_description: 'Please use HTTPS for secure communication.',
            });
        }
    });

    // Interaction routes (delegates to provider + MFA plugins)
    provider_routes(app, oidcProvider);

    app.use(oidcProvider.callback());

    // ── 10. Start server ───────────────────────────────────────────────
    server = app.listen(config.port, config.bind_address, () => {
        console.info(`Application is listening on ${config.bind_address} port ${config.port}`);
        console.info(`Check /.well-known/openid-configuration for details.`);
    });

    // ── 11. Self-discovery + Passport strategy ─────────────────────────
    console.info("Beginning period of self discovery: ", config.provider_url);

    const maxRetries = 30;
    const retryInterval = 1000;
    let attempts = 0;
    let discoveredIssuer: openidClient.Configuration | undefined;

    while (attempts < maxRetries) {
        try {
            discoveredIssuer = await openidClient.discovery(
                new URL(config.provider_url),
                config.client_id,
                config.client_secret,
            );
            break;
        } catch (err: any) {
            attempts++;
            if (attempts >= maxRetries) {
                console.error(`Failed to discover issuer after ${maxRetries} attempts.`);
                throw err;
            }
            console.log(`Discovery attempt ${attempts} failed, retrying in ${retryInterval}ms...`);
            await new Promise((resolve) => setTimeout(resolve, retryInterval));
        }
    }

    if (!discoveredIssuer) {
        throw new Error("Discovery failed: issuer is undefined");
    }

    issuer = discoveredIssuer;
    console.log('Discovered issuer:', issuer.serverMetadata());

    passport.use(new Strategy({
        'config': issuer,
        'scope': 'openid email',
        'callbackURL': `${config.provider_url}callback`
    }, async (tokens: any, verified: (err: Error | null, user: any) => void) => {
            const this_claim = tokens.claims();
            const me = await openidClient.fetchUserInfo(issuer, tokens.access_token, this_claim.sub);
            console.log("openidClient.fetchUserInfo: ", me);
            verified(null, this_claim);
        }
    ));

    // ── 12. Error handling (must be last) ──────────────────────────────
    app.use((err: any, req: Request, res: Response, next: NextFunction) => {
        if (err.code === 'EBADCSRFTOKEN') {
            console.error(`ERROR: CSRF token validation failed - IP:${req.ip} - ${req.method} ${req.path}`);
            return res.status(403).render('error', {
                message: 'Security validation failed. Please try again.'
            });
        }

        // Not err itself: a parser's error holds the form, and a database error holds the query
        console.error(err?.stack ?? err);
        res.status(500).render('error', {});
    });
} catch (err) {
    // @ts-ignore
    if (server?.listening) server.close();
    console.error('Error occurred:', err);
    process.exitCode = 1;
}
