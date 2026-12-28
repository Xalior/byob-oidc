import {
    createHash, createHmac, createPrivateKey, createPublicKey, diffieHellman, timingSafeEqual,
    type KeyObject,
} from 'node:crypto';

const CROCKFORD = '0123456789ABCDEFGHJKMNPQRSTVWXYZ';
const X25519_SPKI = Buffer.from('302a300506032b656e032100', 'hex');

export interface PairingKeys {
    key: Buffer;
    id: string;
    check: string;
}

export function publicHalf(privateKey: KeyObject): Buffer {
    return createPublicKey(privateKey).export({ format: 'der', type: 'spki' }).subarray(-32);
}

export function readServerKey(pem: Buffer): KeyObject {
    const key = createPrivateKey(pem);
    if (key.asymmetricKeyType !== 'x25519') throw new Error('the server key is not an X25519 key');
    return key;
}

function sha256(...parts: (string | Buffer)[]): Buffer {
    const hash = createHash('sha256');
    for (const part of parts) hash.update(part);
    return hash.digest();
}

/** The derivation in .nbnid's README. Throws when the shared secret is all zero. */
export function derive(serverKey: KeyObject, nextPublic: Buffer): PairingKeys {
    const publicKey = createPublicKey({ key: Buffer.concat([X25519_SPKI, nextPublic]), format: 'der', type: 'spki' });
    const shared = diffieHellman({ privateKey: serverKey, publicKey });
    const serverPublic = publicHalf(serverKey);

    const key = sha256('NBNID1 key', shared, nextPublic, serverPublic).subarray(0, 16);
    const bits = sha256('NBNID1 check', shared, nextPublic, serverPublic).readUInt32BE(0) >>> 2;
    const check = [25, 20, 15, 10, 5, 0].map((shift) => CROCKFORD[(bits >>> shift) & 31]).join('');
    return {
        key,
        id: sha256('NBNID1 id', key).subarray(0, 8).toString('hex'),
        check: `${check.slice(0, 3)}-${check.slice(3)}`,
    };
}

export function sameText(a: string, b: string): boolean {
    return timingSafeEqual(sha256(a), sha256(b));
}

export function macMatches(key: Buffer, name: string, nonce: string, mac: string): boolean {
    return sameText(createHmac('sha256', key).update(`NBNID1 ${name} ${nonce}`).digest('hex'), mac);
}
