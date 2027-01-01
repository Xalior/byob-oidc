import { sql } from 'drizzle-orm';
import { char, index, mysqlTable, timestamp, varchar } from 'drizzle-orm/mysql-core';

// schema.sql makes this table. The plugin does not make or change it.
export const nbnid_keys = mysqlTable('nbnid_keys', {
    key_id: char('key_id', { length: 16 }).primaryKey(),
    sub: varchar('sub', { length: 255 }).notNull(),
    hmac_key: char('hmac_key', { length: 32 }).notNull(),
    created_at: timestamp('created_at').notNull().default(sql`CURRENT_TIMESTAMP`),
    last_seen_at: timestamp('last_seen_at').notNull().default(sql`CURRENT_TIMESTAMP`),
    last_address: varchar('last_address', { length: 45 }).notNull(),
    label: varchar('label', { length: 64 }),
}, (table) => [index('nbnid_keys_sub').on(table.sub)]);
