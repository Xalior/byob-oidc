import { isIP } from 'node:net';

/** One spelling for each address: a dual-stack socket reports IPv4 as ::ffff:192.0.2.1. */
export function plainAddress(address: string): string | null {
    const plain = address.toLowerCase().replace(/^::ffff:(?=\d+\.)/, '');
    return isIP(plain) ? plain : null;
}
