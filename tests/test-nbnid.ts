/**
 * Test: the nbnid extension
 *
 * Runs a copy of this server with EXTENSIONS=nbnid against a MySQL and a Redis
 * container of its own, a stand-in for the QR API and a TLS proxy. Everything
 * is on free ports of 127.0.0.1 and is removed at the end.
 *
 * Usage (needs Docker and openssl):
 *   npx tsx tests/test-nbnid.ts
 *
 * NBNID_TEST_DB_IMAGE=mariadb:11.4 runs it on another database image.
 */

import assert from 'node:assert/strict';
import { execFileSync, spawn, type ChildProcess } from 'node:child_process';
import {
    createHash, createHmac, createPublicKey, diffieHellman, generateKeyPairSync, randomBytes, type KeyObject,
} from 'node:crypto';
import {
    cpSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, symlinkSync, writeFileSync,
} from 'node:fs';
import * as http from 'node:http';
import * as https from 'node:https';
import { connect, createServer, type AddressInfo, type Server, type Socket } from 'node:net';
import { tmpdir } from 'node:os';
import * as path from 'node:path';
import { after, before, test } from 'node:test';
import { setTimeout as sleep } from 'node:timers/promises';
import bcrypt from 'bcryptjs';
import mysql from 'mysql2/promise';

const ROOT = path.resolve(import.meta.dirname, '..');
const PLUGIN = path.join(ROOT, 'src/plugins-available/extensions/nbnid');
const DB_IMAGE = process.env.NBNID_TEST_DB_IMAGE || 'mysql:8.4';
const REDIS_IMAGE = 'redis/redis-stack-server:7.4.0-v3';

// Short, so that the expiry test does not wait long
const PAIR_SECONDS = 8;
const PAIRS_PER_MINUTE = 120;
const MAX_SOCKETS = 20;
const QR_TOKEN = randomBytes(12).toString('hex');
const PASSWORD = 'correct horse battery';
const SERVICE = { id: 'test-service', secret: randomBytes(12).toString('hex') };
const USERS = {
    alice: { sub: 'AliceAccount0001', stored: 'Zo\u00eb &amp; &lt;Al&gt; O&#x27;Neil\n&#x2F;2', plain: "Zo\u00eb & <Al> O'Neil/2" },
    bob: { sub: 'BobAccount000001', stored: 'Bob', plain: 'Bob' },
};
type UserName = keyof typeof USERS;

const work = mkdtempSync(path.join(tmpdir(), 'nbnid-test-'));
const containers: string[] = [];
const servers: { close(): void }[] = [];
const secrets = new Set<string>([QR_TOKEN, SERVICE.secret]);
let core: ChildProcess | undefined;
let output = '';
let db: mysql.Connection;
let serverPublic: Buffer;
let qrStatus = 201;
let qrRequests: { url: string; ttl: number }[] = [];
let origin = '';
let ca: Buffer;
let pairPort = 0;

// ── Set-up ──────────────────────────────────────────────────────────────

async function listen(server: Server | http.Server): Promise<number> {
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    return (server.address() as AddressInfo).port;
}

async function freePort(): Promise<number> {
    const server = createServer();
    const port = await listen(server);
    await new Promise((resolve) => server.close(resolve));
    return port;
}

async function until<T>(what: string, seconds: number, attempt: () => Promise<T | undefined | false>): Promise<T> {
    for (const end = Date.now() + seconds * 1000; Date.now() < end; await sleep(25)) {
        const value = await attempt().catch(() => undefined);
        if (value) return value;
    }
    throw new Error(`timed out: ${what}\n${output.slice(-3000)}`);
}

function container(name: string, port: number, inside: number, image: string, env: string[] = []): void {
    const full = `nbnid-test-${process.pid}-${name}`;
    containers.push(full);
    execFileSync('docker', ['run', '-d', '--rm', '--name', full, '-p', `127.0.0.1:${port}:${inside}`,
        ...env.flatMap((one) => ['-e', one]), image], { stdio: 'pipe' });
}

/** Stands in for the QR API that docs/plugins/nbnid.md describes. */
function qrApi(): http.Server {
    return http.createServer(async (req, res) => {
        let body = '';
        for await (const chunk of req) body += chunk;
        const reply = (status: number, value: object) => res.writeHead(status, { 'content-type': 'application/json' }).end(JSON.stringify(value));
        if (req.method !== 'POST' || req.url !== '/api/qr') return reply(404, { message: 'not found' });
        if (req.headers.authorization !== `Bearer ${QR_TOKEN}`) return reply(401, { message: 'token' });
        const { url, ttl } = JSON.parse(body);
        if (!/^https:\/\/.{1,2040}$/.test(url) || !Number.isInteger(ttl) || ttl < 1 || ttl > 3600) return reply(400, { message: 'not valid' });
        if (qrStatus !== 201) return reply(qrStatus, { message: 'full' });
        qrRequests.push({ url, ttl });
        return reply(201, {
            slug: 'K7QF', url: 'HTTPS://QR.EXAMPLE.COM/K7QF', expires_at: new Date(Date.now() + ttl * 1000).toISOString(),
            qr: { size: 21, rows: Array.from({ length: 21 }, (_, y) => (y % 2 ? 'fe9bf8' : '01a0b8')) },
        });
    });
}

