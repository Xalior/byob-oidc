import { and, desc, eq, sql } from 'drizzle-orm';
import { db } from '../../../db/index.ts';
import { nbnid_keys } from './schema.ts';

export interface PairedNext {
    id: string;
    paired: Date;
    seen: Date;
    address: string;
    label: string | null;
}

export interface NewKey {
    id: string;
    sub: string;
    key: Buffer;
    address: string;
    label: string | null;
}

export interface StoredKey {
    sub: string;
    key: Buffer;
    address: string;
    fresh: boolean;
}

export async function checkTable(): Promise<void> {
    await db.select({ id: nbnid_keys.key_id, label: nbnid_keys.label }).from(nbnid_keys).limit(1);
}

export async function addKey({ id, sub, key, address, label }: NewKey): Promise<void> {
    await db.insert(nbnid_keys).values({ key_id: id, sub, hmac_key: key.toString('hex'), last_address: address, label });
}

/** Puts the new key in the row of the old one. False when that row was gone, and the new key got a row of its own. */
export async function replaceKey(oldId: string, next: NewKey): Promise<boolean> {
    const [result] = await db.update(nbnid_keys).set({
        key_id: next.id,
        hmac_key: next.key.toString('hex'),
        last_address: next.address,
        created_at: sql`NOW()`,
        last_seen_at: sql`NOW()`,
    }).where(and(eq(nbnid_keys.key_id, oldId), eq(nbnid_keys.sub, next.sub)));
    if (result.affectedRows === 1) return true;
    await addKey(next);
    return false;
}

// The times are read as Unix times, because Drizzle takes a TIMESTAMP for UTC whatever the session's time zone is.
export async function listKeys(sub: string): Promise<PairedNext[]> {
    const rows = await db.select({
        id: nbnid_keys.key_id,
        paired: sql<number>`UNIX_TIMESTAMP(${nbnid_keys.created_at})`,
        seen: sql<number>`UNIX_TIMESTAMP(${nbnid_keys.last_seen_at})`,
        address: nbnid_keys.last_address,
        label: nbnid_keys.label,
    }).from(nbnid_keys).where(eq(nbnid_keys.sub, sub)).orderBy(desc(nbnid_keys.last_seen_at), nbnid_keys.key_id);
    return rows.map((row) => ({ ...row, paired: new Date(row.paired * 1000), seen: new Date(row.seen * 1000) }));
}

/** False when sub has no Next with this key ID. */
export async function setLabel(id: string, sub: string, label: string | null): Promise<boolean> {
    try {
        const [result] = await db.update(nbnid_keys).set({ label })
            .where(and(eq(nbnid_keys.key_id, id), eq(nbnid_keys.sub, sub)));
        return result.affectedRows === 1;
    } catch (error) {
        // The core logs the error, and the database's own error has the name in its SQL
        throw new Error(`nbnid: name not stored: ${(error as NodeJS.ErrnoException).code}`);
    }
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
