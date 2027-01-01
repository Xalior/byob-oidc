import { randomBytes, type KeyObject } from 'node:crypto';
import { createServer, type Server, type Socket } from 'node:net';
import { plainAddress } from './address.ts';
import { derive, macMatches, type PairingKeys } from './keys.ts';
import { requestQr } from './qr.ts';
import type { Settings } from './settings.ts';
import { addKey, replaceKey } from './store.ts';

// The longest line from a Next is PAIR or SIGN with 64 hex digits
const LINE_MAX = 128;
const FIRST_LINE_MS = 10_000;
const CLOSE_MS = 5_000;
const RESULT_MS = 60_000;

export type PairingState = 'pending' | 'approved' | 'storing' | 'paired' | 'denied' | 'failed';

interface Pairing extends PairingKeys {
    authcode: string;
    state: PairingState;
    link: Link;
    address: string;
    nonce: string;
    /** Who approved or denied it */
    sub: string;
    display: string;
    label: string | null;
    /** Key ID of the Next to replace, or empty for a new one */
    replaces: string;
    replaced: boolean;
}

/** One connection from a Next. */
class Link {
    private text = '';
    private timer: NodeJS.Timeout;
    closing = false;

    constructor(private socket: Socket, onLine: (line: string) => void, private onClose: () => void) {
        this.timer = this.startTimer(FIRST_LINE_MS);
        socket.on('data', (data) => {
            if (this.closing) return;
            this.text += data.toString('latin1');
            for (let end; !this.closing && (end = this.text.indexOf('\n')) !== -1;) {
                const line = this.text.slice(0, end);
                this.text = this.text.slice(end + 1);
                if (line.length > LINE_MAX) return this.close('ERR Bad');
                onLine(line);
            }
            if (!this.closing && this.text.length > LINE_MAX) this.close('ERR Bad');
        });
        // 'close' always follows
        socket.on('error', () => {});
        socket.on('close', () => {
            clearTimeout(this.timer);
            this.closing = true;
            this.onClose();
        });
    }

    private startTimer(ms: number): NodeJS.Timeout {
        return setTimeout(() => this.close('ERR Expired'), ms);
    }

    setDeadline(ms: number): void {
        clearTimeout(this.timer);
        this.timer = this.startTimer(ms);
    }

    clearDeadline(): void {
        clearTimeout(this.timer);
    }

    send(line: string): void {
        if (!this.closing) this.socket.write(`${line}\n`);
    }

    close(line: string): void {
        if (this.closing) return;
        this.closing = true;
        clearTimeout(this.timer);
        this.socket.end(`${line}\n`);
        setTimeout(() => this.socket.destroy(), CLOSE_MS).unref();
        this.onClose();
    }
}

/** The pairing socket and the pairings in progress, which are only in memory. */
export class PairingServer {
    private server: Server;
    private sockets = new Set<Socket>();
    private pairings = new Map<string, Pairing>();
    private counts = new Map<string, number>();
    private countTimer: NodeJS.Timeout;

    constructor(
        private settings: Settings,
        private serverKey: KeyObject,
        private pageUrl: (authcode: string) => string,
    ) {
        this.server = createServer((socket) => this.connect(socket));
        this.server.maxConnections = settings.maxSockets;
        this.countTimer = setInterval(() => this.counts.clear(), 60_000).unref();
    }

    async listen(): Promise<void> {
        await new Promise<void>((resolve, reject) => {
            this.server.once('error', reject);
            this.server.listen(this.settings.pairPort, this.settings.pairHost, resolve);
        });
        this.server.on('error', (error) => console.error(`nbnid: pairing socket: ${error.message}`));
    }

    async close(): Promise<void> {
        clearInterval(this.countTimer);
        const closed = new Promise((resolve) => this.server.close(resolve));
        for (const socket of this.sockets) socket.destroy();
        this.pairings.clear();
        await closed;
    }

