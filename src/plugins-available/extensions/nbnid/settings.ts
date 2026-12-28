/** The plugin's own settings, from the environment. */
export interface Settings {
    pairHost: string;
    pairPort: number;
    serverKeyFile: string;
    qrApiUrl: string;
    qrApiToken: string;
    pairSeconds: number;
    pairsPerMinute: number;
    maxSockets: number;
    trustDays: number;
}

function text(name: string, fallback?: string): string {
    const value = process.env[name] || fallback;
    if (!value) throw new Error(`${name} is not set`);
    return value;
}

function whole(name: string, fallback: number, min: number, max: number): number {
    const value = Number(process.env[name] || fallback);
    if (!Number.isInteger(value) || value < min || value > max) {
        throw new Error(`${name} must be a whole number from ${min} to ${max}`);
    }
    return value;
}

export function readSettings(): Settings {
    return {
        pairHost: text('NBNID_PAIR_HOST', '0.0.0.0'),
        pairPort: whole('NBNID_PAIR_PORT', 48130, 1, 65535),
        serverKeyFile: text('NBNID_SERVER_KEY_FILE'),
        qrApiUrl: text('NBNID_QR_API_URL'),
        qrApiToken: text('NBNID_QR_API_TOKEN'),
        // .nbnid accepts 1 to 3600 seconds in the QR line
        pairSeconds: whole('NBNID_PAIR_SECONDS', 300, 1, 3600),
        pairsPerMinute: whole('NBNID_PAIRS_PER_MINUTE', 10, 1, 1_000_000),
        maxSockets: whole('NBNID_MAX_SOCKETS', 100, 1, 65535),
        trustDays: whole('NBNID_TRUST_DAYS', 7, 1, 36500),
    };
}
