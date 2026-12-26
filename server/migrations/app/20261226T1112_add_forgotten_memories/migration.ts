#!/usr/bin/env -S node
import type { Contract as End } from '../../snapshots/8ad6bdd6f2f605662870e415936c5adefb9fe6087e49777001fb6a4289526d4f/contract';
import endContract from '../../snapshots/8ad6bdd6f2f605662870e415936c5adefb9fe6087e49777001fb6a4289526d4f/contract.json' with { type: 'json' };
import type { Contract as Start } from '../../snapshots/d9d4a486df123dc25acf4e3dbcc1bf6476a6b9f8e961b22277d349fc6234eb39/contract';
import startContract from '../../snapshots/d9d4a486df123dc25acf4e3dbcc1bf6476a6b9f8e961b22277d349fc6234eb39/contract.json' with { type: 'json' };
import {
  Migration,
  MigrationCLI,
  col,
  fn,
  lit,
  primaryKey,
  sql,
} from '@prisma/orm-postgres/migration';

export default class M extends Migration<Start, End> {
  override readonly startContractJson = startContract;
  override readonly endContractJson = endContract;

  override get operations() {
    return [
      this.createTable({
        schema: 'public',
        table: 'forgotten_memories',
        columns: [
          col('content', 'text', { notNull: true, codecRef: { codecId: 'pg/text@1' } }),
          col('created_at', 'timestamptz(3)', {
            notNull: true,
            default: fn(sql`now()`),
            codecRef: { codecId: 'pg/timestamptz-date@1', typeParams: { precision: 3 } },
          }),
          col('id', 'uuid', { notNull: true, codecRef: { codecId: 'pg/uuid@1' } }),
          col('reply_id', 'uuid', { codecRef: { codecId: 'pg/uuid@1' } }),
          col('tries', 'int4', {
            notNull: true,
            default: lit(0),
            codecRef: { codecId: 'pg/int4@1' },
          }),
          col('try_at', 'timestamptz(3)', {
            notNull: true,
            default: fn(sql`now()`),
            codecRef: { codecId: 'pg/timestamptz-date@1', typeParams: { precision: 3 } },
          }),
          col('user_id', 'uuid', { notNull: true, codecRef: { codecId: 'pg/uuid@1' } }),
        ],
        constraints: [primaryKey(['id'])],
      }),
      this.createIndex({
        schema: 'public',
        table: 'forgotten_memories',
        index: 'forgotten_memories_try_at_idx_75a6592e',
        columns: ['try_at'],
      }),
      this.createIndex({
        schema: 'public',
        table: 'forgotten_memories',
        index: 'forgotten_memories_user_id_idx_6c952402',
        columns: ['user_id'],
      }),
    ];
  }
}

MigrationCLI.run(import.meta.url, M);