function tlsProxy(target: number): https.Server {
    const tls = { key: readFileSync(path.join(work, 'tls.key')), cert: ca };
    return https.createServer(tls, (req, res) => {
        const headers = { ...req.headers, 'x-forwarded-proto': 'https', 'x-forwarded-for': req.socket.remoteAddress };
        const onward = http.request({ host: '127.0.0.1', port: target, path: req.url, method: req.method, headers }, (reply) => {
            res.writeHead(reply.statusCode!, reply.headers);
            reply.pipe(res);
        });
        onward.on('error', () => res.writeHead(502).end());
        req.pipe(onward);
    });
}

before(async () => {
    const [dbPort, redisPort, corePort] = [await freePort(), await freePort(), await freePort()];
    pairPort = await freePort();

    container('db', dbPort, 3306, DB_IMAGE, ['MYSQL_ROOT_PASSWORD=test', 'MYSQL_DATABASE=nbnid']);
    container('redis', redisPort, 6379, REDIS_IMAGE);

    // The server reads data/, .env and log/ from its own directory, so it runs from a copy
    const copy = path.join(work, 'server');
    for (const name of ['src', 'content', 'package.json', 'tsconfig.json', 'drizzle.config.js']) {
        cpSync(path.join(ROOT, name), path.join(copy, name), { recursive: true });
    }
    for (const name of ['node_modules', 'public']) symlinkSync(path.join(ROOT, name), path.join(copy, name));
    mkdirSync(path.join(copy, 'data'));
    mkdirSync(path.join(copy, 'log'));
    const { privateKey } = generateKeyPairSync('rsa', { modulusLength: 2048 });
    writeFileSync(path.join(copy, 'data/jwks.json'), JSON.stringify({
        keys: [{ ...privateKey.export({ format: 'jwk' }), use: 'sig', alg: 'RS256', kid: 'test' }],
    }));

    execFileSync('openssl', ['req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-days', '2', '-subj', '/CN=127.0.0.1',
        '-addext', 'subjectAltName=IP:127.0.0.1', '-keyout', path.join(work, 'tls.key'), '-out', path.join(work, 'tls.crt')], { stdio: 'pipe' });
    ca = readFileSync(path.join(work, 'tls.crt'));

    const keyFile = path.join(work, 'server.pem');
    const made = execFileSync(path.join(ROOT, 'node_modules/.bin/tsx'), [path.join(PLUGIN, 'make-key.ts'), keyFile], { encoding: 'utf8' });
    serverPublic = Buffer.from(/^SERVER_KEY=([0-9a-f]{64})\n$/.exec(made)![1], 'hex');
    assert.equal(statSync(keyFile).mode & 0o777, 0o600);

    const qr = qrApi();
    const proxy = tlsProxy(corePort);
    servers.push(qr, proxy);
    const qrPort = await listen(qr);
    const host = `127.0.0.1:${await listen(proxy)}`;
    origin = `https://${host}`;

    const databaseUrl = `mysql://root:test@127.0.0.1:${dbPort}/nbnid`;
    db = await until('database', 90, () => mysql.createConnection({ uri: databaseUrl, multipleStatements: true }));
    const env = {
        PATH: process.env.PATH, HOME: process.env.HOME, NODE_EXTRA_CA_CERTS: path.join(work, 'tls.crt'),
        HOSTNAME: host, PORT: String(corePort), BIND_ADDRESS: '127.0.0.1', SITE_NAME: 'Test', DATABASE_URL: databaseUrl,
        CACHE_URL: `redis://127.0.0.1:${redisPort}/`, SMTP_HOST: '127.0.0.1', SMTP_PORT: '9', MFA: 'none',
        COOKIE_KEYS: randomBytes(16).toString('hex'), CLIENT_ID: 'SELF', CLIENT_SECRET: 'self-secret', CLIENT_FEATURES_REGISTRATION: 'false',
        EXTENSIONS: 'nbnid', NBNID_PAIR_HOST: '127.0.0.1', NBNID_PAIR_PORT: String(pairPort), NBNID_SERVER_KEY_FILE: keyFile,
        NBNID_QR_API_URL: `http://127.0.0.1:${qrPort}/api/qr`, NBNID_QR_API_TOKEN: QR_TOKEN,
        NBNID_PAIR_SECONDS: String(PAIR_SECONDS), NBNID_PAIRS_PER_MINUTE: String(PAIRS_PER_MINUTE),
        NBNID_MAX_SOCKETS: String(MAX_SOCKETS),
    };
    execFileSync(path.join(copy, 'node_modules/.bin/drizzle-kit'), ['push', '--force'], { cwd: copy, env, stdio: 'pipe' });
    await db.query(readFileSync(path.join(PLUGIN, 'schema.sql'), 'utf8'));
    const grants = JSON.stringify(['authorization_code']);
    for (const [id, secret, uris] of [['SELF', 'self-secret', [`${origin}/callback`]], [SERVICE.id, SERVICE.secret, []]]) {
        await db.execute(
            `INSERT INTO clients (client_id, client_secret, grant_requirements, grant_types, redirect_uris, post_logout_redirect_uris)
             VALUES (?, ?, '[]', ?, ?, '[]')`, [id, secret, grants, JSON.stringify(uris)] as string[]);
    }

    core = spawn(process.execPath, ['--import', 'tsx', 'src/server.ts'], { cwd: copy, env });
    core.stdout!.on('data', (data) => { output += data; });
    core.stderr!.on('data', (data) => { output += data; });
    await until('server start', 90, async () => output.includes('Discovered issuer'));
    assert.match(output, /Plugin loaded: extension\/nbnid/);

    const hash = await bcrypt.hash(PASSWORD, 4);
    for (const [name, user] of Object.entries(USERS)) {
        await db.execute('INSERT INTO users (account_id, email, password, verified, display_name) VALUES (?, ?, ?, 1, ?)',
            [user.sub, `${name}@example.com`, hash, user.stored]);
    }
});

