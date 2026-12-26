#!/usr/bin/env -S node
import type { Contract as Start } from '../../snapshots/aeb41dafa59a03c77859d42ccd83616b6df3cb5cc2fbfa4ae01ff6b611d981f0/contract';
import startContract from '../../snapshots/aeb41dafa59a03c77859d42ccd83616b6df3cb5cc2fbfa4ae01ff6b611d981f0/contract.json' with { type: 'json' };
import type { Contract as End } from '../../snapshots/d9d4a486df123dc25acf4e3dbcc1bf6476a6b9f8e961b22277d349fc6234eb39/contract';
import endContract from '../../snapshots/d9d4a486df123dc25acf4e3dbcc1bf6476a6b9f8e961b22277d349fc6234eb39/contract.json' with { type: 'json' };
import { Migration, MigrationCLI, col, lit, sql } from '@prisma/orm-postgres/migration';

export default class M extends Migration<Start, End> {
  override readonly startContractJson = startContract;
  override readonly endContractJson = endContract;

  override get operations() {
    return [
      this.addColumn({
        schema: 'public',
        table: 'memories',
        column: col('needs_indexing', 'bool', {
          notNull: true,
          default: lit(true),
          codecRef: { codecId: 'pg/bool@1' },
        }),
      }),
      this.createIndex({
        schema: 'public',
        table: 'memories',
        index: 'memories_to_index_5475acb9',
        columns: ['id'],
        extras: { where: sql`(needs_indexing)` },
      }),
    ];
  }
}

MigrationCLI.run(import.meta.url, M);
