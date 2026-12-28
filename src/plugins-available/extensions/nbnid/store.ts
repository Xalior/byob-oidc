import { and, desc, eq, sql } from 'drizzle-orm';
import { db } from '../../../db/index.ts';
import { nbnid_keys } from './schema.ts';

export interface PairedNext {
    id: string;
    paired: Date;
    seen: Date;
    address: string;
}

export interface StoredKey {
    sub: string;
    key: Buffer;
    address: string;
    fresh: boolean;
}

export async function checkTable(): Promise<void> {
    await db.select({ id: nbnid_keys.key_id }).from(nbnid_keys).limit(1);
}

export async function addKey(id: string, sub: string, key: Buffer, address: string): Promise<void> {
    await db.insert(nbnid_keys).values({ key_id: id, sub, hmac_key: key.toString('hex'), last_address: address });
}

// The times are read as Unix times, because Drizzle takes a TIMESTAMP for UTC whatever the session's time zone is.
export async function listKeys(sub: string): Promise<PairedNext[]> {
    const rows = await db.select({
        id: nbnid_keys.key_id,
        paired: sql<number>`UNIX_TIMESTAMP(${nbnid_keys.created_at})`,
        seen: sql<number>`UNIX_TIMESTAMP(${nbnid_keys.last_seen_at})`,
        address: nbnid_keys.last_address,
    }).from(nbnid_keys).where(eq(nbnid_keys.sub, sub)).orderBy(desc(nbnid_keys.last_seen_at), nbnid_keys.key_id);
    return rows.map((row) => ({ ...row, paired: new Date(row.paired * 1000), seen: new Date(row.seen * 1000) }));
}

export async function removeKey(id: string, sub: string): Promise<boolean> {
    const [result] = await db.delete(nbnid_keys).where(and(eq(nbnid_keys.key_id, id), eq(nbnid_keys.sub, sub)));
    return result.affectedRows === 1;
}

export async function findKey(id: string, trustDays: number): Promise<StoredKey | null> {
    const [row] = await db.select({
        sub: nbnid_keys.sub,
        key: nbnid_keys.hmac_key,
        address: nbnid_keys.last_address,
        fresh: sql<number>`${nbnid_keys.last_seen_at} > NOW() - INTERVAL ${trustDays} DAY`,
    }).from(nbnid_keys).where(eq(nbnid_keys.key_id, id));
    return row ? { ...row, key: Buffer.from(row.key, 'hex'), fresh: Boolean(row.fresh) } : null;
}

/** False when the key was removed in the meantime. */
export async function markSeen(id: string): Promise<boolean> {
    const [result] = await db.update(nbnid_keys).set({ last_seen_at: sql`NOW()` }).where(eq(nbnid_keys.key_id, id));
    return result.affectedRows === 1;
}