after(async () => {
    if (core && core.exitCode === null) {
        const gone = new Promise((resolve) => core!.once('exit', resolve));
        core.kill();
        await gone;
    }
    await db?.end();
    for (const server of servers) server.close();
    for (const name of containers) execFileSync('docker', ['rm', '-f', '-v', name], { stdio: 'pipe' });
    rmSync(work, { recursive: true, force: true });
});

// ── A browser ───────────────────────────────────────────────────────────

interface Page { status: number; url: string; body: string; headers: http.IncomingHttpHeaders }

class Browser {
    private cookies = new Map<string, string>();

    async request(method: string, url: string, form?: Record<string, string>): Promise<Page> {
        const target = new URL(url, origin);
        const body = form && new URLSearchParams(form).toString();
        const headers: Record<string, string> = { cookie: [...this.cookies].map(([name, value]) => `${name}=${value}`).join('; ') };
        if (body !== undefined) headers['content-type'] = 'application/x-www-form-urlencoded';
        const page = await new Promise<Page>((resolve, reject) => {
            const req = https.request(target, { method, headers, ca, agent: false }, async (res) => {
                let text = '';
                for await (const chunk of res) text += chunk;
                resolve({ status: res.statusCode!, url: target.pathname, body: text, headers: res.headers });
            });
            req.on('error', reject).end(body);
        });
        for (const cookie of page.headers['set-cookie'] ?? []) {
            const [, name, value] = /^([^=]+)=([^;]*)/.exec(cookie)!;
            if (value) this.cookies.set(name, value); else this.cookies.delete(name);
        }
        if ([302, 303].includes(page.status)) return this.request('GET', new URL(page.headers.location!, target).href);
        return page;
    }

    get(url: string): Promise<Page> {
        return this.request('GET', url);
    }

    async logIn(name: UserName, page: Page): Promise<Page> {
        assert.match(page.url, /^\/interaction\//);
        const [, action] = /action="(\/interaction\/[^"]+\/login)"/.exec(page.body)!;
        return this.request('POST', action, { _csrf: csrf(page), login: `${name}@example.com`, password: PASSWORD });
    }

    /** Presses a button of the form with this action. */
    submit(page: Page, action: string, form: Record<string, string>): Promise<Page> {
        const [, target] = new RegExp(`action="(${action}\\?_csrf=[^"]+)"`).exec(page.body)!;
        return this.request('POST', unescaped(target), form);
    }
}

const plain = (html: string) => unescaped(html)
    .replaceAll('&lt;', '<').replaceAll('&gt;', '>').replaceAll('&quot;', '"').replaceAll('&#39;', "'").replaceAll('&amp;', '&');
const unescaped = (text: string) => text.replace(/&#x([0-9A-F]{2});/gi, (_, hex) => String.fromCharCode(parseInt(hex, 16)));
const csrf = (page: Page) => unescaped(/name="_csrf" value="([^"]+)"/.exec(page.body)![1]);
const state = (page: Page) => /data-state="(\w+)"/.exec(page.body)?.[1];
const resultOn = (page: Page) => plain(/id="nbnid-result">([^<]*)</.exec(page.body)?.[1] ?? '');
const choicesOn = (page: Page) => [...page.body.matchAll(/type="radio" name="replace" value="(\w+)" required>/g)].map(([, id]) => id);
const nameOn = (page: Page, id: string) => plain(new RegExp(`<input [^>]*id="nbnid-${id}" [^>]*name="name" value="([^"]*)"`).exec(page.body)![1]);
const keysOn = (page: Page) => [...page.body.matchAll(/data-key="(\w+)"/g)].map(([, id]) => id);

const browsers = new Map<UserName, Promise<Browser>>();
function signedIn(name: UserName): Promise<Browser> {
    if (!browsers.has(name)) {
        browsers.set(name, (async () => {
            const browser = new Browser();
            await browser.logIn(name, await browser.get('/nbnid'));
            return browser;
        })());
    }
    return browsers.get(name)!;
}

// ── A Next ──────────────────────────────────────────────────────────────

const sha256 = (...parts: (string | Buffer)[]) => createHash('sha256').update(Buffer.concat(parts.map((part) => Buffer.from(part)))).digest();
const rawPublic = (key: KeyObject) => key.export({ format: 'der', type: 'spki' }).subarray(-32);

