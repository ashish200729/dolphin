#!/usr/bin/env -S node
import type { Contract as End } from '../../snapshots/5f2c7be9418e08a86f7ac442f4489e7dbf8c1e6ddcbb612617c024440d379b66/contract';
import endContract from '../../snapshots/5f2c7be9418e08a86f7ac442f4489e7dbf8c1e6ddcbb612617c024440d379b66/contract.json' with { type: 'json' };
import type { Contract as Start } from '../../snapshots/e467f620d28d56de0c752bd513661c15564b59b681b8fb539f855ddd8290b25d/contract';
import startContract from '../../snapshots/e467f620d28d56de0c752bd513661c15564b59b681b8fb539f855ddd8290b25d/contract.json' with { type: 'json' };
import { Migration, MigrationCLI, col, lit } from '@prisma/orm-postgres/migration';

export default class M extends Migration<Start, End> {
  override readonly startContractJson = startContract;
  override readonly endContractJson = endContract;

  override get operations() {
    return [
      this.dropConstraint({
        schema: 'public',
        table: 'connections',
        constraint: 'connections_user_id_capability_key',
      }),
      this.dropColumn({ schema: 'public', table: 'audit_log', column: 'error_code' }),
      this.dropColumn({ schema: 'public', table: 'audit_log', column: 'vendor_log_id' }),
      this.dropColumn({ schema: 'public', table: 'connection_attempts', column: 'return_url' }),
      this.dropIndex({
        schema: 'public',
        table: 'connection_attempts',
        index: 'connection_attempts_user_id_status_idx_ad5e5afd',
      }),
      this.dropColumn({ schema: 'public', table: 'connection_attempts', column: 'status' }),
      this.dropIndex({
        schema: 'public',
        table: 'connection_attempts',
        index: 'connection_attempts_vendor_connection_id_idx_03b4c366',
      }),
      this.dropCheckConstraint({
        schema: 'public',
        table: 'connections',
        constraint: 'connections_scopes_elem_not_null_de6fcc8e',
      }),
      this.dropColumn({ schema: 'public', table: 'connections', column: 'scopes' }),
      this.dropColumn({ schema: 'public', table: 'connections', column: 'vendor' }),
      this.dropIndex({
        schema: 'public',
        table: 'connections',
        index: 'connections_user_id_idx_6c952402',
      }),
      this.dropColumn({ schema: 'public', table: 'connections', column: 'capability' }),
      this.dropTable({ schema: 'public', table: 'connector_settings' }),
      this.dropTable({ schema: 'public', table: 'pending_actions' }),
      this.dropColumn({ schema: 'public', table: 'reminders', column: 'source_connection_id' }),
      this.addColumn({
        schema: 'public',
        table: 'connections',
        column: col('mail_checked_at', 'timestamptz(3)', {
          codecRef: { codecId: 'pg/timestamptz-date@1', typeParams: { precision: 3 } },
        }),
      }),
      this.addColumn({
        schema: 'public',
        table: 'connections',
        column: col('new_mail_alerts', 'bool', {
          notNull: true,
          default: lit(false),
          codecRef: { codecId: 'pg/bool@1' },
        }),
      }),
      this.addUnique({
        schema: 'public',
        table: 'connections',
        constraint: 'connections_user_id_connector_id_key',
        columns: ['user_id', 'connector_id'],
      }),
      this.createIndex({
        schema: 'public',
        table: 'connection_attempts',
        index: 'connection_attempts_user_id_vendor_connection_id_idx_51e6931d',
        columns: ['user_id', 'vendor_connection_id'],
      }),
    ];
  }
}

MigrationCLI.run(import.meta.url, M);
