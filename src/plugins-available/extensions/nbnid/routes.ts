import { fileURLToPath } from 'node:url';
import express, { type Application, type NextFunction, type Request, type Response } from 'express';
import { Client } from '../../../models/clients.ts';
import { getProvider } from '../../../plugins/registry.ts';
import { plainAddress } from './address.ts';
import { plainDisplayName, plainLabel } from './display.ts';
import { macMatches, sameText } from './keys.ts';
import type { PairingServer } from './pairing.ts';
import type { Settings } from './settings.ts';
import { findKey, listKeys, markSeen, removeKey, setLabel } from './store.ts';

const view = (name: string) => fileURLToPath(new URL(`./views/${name}.mustache`, import.meta.url));
const KEY_ID = /^[0-9a-f]{16}$/;
const shownTime = (time: Date) => `${time.toISOString().slice(0, 16).replace('T', ' ')} UTC`;

// A form's token is in its action URL: the core checks CSRF before the plugin can parse a body.
const form = express.urlencoded({ extended: false, limit: '4kb' });
const json = express.json({ limit: '4kb' });

/** sub's Nexts as the pages show them. */
async function shownNexts(sub: string) {
    return (await listKeys(sub)).map((next) => ({
        ...next, paired: shownTime(next.paired), seen: shownTime(next.seen), name: next.label ?? next.id,
    }));
}

type Handler = (req: Request, res: Response) => Promise<unknown>;
const guarded = (handler: Handler) => (req: Request, res: Response, next: NextFunction) => {
    res.set('cache-control', 'no-store');
    handler(req, res).catch(next);
};

/** The user's account id, or null after it sent the browser to log in and come back to path. */
function userOrLogin(req: Request, res: Response, path: string): string | null {
    if (req.isAuthenticated() && req.user) return (req.user as { sub?: string }).sub ?? null;
    req.session.destination_path = path;
    res.redirect('/login');
    return null;
}

const field = (req: Request, name: string): string => {
    const value = req.body?.[name];
    return typeof value === 'string' ? value : '';
};

async function mayLogIn(req: Request, sub: string): Promise<boolean> {
    const account = await getProvider().findAccount(req, sub);
    if (!account) return false;
    return !(await account.claims('userinfo', 'email')).suspended;
}

async function displayName(req: Request, sub: string): Promise<string> {
    const account = await getProvider().findAccount(req, sub);
    const claims = await account?.claims('userinfo', 'email');
    return plainDisplayName(String(claims?.display_name ?? ''));
}

function basicCredentials(req: Request): { id: string; secret: string } | null {
    const encoded = /^Basic ([A-Za-z0-9+/]+=*)$/i.exec(req.get('authorization') ?? '')?.[1];
    const [, id, secret] = /^([^:]+):(.*)$/s.exec(Buffer.from(encoded ?? '', 'base64').toString()) ?? [];
    return id ? { id, secret } : null;
}

/** The client_id of the service that calls, or null. MySQL finds a client_id without regard to case; this does not. */
async function authenticatedClient(req: Request): Promise<string | null> {
    const given = basicCredentials(req);
    if (!given) return null;
    const client = await Client.findByClientId(given.id);
    const right = sameText(client?.client_secret ?? '', given.secret);
    return right && client?.client_id === given.id ? client.client_id : null;
}

export function pairPath(authcode: string): string {
    return `/nbnid/${authcode}`;
}

export function registerRoutes(app: Application, settings: Settings, pairings: PairingServer): void {
    app.get('/nbnid', guarded(async (req, res) => {
        const sub = userOrLogin(req, res, '/nbnid');
        if (!sub) return;
        await res.render(view('nexts'), { nexts: await shownNexts(sub) });
    }));

    app.post('/nbnid/name', form, guarded(async (req, res) => {
        const sub = userOrLogin(req, res, '/nbnid');
        if (!sub) return;
        const id = field(req, 'id');
        if (KEY_ID.test(id) && await setLabel(id, sub, plainLabel(field(req, 'name')))) req.flash('success', 'Saved');
        res.redirect(303, '/nbnid');
    }));

    app.post('/nbnid/remove', form, guarded(async (req, res) => {
        const sub = userOrLogin(req, res, '/nbnid');
        if (!sub) return;
        const id = field(req, 'id');
        if (KEY_ID.test(id) && await removeKey(id, sub)) req.flash('success', 'Removed');
        res.redirect(303, '/nbnid');
    }));

    app.get('/nbnid/:authcode', guarded(async (req, res) => {
        const { authcode } = req.params;
        // The core's access log takes the URL from here when the reply ends
        req.originalUrl = pairPath('-');
        const sub = userOrLogin(req, res, pairPath(authcode));
        if (!sub) return;

        const pairing = pairings.look(authcode, sub);
        const state = pairing?.state ?? 'ended';
        const waiting = state === 'approved' || state === 'storing';
        if (waiting) res.set('refresh', '1');
        if (!pairing) res.status(404);
        await res.render(view('pair'), {
            authcode, state, waiting, check: pairing?.check, replaced: pairing?.replaced,
            nexts: state === 'pending' ? await shownNexts(sub) : [],
            [state]: true,
        });
    }));

    app.post('/nbnid/pair', form, guarded(async (req, res) => {
        const authcode = field(req, 'authcode');
        const path = /^[\w-]+$/.test(authcode) ? pairPath(authcode) : '/nbnid';
        const sub = userOrLogin(req, res, path);
        if (!sub) return;
        const action = field(req, 'action');
        if (action === 'approve') {
            pairings.approve(authcode, sub, await displayName(req, sub), plainLabel(field(req, 'name')));
        }
        if (action === 'replace') {
            const old = (await listKeys(sub)).find((next) => next.id === field(req, 'replace'));
            if (old) pairings.approve(authcode, sub, await displayName(req, sub), old.label, old.id);
            else if (pairings.look(authcode, sub)?.state === 'pending') req.flash('error', 'No Next selected');
        }
        if (action === 'deny') pairings.deny(authcode, sub);
        res.redirect(303, path);
    }));

    // Under /token, which the core leaves out of its CSRF check
    app.post('/token/nbnid', guarded(async (req, res) => {
        const clientId = await authenticatedClient(req);
        if (!clientId) {
            return res.status(401).set('www-authenticate', 'Basic realm="nbnid"').json({ error: 'invalid_client' });
        }

        const bad = await new Promise((resolve) => json(req, res, resolve));
        const [id, nonce, mac] = ['id', 'nonce', 'mac'].map((name) => field(req, name));
        const address = plainAddress(field(req, 'address'));
        if (bad || !id || !nonce || !mac || !address) return res.status(400).json({ error: 'invalid_request' });

        const stored = KEY_ID.test(id) ? await findKey(id, settings.trustDays) : null;
        const right = macMatches(stored?.key ?? Buffer.alloc(16), clientId, nonce, mac);
        if (!stored || !right || !await mayLogIn(req, stored.sub)) return res.status(403).json({ error: 'invalid_key' });
        if (!stored.fresh || stored.address !== address || !await markSeen(id)) {
            return res.status(403).json({ error: 'pair_again' });
        }
        return res.json({ sub: stored.sub });
    }));
}
