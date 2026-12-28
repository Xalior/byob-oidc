import { generateKeyPairSync } from 'node:crypto';
import { writeFileSync } from 'node:fs';
import { publicHalf } from './keys.ts';

const file = process.argv[2];
if (!file) {
    console.error('usage: make-key.ts FILE');
    process.exit(2);
}

const { privateKey } = generateKeyPairSync('x25519');
// wx: an existing key is never replaced
writeFileSync(file, privateKey.export({ format: 'pem', type: 'pkcs8' }), { mode: 0o600, flag: 'wx' });
console.log(`SERVER_KEY=${publicHalf(privateKey).toString('hex')}`);
