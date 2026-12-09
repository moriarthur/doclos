// Part 2: Data Model - Database configuration with TypeORM
import { DataSource, DataSourceOptions } from 'typeorm';
import * as dotenv from 'dotenv';
import * as path from 'path';
import * as fs from 'fs';
import * as dns from 'dns';

// Force IPv4 — WSL2 doesn't route IPv6 to external hosts
dns.setDefaultResultOrder('ipv4first');

// Explicitly import entities for Webpack compatibility
import { User } from '../modules/auth/entities/user.entity';
import { RefreshSession } from '../modules/auth/entities/refresh-session.entity';
import { PasswordResetToken } from '../modules/auth/entities/password-reset-token.entity';
import { Customer } from '../modules/documents/entities/customer.entity';
import { Document } from '../modules/documents/entities/document.entity';
import { Invoice } from '../modules/documents/entities/invoice.entity';
import { InvoiceItem } from '../modules/documents/entities/invoice-item.entity';
import { FieldExtraction } from '../modules/documents/entities/field-extraction.entity';
import { Job } from '../modules/jobs/entities/job.entity';
import { AuditLog } from '../modules/jobs/entities/audit-log.entity';
import { PendingStorageDeletion } from '../modules/storage/entities/pending-storage-deletion.entity';

// Load .env file early for TypeORM configuration
// From dist/apps/backend/database, we need to go up 4 levels to reach project root
// From src/apps/backend/database during dev, we need to go up 3 levels
const possibleEnvPaths = [
  path.join(__dirname, '../../../.env'), // From src during dev
  path.join(__dirname, '../../../../.env'), // From dist during build
  path.join(process.cwd(), '../../.env'), // Relative to working directory
];

for (const envPath of possibleEnvPaths) {
  if (fs.existsSync(envPath)) {
    dotenv.config({ path: envPath });
    break;
  }
}

// Parse DATABASE_URL to get individual components
const databaseUrl = process.env.DATABASE_URL || '';
let host, port, username, password, database;

try {
  // P2-6 (audit): new URL() instead of a regex — the regex broke on
  // URL-encoded or special-character passwords
  const parsed = new URL(databaseUrl);
  username = decodeURIComponent(parsed.username);
  password = decodeURIComponent(parsed.password);
  host = parsed.hostname;
  port = parsed.port;
  database = parsed.pathname.replace(/^\//, '');
} catch {
  // Leave undefined — env-var fallbacks below apply, ConfigModule
  // validation reports the missing DATABASE_URL at boot
}

export const dataSourceOptions: DataSourceOptions = {
  type: 'postgres',
  host: host || process.env.DB_HOST,
  port: port ? parseInt(port, 10) : (process.env.DB_PORT ? parseInt(process.env.DB_PORT, 10) : 5432),
  username: username || process.env.DB_USERNAME,
  password: password || process.env.DB_PASSWORD,
  database: database || process.env.DB_NAME,
  // Explicitly list entities for Webpack compatibility
  entities: [
    User,
    RefreshSession,
    PasswordResetToken,
    Customer,
    Document,
    Invoice,
    InvoiceItem,
    FieldExtraction,
    Job,
    AuditLog,
    PendingStorageDeletion,
  ],
  // P1-5 (audit): __dirname is src/database — the old path pointed at a
  // nonexistent src/database/database/migrations
  migrations: [__dirname + '/migrations/*{.ts,.js}'],
  // P1-5 (audit): schema changes go through migrations only — never sync
  synchronize: false,
  // Log only failed queries — normal per-query logging was flooding the logs.
  logging: ['error'],
  // Supabase Pooler requires SSL. H-8 (audit wave 3): certificate verification
  // is ON — the pooler chain is issued by the private "Supabase Root 2021 CA",
  // which Node's built-in store doesn't trust, so it's pinned via DB_CA_CERT_PATH
  // (apps/backend/certs/supabase-prod-ca-2021.crt, sha256-fingerprint-checked
  // against the live pooler connection). Relative paths resolve from
  // apps/backend (works for both src and dist layouts); DB_CA_CERT_PATH takes
  // precedence. DB_SSL_REJECT_UNAUTHORIZED=false remains the escape hatch ONLY
  // for a TLS-intercepting corporate proxy / AV that re-signs certs.
  ssl: host?.includes('pooler.supabase.com')
    ? process.env.DB_CA_CERT_PATH
      ? {
          ca: fs.readFileSync(
            path.isAbsolute(process.env.DB_CA_CERT_PATH)
              ? process.env.DB_CA_CERT_PATH
              : path.resolve(__dirname, '../..', process.env.DB_CA_CERT_PATH),
            'utf8',
          ),
          rejectUnauthorized: true,
        }
      : { rejectUnauthorized: process.env.DB_SSL_REJECT_UNAUTHORIZED !== 'false' }
    : false,
};

// Default data source for CLI commands
export default new DataSource(dataSourceOptions);