class Next {
    key: Buffer;
    id: string;
    check: string;
    authcode = '';
    closed = false;
    private a: Buffer;
    private socket: Socket;
    private text = '';

    constructor() {
        const pair = generateKeyPairSync('x25519');
        this.a = rawPublic(pair.publicKey);
        const spki = Buffer.concat([Buffer.from('302a300506032b656e032100', 'hex'), serverPublic]);
        const shared = diffieHellman({ privateKey: pair.privateKey, publicKey: createPublicKey({ key: spki, format: 'der', type: 'spki' }) });
        this.key = sha256('NBNID1 key', shared, this.a, serverPublic).subarray(0, 16);
        this.id = sha256('NBNID1 id', this.key).subarray(0, 8).toString('hex');
        const bits = sha256('NBNID1 check', shared, this.a, serverPublic).readUInt32BE(0) >>> 2;
        const code = [25, 20, 15, 10, 5, 0].map((shift) => '0123456789ABCDEFGHJKMNPQRSTVWXYZ'[(bits >>> shift) & 31]).join('');
        this.check = `${code.slice(0, 3)}-${code.slice(3)}`;
        secrets.add(this.key.toString('hex'));

        this.socket = connect(pairPort, '127.0.0.1');
        this.socket.on('data', (data) => { this.text += data; });
        this.socket.on('close', () => { this.closed = true; });
        this.socket.on('error', () => {});
    }

    send(text: string): void {
        this.socket.write(text);
    }

    drop(): void {
        this.socket.destroy();
    }

    async line(seconds = 5): Promise<string> {
        const end = await until('a line for the Next', seconds, async () => this.text.indexOf('\n') + 1);
        const line = this.text.slice(0, end - 1);
        this.text = this.text.slice(end);
        return line;
    }

    get unread(): string {
        return this.text;
    }

    async pair(): Promise<string> {
        const before = qrRequests.length;
        this.send(`PAIR ${this.a.toString('hex')}\n`);
        const line = await this.line();
        const url = qrRequests[before]?.url ?? '';
        this.authcode = url.split('/').at(-1)!;
        if (this.authcode) secrets.add(this.authcode);
        return line;
    }

    mac(name: string, nonce: string): string {
        const mac = createHmac('sha256', this.key).update(`NBNID1 ${name} ${nonce}`).digest('hex');
        secrets.add(mac);
        return mac;
    }

    async sign(): Promise<string> {
        const [, nonce] = /^NONCE ([0-9a-f]{32})$/.exec(await this.line())!;
        this.send(`SIGN ${this.mac('nbnid', nonce)}\n`);
        return this.line();
    }

    async isClosed(): Promise<void> {
        await until('the socket to close', 5, async () => this.closed);
    }
}

async function answer(next: Next, name: UserName, action: 'approve' | 'deny' | 'replace', form: Record<string, string> = {}): Promise<Page> {
    const browser = await signedIn(name);
    const page = await browser.get(`/nbnid/${next.authcode}`);
    assert.equal(state(page), 'pending');
    return browser.submit(page, '/nbnid/pair', { authcode: next.authcode, action, ...form });
}

async function settled(next: Next, name: UserName, wanted: string): Promise<void> {
    const browser = await signedIn(name);
    await until(`the page to say ${wanted}`, 5, async () => state(await browser.get(`/nbnid/${next.authcode}`)) === wanted);
}

async function paired(name: UserName, label = ''): Promise<Next> {
    const next = new Next();
    await next.pair();
    await answer(next, name, 'approve', { name: label });
    assert.equal(await next.sign(), `OK ${USERS[name].plain}`);
    return next;
}

/** A new Next that waits for its SIGN, after the user chose to replace old. */
async function replacing(old: Next, name: UserName): Promise<Next> {
    const next = new Next();
    await next.pair();
    assert.equal(state(await answer(next, name, 'replace', { replace: old.id })), 'approved');
    return next;
}

async function rename(next: Next, name: UserName, label: string): Promise<Page> {
    const browser = await signedIn(name);
    return browser.submit(await browser.get('/nbnid'), '/nbnid/name', { id: next.id, name: label });
}

async function rowCount(name: UserName): Promise<number> {
    const [[{ number }]] = await db.execute<mysql.RowDataPacket[]>('SELECT COUNT(*) AS number FROM nbnid_keys WHERE sub = ?', [USERS[name].sub]);
    return number;
}

async function stored(id: string): Promise<mysql.RowDataPacket | undefined> {
    const [rows] = await db.execute<mysql.RowDataPacket[]>('SELECT *, last_seen_at > NOW() - INTERVAL 1 MINUTE AS recent, created_at > NOW() - INTERVAL 1 MINUTE AS paired_now FROM nbnid_keys WHERE key_id = ?', [id]);
    return rows[0];
}

// ── The login check ─────────────────────────────────────────────────────

interface Check { status: number; body: any }

