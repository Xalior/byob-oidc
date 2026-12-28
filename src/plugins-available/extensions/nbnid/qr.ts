import type { Settings } from './settings.ts';

const TIMEOUT_MS = 10_000;

export interface QrSlug {
    slug: string;
    size: number;
    rows: string;
}

/** Asks the QR API (docs/plugins/nbnid.md) for a slug that leads to url. */
export async function requestQr(settings: Settings, url: string): Promise<QrSlug> {
    const response = await fetch(settings.qrApiUrl, {
        method: 'POST',
        headers: { authorization: `Bearer ${settings.qrApiToken}`, 'content-type': 'application/json' },
        body: JSON.stringify({ url, ttl: settings.pairSeconds }),
        redirect: 'error',
        signal: AbortSignal.timeout(TIMEOUT_MS),
    });
    if (response.status !== 201) throw new Error(`the QR API answered ${response.status}`);

    const { slug, qr } = await response.json() as { slug: string; qr: { size: number; rows: string[] } };
    const rows = qr.rows.join('');
    if (!/^[0-9A-Z]{1,4}$/.test(slug) || !Number.isInteger(qr.size) || !/^[0-9a-f]+$/.test(rows)
        || rows.length !== qr.size * Math.ceil(qr.size / 8) * 2) {
        throw new Error('the QR API sent a reply that is not valid');
    }
    return { slug, size: qr.size, rows };
}
