#!/usr/bin/env -S node
import type { Contract as Start } from '../../snapshots/8ad6bdd6f2f605662870e415936c5adefb9fe6087e49777001fb6a4289526d4f/contract';
import startContract from '../../snapshots/8ad6bdd6f2f605662870e415936c5adefb9fe6087e49777001fb6a4289526d4f/contract.json' with { type: 'json' };
import type { Contract as End } from '../../snapshots/fdf42bb47373d3adcc04679566e0df5f6878f2f688772363b816ec0909bbd5fc/contract';
import endContract from '../../snapshots/fdf42bb47373d3adcc04679566e0df5f6878f2f688772363b816ec0909bbd5fc/contract.json' with { type: 'json' };
import { Migration, MigrationCLI, col, fn, primaryKey, sql } from '@prisma/orm-postgres/migration';

export default class M extends Migration<Start, End> {
  override readonly startContractJson = startContract;
  override readonly endContractJson = endContract;

  override get operations() {
    return [
      this.createTable({
        schema: 'public',
        table: 'attachments',
        columns: [
          col('bytes', 'bytea', { notNull: true, codecRef: { codecId: 'pg/bytea@1' } }),
          col('contents', 'jsonb', { codecRef: { codecId: 'pg/jsonb@1' } }),
          col('created_at', 'timestamptz(3)', {
            notNull: true,
            default: fn(sql`now()`),
            codecRef: { codecId: 'pg/timestamptz-date@1', typeParams: { precision: 3 } },
          }),
          col('height', 'int4', { codecRef: { codecId: 'pg/int4@1' } }),
          col('id', 'uuid', { notNull: true, codecRef: { codecId: 'pg/uuid@1' } }),
          col('kind', 'text', { notNull: true, codecRef: { codecId: 'pg/text@1' } }),
          col('message_id', 'uuid', { codecRef: { codecId: 'pg/uuid@1' } }),
          col('name', 'text', { notNull: true, codecRef: { codecId: 'pg/text@1' } }),
          col('size', 'int4', { notNull: true, codecRef: { codecId: 'pg/int4@1' } }),
          col('user_id', 'uuid', { notNull: true, codecRef: { codecId: 'pg/uuid@1' } }),
          col('width', 'int4', { codecRef: { codecId: 'pg/int4@1' } }),
        ],
        constraints: [primaryKey(['id'])],
      }),
      this.addColumn({
        schema: 'public',
        table: 'chat_messages',
        column: col('attachments', 'jsonb', { codecRef: { codecId: 'pg/jsonb@1' } }),
      }),
      this.createIndex({
        schema: 'public',
        table: 'attachments',
        index: 'attachments_drafts_5adb55f7',
        columns: ['created_at'],
        extras: { where: sql`(message_id IS NULL)` },
      }),
      this.createIndex({
        schema: 'public',
        table: 'attachments',
        index: 'attachments_user_id_created_at_idx_b562028f',
        columns: ['user_id', 'created_at'],
      }),
    ];
  }
}

MigrationCLI.run(import.meta.url, M);