async function check(next: Next, changes: Record<string, unknown> = {}, client: { id: string; secret: string } | null = SERVICE): Promise<Check> {
    const nonce = randomBytes(16).toString('hex');
    const body = { id: next.id, nonce, mac: next.mac(SERVICE.id, nonce), address: '127.0.0.1', ...changes };
    const headers: Record<string, string> = { 'content-type': 'application/json' };
    if (client) headers.authorization = `Basic ${Buffer.from(`${client.id}:${client.secret}`).toString('base64')}`;
    return new Promise((resolve, reject) => {
        https.request(`${origin}/token/nbnid`, { method: 'POST', headers, ca, agent: false }, async (res) => {
            let text = '';
            for await (const chunk of res) text += chunk;
            resolve({ status: res.statusCode!, body: JSON.parse(text) });
        }).on('error', reject).end(typeof changes.raw === 'string' ? changes.raw : JSON.stringify(body));
    });
}

// ── Tests ───────────────────────────────────────────────────────────────

test('pair and approve, after a login that comes back to the page', async () => {
    const next = new Next();
    const line = await next.pair();
    const [, slug, seconds, size, rows] = /^QR (\w+) (\d+) (\d+) ([0-9a-f]+)$/.exec(line)!;
    assert.deepEqual([slug, size, rows.length], ['K7QF', '21', 21 * 3 * 2]);
    assert.ok(Number(seconds) > PAIR_SECONDS - 3 && Number(seconds) <= PAIR_SECONDS);
    assert.deepEqual(qrRequests.at(-1), { url: `${origin}/nbnid/${next.authcode}`, ttl: PAIR_SECONDS });
    assert.ok(next.authcode.length >= 43);

    const browser = new Browser();
    const page = await browser.logIn('alice', await browser.get(`/nbnid/${next.authcode}`));
    browsers.set('alice', Promise.resolve(browser));
    assert.equal(page.url, `/nbnid/${next.authcode}`);
    assert.equal(state(page), 'pending');
    assert.ok(page.body.includes(next.check));
    assert.equal(next.unread, '');

    const waiting = await browser.submit(page, '/nbnid/pair', { authcode: next.authcode, action: 'approve' });
    assert.equal(state(waiting), 'approved');
    assert.equal(waiting.headers.refresh, '1');
    assert.equal(await stored(next.id), undefined);

    // The second press changes nothing: there is no second NONCE
    await browser.submit(page, '/nbnid/pair', { authcode: next.authcode, action: 'approve' });
    await browser.submit(page, '/nbnid/pair', { authcode: next.authcode, action: 'deny' });
    assert.equal(await next.sign(), `OK ${USERS.alice.plain}`);
    await next.isClosed();
    assert.equal(next.unread, '');
    await settled(next, 'alice', 'paired');

    const row = await stored(next.id);
    assert.deepEqual([row?.sub, row?.hmac_key, row?.last_address], [USERS.alice.sub, next.key.toString('hex'), '127.0.0.1']);
    assert.ok(keysOn(await browser.get('/nbnid')).includes(next.id));
    // The result is for the user who approved
    assert.equal(state(await (await signedIn('bob')).get(`/nbnid/${next.authcode}`)), 'ended');
});

test('deny', async () => {
    const next = new Next();
    await next.pair();
    assert.equal(state(await answer(next, 'alice', 'deny')), 'denied');
    assert.equal(await next.line(), 'ERR Denied');
    await next.isClosed();
    assert.equal(await stored(next.id), undefined);
});

test('expiry, before and after approval', async () => {
    const [idle, silent] = [new Next(), new Next()];
    await idle.pair();
    await silent.pair();
    await answer(silent, 'alice', 'approve');
    assert.match(await silent.line(), /^NONCE /);
    for (const next of [idle, silent]) {
        assert.equal(await next.line(PAIR_SECONDS + 3), 'ERR Expired');
        await next.isClosed();
        const page = await (await signedIn('alice')).get(`/nbnid/${next.authcode}`);
        assert.deepEqual([page.status, state(page)], [404, 'ended']);
        assert.equal(await stored(next.id), undefined);
    }
});

test('dropped socket', async () => {
    const next = new Next();
    await next.pair();
    const browser = await signedIn('alice');
    const page = await browser.get(`/nbnid/${next.authcode}`);
    next.drop();
    await settled(next, 'alice', 'ended');
    assert.equal(state(await browser.submit(page, '/nbnid/pair', { authcode: next.authcode, action: 'approve' })), 'ended');
    assert.equal(await stored(next.id), undefined);
});

test('wrong SIGN', async () => {
    const next = new Next();
    await next.pair();
    await answer(next, 'alice', 'approve');
    await next.line();
    next.send(`SIGN ${'0'.repeat(64)}\n`);
    assert.equal(await next.line(), 'ERR Bad');
    await settled(next, 'alice', 'failed');
    assert.equal(await stored(next.id), undefined);
});

test('lines that are not valid', async () => {
    // All zero is a public key that gives an all-zero shared secret
    for (const text of ['HELLO\n', `PAIR ${'0'.repeat(64)}\n`, `SIGN ${'0'.repeat(64)}\n`, 'x'.repeat(200)]) {
        const next = new Next();
        next.send(text);
        assert.equal(await next.line(), 'ERR Bad');
        await next.isClosed();
    }
    const early = new Next();
    await early.pair();
    early.send(`SIGN ${'0'.repeat(64)}\n`);
    assert.equal(await early.line(), 'ERR Bad');
    await settled(early, 'alice', 'ended');
});