    private connect(socket: Socket): void {
        const address = plainAddress(socket.remoteAddress ?? '');
        if (!address) {
            socket.destroy();
            return;
        }
        this.sockets.add(socket);
        socket.on('close', () => this.sockets.delete(socket));

        let authcode = '';
        const link = new Link(socket, (line) => {
            const pairing = this.pairings.get(authcode);
            if (pairing?.state === 'storing') return;

            const pair = /^PAIR ([0-9a-f]{64})$/.exec(line);
            const sign = /^SIGN ([0-9a-f]{64})$/.exec(line);
            if (pair && !authcode && this.countPair(address)) {
                authcode = randomBytes(32).toString('base64url');
                void this.begin(link, authcode, Buffer.from(pair[1], 'hex'), address);
            } else if (pairing?.state === 'approved') {
                void this.sign(pairing, sign?.[1] ?? '');
            } else {
                link.close('ERR Bad');
            }
        }, () => {
            const state = this.pairings.get(authcode)?.state;
            if (state === 'pending' || state === 'approved') this.pairings.delete(authcode);
        });
    }

    private countPair(address: string): boolean {
        const count = (this.counts.get(address) ?? 0) + 1;
        this.counts.set(address, count);
        return count <= this.settings.pairsPerMinute;
    }

    private async begin(link: Link, authcode: string, nextPublic: Buffer, address: string): Promise<void> {
        const deadline = Date.now() + this.settings.pairSeconds * 1000;
        link.setDeadline(this.settings.pairSeconds * 1000);
        try {
            const keys = derive(this.serverKey, nextPublic);
            const qr = await requestQr(this.settings, this.pageUrl(authcode));
            if (link.closing) return;
            const seconds = Math.max(1, Math.ceil((deadline - Date.now()) / 1000));
            this.pairings.set(authcode, {
                ...keys, authcode, state: 'pending', link, address,
                nonce: '', sub: '', display: '', label: null, replaces: '', replaced: false,
            });
            link.send(`QR ${qr.slug} ${seconds} ${qr.size} ${qr.rows}`);
        } catch (error) {
            console.error(`nbnid: pairing did not start: ${(error as Error).message}`);
            link.close('ERR Bad');
        }
    }

    private async sign(pairing: Pairing, mac: string): Promise<void> {
        const { link } = pairing;
        if (!macMatches(pairing.key, 'nbnid', pairing.nonce, mac)) {
            this.finish(pairing, 'failed');
            return link.close('ERR Bad');
        }
        link.clearDeadline();
        pairing.state = 'storing';
        try {
            if (pairing.replaces) pairing.replaced = await replaceKey(pairing.replaces, pairing);
            else await addKey(pairing);
        } catch (error) {
            console.error(`nbnid: key not stored: ${(error as NodeJS.ErrnoException).code}`);
            this.finish(pairing, 'failed');
            return link.close('ERR Bad');
        }
        this.finish(pairing, 'paired');
        link.close(pairing.display ? `OK ${pairing.display}` : 'OK');
    }

    /** Keeps the result for the page, for a short time after the pairing. */
    private finish(pairing: Pairing, state: PairingState): void {
        pairing.state = state;
        setTimeout(() => this.pairings.delete(pairing.authcode), RESULT_MS).unref();
    }

    /** What sub may see of a pairing. After the answer, only the user who gave it sees it. */
    look(authcode: string, sub: string): { state: PairingState; check: string; replaced: string | null } | null {
        const pairing = this.pairings.get(authcode);
        if (!pairing || (pairing.state !== 'pending' && pairing.sub !== sub)) return null;
        const replaced = pairing.replaced ? pairing.label ?? pairing.replaces : null;
        return { state: pairing.state, check: pairing.check, replaced };
    }

    /** replaces is the key ID of one of sub's own Nexts, or empty for a new Next. */
    approve(authcode: string, sub: string, display: string, label: string | null, replaces = ''): void {
        const pairing = this.pairings.get(authcode);
        if (pairing?.state !== 'pending') return;
        pairing.state = 'approved';
        pairing.sub = sub;
        pairing.display = display;
        pairing.label = label;
        pairing.replaces = replaces;
        pairing.nonce = randomBytes(16).toString('hex');
        pairing.link.send(`NONCE ${pairing.nonce}`);
    }

    deny(authcode: string, sub: string): void {
        const pairing = this.pairings.get(authcode);
        if (pairing?.state !== 'pending') return;
        pairing.sub = sub;
        this.finish(pairing, 'denied');
        pairing.link.close('ERR Denied');
    }
}