test('the QR API refuses', async () => {
    qrStatus = 503;
    const next = new Next();
    assert.equal(await next.pair(), 'ERR Bad');
    qrStatus = 201;
});

test('CSRF and login guard the forms', async () => {
    const next = new Next();
    await next.pair();
    const alice = await signedIn('alice');
    assert.equal((await alice.request('POST', '/nbnid/pair', { authcode: next.authcode, action: 'approve' })).status, 403);
    const stranger = new Browser();
    const form = await stranger.get('/nbnid');
    const page = await stranger.request('POST', `/nbnid/pair?_csrf=${csrf(form)}`, { authcode: next.authcode, action: 'approve' });
    assert.match(page.url, /^\/interaction\//);
    assert.equal(next.unread, '');
    next.drop();
});

test('a user sees and removes only their own Nexts', async () => {
    const [mine, theirs] = [await paired('alice'), await paired('bob')];
    const [alice, bob] = [await signedIn('alice'), await signedIn('bob')];
    const page = await bob.get('/nbnid');
    assert.deepEqual(keysOn(page), [theirs.id]);
    assert.ok(!keysOn(await alice.get('/nbnid')).includes(theirs.id));

    await bob.submit(page, '/nbnid/remove', { id: mine.id });
    assert.ok(await stored(mine.id));
    assert.deepEqual(keysOn(await bob.submit(page, '/nbnid/remove', { id: theirs.id })), []);
    assert.equal(await stored(theirs.id), undefined);
    assert.deepEqual(await check(theirs), { status: 403, body: { error: 'invalid_key' } });
});

test('the login check', async () => {
    const next = await paired('alice');
    const right = { status: 200, body: { sub: USERS.alice.sub } };
    const invalid = { status: 403, body: { error: 'invalid_key' } };
    const again = { status: 403, body: { error: 'pair_again' } };

    await db.execute('UPDATE nbnid_keys SET last_seen_at = NOW() - INTERVAL 6 DAY WHERE key_id = ?', [next.id]);
    assert.deepEqual(await check(next), right);
    assert.equal((await stored(next.id))?.recent, 1);
    assert.deepEqual(await check(next, { address: '::ffff:127.0.0.1' }), right);

    assert.deepEqual(await check(next, { mac: '0'.repeat(64) }), invalid);
    assert.deepEqual(await check(next, { mac: next.mac('other-service', 'ab'), nonce: 'ab' }), invalid);
    assert.deepEqual(await check(next, { id: '0'.repeat(16) }), invalid);
    assert.deepEqual(await check(next, { id: 'Zo\u00eb' }), invalid);

    assert.deepEqual(await check(next, { address: '192.0.2.1' }), again);
    // A wrong mac does not show that the trust rule would fail
    assert.deepEqual(await check(next, { address: '192.0.2.1', mac: '0'.repeat(64) }), invalid);
    await db.execute('UPDATE nbnid_keys SET last_seen_at = NOW() - INTERVAL 7 DAY WHERE key_id = ?', [next.id]);
    assert.deepEqual(await check(next), again);
    assert.equal((await stored(next.id))?.recent, 0);

    await db.execute('UPDATE nbnid_keys SET last_seen_at = NOW() WHERE key_id = ?', [next.id]);
    await db.execute('UPDATE users SET suspended = 1 WHERE account_id = ?', [USERS.alice.sub]);
    assert.deepEqual(await check(next), invalid);
    await db.execute('UPDATE users SET suspended = 0 WHERE account_id = ?', [USERS.alice.sub]);
    assert.deepEqual(await check(next), right);

    const refused = { status: 401, body: { error: 'invalid_client' } };
    assert.deepEqual(await check(next, {}, { ...SERVICE, secret: 'wrong' }), refused);
    assert.deepEqual(await check(next, {}, { id: 'nobody', secret: '' }), refused);
    assert.deepEqual(await check(next, {}, { ...SERVICE, id: SERVICE.id.toUpperCase() }), refused);
    assert.deepEqual(await check(next, {}, null), refused);

    const malformed = { status: 400, body: { error: 'invalid_request' } };
    for (const changes of [{ address: 'here' }, { nonce: '' }, { mac: 5 }, { raw: '{' }]) {
        assert.deepEqual(await check(next, changes), malformed);
    }
});

test('the approve page, with and without Nexts', async () => {
    await db.execute('DELETE FROM nbnid_keys WHERE sub = ?', [USERS.bob.sub]);
    const bob = await signedIn('bob');
    const actionsOn = (page: Page) => [...page.body.matchAll(/name="action" value="(\w+)"/g)].map(([, action]) => action);

    const first = new Next();
    await first.pair();
    const empty = await bob.get(`/nbnid/${first.authcode}`);
    assert.deepEqual([actionsOn(empty), choicesOn(empty)], [['approve', 'deny'], []]);
    assert.match(empty.body, /<input [^>]*name="name"/);
    await answer(first, 'bob', 'approve', { name: 'Kitchen table Next' });
    await first.sign();
    await settled(first, 'bob', 'paired');
    assert.equal(resultOn(await bob.get(`/nbnid/${first.authcode}`)), 'Paired');
    assert.equal((await stored(first.id))?.label, 'Kitchen table Next');

    const second = await paired('bob');
    assert.equal((await stored(second.id))?.label, null);

    const third = new Next();
    await third.pair();
    const some = await bob.get(`/nbnid/${third.authcode}`);
    assert.deepEqual(actionsOn(some), ['approve', 'replace', 'deny']);
    assert.deepEqual(choicesOn(some).sort(), [first.id, second.id].sort());
    assert.doesNotMatch(some.body, /\schecked/);
    assert.ok(some.body.includes('Kitchen table Next') && some.body.includes(`>${second.id}<`));
    assert.ok(!some.body.includes(`>${first.id}<`));
    third.drop();
});

test('name, rename and clear', async () => {
    const [next, same] = [await paired('alice'), await paired('alice', 'My black Next')];
    for (const label of ['My black Next', 'My black Next', 'Desk emulator']) {
        const page = await rename(next, 'alice', label);
        assert.deepEqual([page.url, nameOn(page, next.id)], ['/nbnid', label]);
        assert.equal((await stored(next.id))?.label, label);
    }
    for (const label of ['', 'x', ' \r\n\t ']) {
        assert.equal(nameOn(await rename(next, 'alice', label), next.id), label.trim());
        assert.equal((await stored(next.id))?.label, label.trim() || null);
    }
    assert.equal((await stored(same.id))?.label, 'My black Next');
    assert.equal((await check(next)).status, 200);
});

test('odd names', async () => {
    const next = await paired('alice');
    const family = '\u{1F468}\u200D\u{1F469}\u200D\u{1F467}';
    const names = [
        ['<script>alert("1")</script> & \'2\'', '<script>alert("1")</script> & \'2\''],
        ['{{csrfToken}} {{{body}}} &amp;', '{{csrfToken}} {{{body}}} &amp;'],
        ['  \u{1F579}\uFE0F Zo\u00eb\u{1F47E}  ', '\u{1F579}\uFE0F Zo\u00eb\u{1F47E}'],
        ['one\r\ntwo\tthree\u0000\u0085\u2028four', 'onetwothreefour'],
        ['n'.repeat(65), 'n'.repeat(64)],
        ['\u{1F47E}'.repeat(70), '\u{1F47E}'.repeat(64)],
        ['n'.repeat(62) + family, 'n'.repeat(62)],
        ['n'.repeat(59) + family, 'n'.repeat(59) + family],
        ['n'.repeat(63) + ' end', 'n'.repeat(63)],
    ];
    for (const [given, kept] of names) {
        const page = await rename(next, 'alice', given);
        assert.equal((await stored(next.id))?.label, kept);
        assert.equal(nameOn(page, next.id), kept);
        assert.ok(!page.body.includes('<script>alert'));
    }

    await rename(next, 'alice', names[0][0]);
    const other = await replacing(next, 'alice');
    await other.sign();
    await settled(other, 'alice', 'paired');
    const page = await (await signedIn('alice')).get(`/nbnid/${other.authcode}`);
    assert.equal(resultOn(page), `Replaced ${names[0][1]}`);
    assert.ok(!page.body.includes('<script>alert'));
});

test("another user's Next cannot be named", async () => {
    const [mine, theirs] = [await paired('alice', 'Mine'), await paired('bob')];
    const bob = await signedIn('bob');
    const page = await bob.get('/nbnid');
    await bob.submit(page, '/nbnid/name', { id: mine.id, name: 'Not yours' });
    assert.equal((await stored(mine.id))?.label, 'Mine');
    for (const id of ['', 'Zo\u00eb', '0'.repeat(16)]) {
        assert.equal((await bob.submit(page, '/nbnid/name', { id, name: 'Nobody' })).status, 200);
    }
    assert.equal((await bob.request('POST', '/nbnid/name', { id: theirs.id, name: 'No token' })).status, 403);
    assert.equal((await stored(theirs.id))?.label, null);
});

test('replace keeps the name and the row, and ends the old key', async () => {
    for (const label of ['Travel Next', '']) {
        const old = await paired('alice', label);
        await db.execute(`UPDATE nbnid_keys SET created_at = NOW() - INTERVAL 9 DAY, last_seen_at = NOW() - INTERVAL 8 DAY,
            last_address = '192.0.2.9' WHERE key_id = ?`, [old.id]);
        const rows = await rowCount('alice');

        const next = await replacing(old, 'alice');
        assert.ok(await stored(old.id));
        assert.equal(await stored(next.id), undefined);
        assert.equal(await next.sign(), `OK ${USERS.alice.plain}`);
        await settled(next, 'alice', 'paired');
        const alice = await signedIn('alice');
        assert.equal(resultOn(await alice.get(`/nbnid/${next.authcode}`)), `Replaced ${label || old.id}`);

        assert.equal(await rowCount('alice'), rows);
        assert.equal(await stored(old.id), undefined);
        const row = await stored(next.id);
        assert.deepEqual([row?.sub, row?.hmac_key, row?.last_address, row?.label, row?.recent, row?.paired_now],
            [USERS.alice.sub, next.key.toString('hex'), '127.0.0.1', label || null, 1, 1]);
        assert.deepEqual(await check(old), { status: 403, body: { error: 'invalid_key' } });
        assert.deepEqual(await check(next), { status: 200, body: { sub: USERS.alice.sub } });
    }
});

test('a pairing that does not finish leaves the old key working', async () => {
    const old = await paired('alice', 'Still here');
    const rows = await rowCount('alice');

    const denied = new Next();
    await denied.pair();
    await answer(denied, 'alice', 'deny', { replace: old.id });
    assert.equal(await denied.line(), 'ERR Denied');

    const silent = await replacing(old, 'alice');
    assert.match(await silent.line(), /^NONCE /);
    assert.equal(await silent.line(PAIR_SECONDS + 3), 'ERR Expired');

    const dropped = await replacing(old, 'alice');
    assert.match(await dropped.line(), /^NONCE /);
    dropped.drop();
    await settled(dropped, 'alice', 'ended');

    const wrong = await replacing(old, 'alice');
    await wrong.line();
    wrong.send(`SIGN ${'0'.repeat(64)}\n`);
    assert.equal(await wrong.line(), 'ERR Bad');
    await settled(wrong, 'alice', 'failed');

    for (const next of [denied, silent, dropped, wrong]) assert.equal(await stored(next.id), undefined);
    assert.equal(await rowCount('alice'), rows);
    assert.equal((await stored(old.id))?.label, 'Still here');
    assert.equal((await check(old)).status, 200);
});

test("Replace without one of the user's own Nexts leaves the pairing pending", async () => {
    const [mine, theirs] = [await paired('alice'), await paired('bob')];
    const next = new Next();
    await next.pair();
    for (const form of [{}, { replace: '' }, { replace: theirs.id }, { replace: '0'.repeat(16) }, { replace: 'Zo\u00eb' }]) {
        const page = await answer(next, 'alice', 'replace', form as Record<string, string>);
        assert.equal(state(page), 'pending');
        assert.match(page.body, /alert-danger/);
    }
    assert.equal(next.unread, '');
    assert.equal((await check(theirs)).status, 200);

    await answer(next, 'alice', 'replace', { replace: mine.id });
    assert.equal(await next.sign(), `OK ${USERS.alice.plain}`);
    assert.equal((await stored(next.id))?.sub, USERS.alice.sub);
    assert.equal(await stored(mine.id), undefined);
});

test('the Next to replace is removed in the meantime', async () => {
    const old = await paired('alice', 'Gone before SIGN');
    const next = await replacing(old, 'alice');
    const alice = await signedIn('alice');
    await alice.submit(await alice.get('/nbnid'), '/nbnid/remove', { id: old.id });
    assert.equal(await stored(old.id), undefined);
    const rows = await rowCount('alice');

    assert.equal(await next.sign(), `OK ${USERS.alice.plain}`);
    await settled(next, 'alice', 'paired');
    assert.equal(resultOn(await alice.get(`/nbnid/${next.authcode}`)), 'Paired');
    assert.equal(await rowCount('alice'), rows + 1);
    assert.equal((await stored(next.id))?.label, 'Gone before SIGN');
    assert.equal((await check(next)).status, 200);
});

test('a name is not in the log when the database fails', async () => {
    const next = await paired('alice');
    const label = 'Name for a broken table';
    secrets.add(label);
    const alice = await signedIn('alice');
    const page = await alice.get('/nbnid');
    await db.query('ALTER TABLE nbnid_keys RENAME COLUMN label TO away');
    try {
        assert.equal((await alice.submit(page, '/nbnid/name', { id: next.id, name: label })).status, 500);
        await until('the error in the log', 5, async () => output.includes('name not stored: ER_BAD_FIELD_ERROR'));
    } finally {
        await db.query('ALTER TABLE nbnid_keys RENAME COLUMN away TO label');
    }
});

test('limits on sockets and on PAIR', async () => {
    const idle = Array.from({ length: MAX_SOCKETS + 5 }, () => new Next());
    await until('the extra sockets to close', 5, async () => idle.filter((next) => next.closed).length === 5);
    for (const next of idle) next.drop();
    await until('room for a socket', 5, async () => {
        const next = new Next();
        next.send('HELLO\n');
        return await next.line(1) === 'ERR Bad';
    });

    let accepted = 0;
    // The count can start again once during the loop
    for (; accepted <= 2 * PAIRS_PER_MINUTE; accepted++) {
        const next = new Next();
        const line = await next.pair();
        next.drop();
        if (line === 'ERR Bad') break;
    }
    assert.ok(accepted <= 2 * PAIRS_PER_MINUTE);
});

test('no secret is in a log', () => {
    const logs = path.join(work, 'server/log');
    assert.ok(existsSync(logs));
    const access = readdirSync(logs).map((name) => readFileSync(path.join(logs, name), 'utf8')).join('');
    assert.match(access, /GET \/nbnid\/- /);
    for (const secret of secrets) assert.ok(!access.includes(secret) && !output.includes(secret), 'a secret is in a log');
});
