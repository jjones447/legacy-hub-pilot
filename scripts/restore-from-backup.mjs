#!/usr/bin/env node
// Database restore script (Slice 10a, Requirement 2; updated LEGACY-RESTORE-REMOTE-FIX-R1)
// Refuses production names/IDs and validates CLI target identity before restore.
// Recreates schema from schema/*.sql in order (statement by statement),
// loads table data in configurable batches, verifies row counts against manifest.json,
// and spot-checks relationships.
// Input preflight caches the complete JSON snapshot before target SQL/config writes.
// This costs snapshot-sized memory, not unbounded-scale/integrity acceptance, and
// does not make later schema, SQL, provider or runtime restore failures atomic.
// SQL writes travel as unchanged UTF8 files; queries use one shell-free argv value.
// Collapsing whitespace would change stored text even when row counts match.
// Audit rows are compared to the preloaded snapshot before success. This proves
// equality to that input, not its provenance, whole-database integrity or atomicity.

import { readdirSync, readFileSync, writeFileSync, unlinkSync, existsSync } from 'node:fs';
import { resolve, join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { execSync, execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import os from 'node:os';
import { privateTable } from '../workers/backup/src/shared-backup-scope.mjs';

const __filename = fileURLToPath(import.meta.url);
const __dirname = dirname(__filename);
const ROOT_DIR = resolve(__dirname, '..');

// Source-configured production ID; account metadata below also guards renamed IDs.
export const PROTECTED_DATABASE_ID = '3c06c3cb-e1a6-426c-ad85-0b8c94616ed2';
const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export function checkTargetDatabase(targetName) {
  if (!targetName || typeof targetName !== 'string') {
    throw new Error('Target database name is required');
  }
  const clean = targetName.trim().toLowerCase();
  if (clean === 'legacy-hub-db') {
    throw new Error("REFUSAL: Target database cannot be the live database 'legacy-hub-db'. Restoring over live DB is strictly prohibited.");
  }
  if (clean === PROTECTED_DATABASE_ID) {
    throw new Error('REFUSAL: Target database cannot be the configured live database UUID.');
  }
}

// CLI restores must use a single verified account identity, never an unchecked
// config binding or a caller-supplied ID that overrides the verified target.
export function resolveRestoreTarget({
  targetDatabase, databaseId = null, configPath = null,
  execFn = execSync, cwd = ROOT_DIR
} = {}) {
  checkTargetDatabase(targetDatabase);
  const target = targetDatabase.trim();
  if (!/^[A-Za-z0-9][A-Za-z0-9_-]*$/.test(target)) {
    throw new Error('REFUSAL: Invalid restore target identifier.');
  }
  if (configPath !== null) {
    throw new Error('REFUSAL: Custom restore configuration is unverified; use the generated target configuration.');
  }
  if (databaseId !== null) {
    checkTargetDatabase(databaseId);
    if (!UUID_PATTERN.test(databaseId)) {
      throw new Error('REFUSAL: Invalid explicit database ID.');
    }
  }

  let records;
  try {
    records = JSON.parse(execFn('npx wrangler d1 list --json', {
      cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'],
      // Preserve the existing CLI token alias without mutating parent state.
      env: { ...process.env, ...(process.env.CLOUDFLARE_API_TOKEN ? {} :
        process.env.CF_API_TOKEN ? { CLOUDFLARE_API_TOKEN: process.env.CF_API_TOKEN } : {}) }
    }));
  } catch (err) {
    throw new Error(`REFUSAL: Cannot verify restore target identity: ${err.message}`);
  }
  if (!Array.isArray(records)) {
    throw new Error('REFUSAL: Invalid database identity list.');
  }
  const matches = records.filter((record) => record && (
    record.name === target || (
      typeof record.uuid === 'string' && record.uuid.toLowerCase() === target.toLowerCase()
    )
  ));
  if (matches.length !== 1) {
    throw new Error('REFUSAL: Restore target identity is missing or ambiguous.');
  }
  const record = matches[0];
  checkTargetDatabase(record.name);
  checkTargetDatabase(record.uuid);
  if (!/^[A-Za-z0-9][A-Za-z0-9_-]*$/.test(record.name) || !UUID_PATTERN.test(record.uuid)) {
    throw new Error('REFUSAL: Invalid resolved database identity.');
  }
  const uuid = record.uuid.toLowerCase();
  if (records.some((entry) => entry && typeof entry.name === 'string'
      && entry.name.trim().toLowerCase() === 'legacy-hub-db'
      && typeof entry.uuid === 'string' && entry.uuid.toLowerCase() === uuid)) {
    throw new Error('REFUSAL: Resolved restore identity aliases the live database.');
  }
  if (databaseId !== null && databaseId.toLowerCase() !== uuid) {
    throw new Error('REFUSAL: Explicit database ID does not match the verified restore target.');
  }
  return { name: record.name, uuid };
}

export function resolveDatabaseId(targetName, { execFn = execSync, cwd = ROOT_DIR } = {}) {
  const uuidRegex = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
  if (uuidRegex.test(targetName)) {
    return targetName;
  }

  try {
    const stdout = execFn('npx wrangler d1 list --json', {
      cwd,
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'pipe']
    });
    const list = JSON.parse(stdout);
    if (Array.isArray(list)) {
      const match = list.find((db) => db.name === targetName || db.uuid === targetName);
      if (match && match.uuid) {
        return match.uuid;
      }
    }
  } catch (err) {
    throw new Error(`Failed to resolve database ID for '${targetName}': ${err.message}`);
  }

  throw new Error(`Database '${targetName}' not found in wrangler d1 list`);
}

export function createTempWranglerConfig(dbName, dbId) {
  if (!dbId || typeof dbId !== 'string' || dbId.endsWith('-id') || dbId.includes('<name>')) {
    throw new Error(`Invalid database ID '${dbId}': placeholder IDs ending in -id are strictly prohibited.`);
  }
  const tmpPath = join(ROOT_DIR, `.wrangler-restore-${Date.now()}-${Math.random().toString(36).slice(2)}.toml`);
  const content = `name = "legacy-hub"\ncompatibility_date = "2026-07-01"\n[[d1_databases]]\nbinding = "DB"\ndatabase_name = "${dbName}"\ndatabase_id = "${dbId}"\n`;
  writeFileSync(tmpPath, content, 'utf8');
  return tmpPath;
}

export function splitSqlStatements(sqlText) {
  if (!sqlText || typeof sqlText !== 'string') return [];
  const statements = [];
  let current = '';
  let inSingleQuote = false;
  let inDoubleQuote = false;
  let inLineComment = false;
  let inBlockComment = false;
  let beginDepth = 0;

  for (let i = 0; i < sqlText.length; i++) {
    const char = sqlText[i];
    const nextChar = sqlText[i + 1];

    if (inLineComment) {
      if (char === '\n') {
        inLineComment = false;
      }
      continue;
    }

    if (inBlockComment) {
      if (char === '*' && nextChar === '/') {
        inBlockComment = false;
        i++;
      }
      continue;
    }

    if (!inSingleQuote && !inDoubleQuote) {
      if (char === '-' && nextChar === '-') {
        inLineComment = true;
        i++;
        continue;
      }
      if (char === '/' && nextChar === '*') {
        inBlockComment = true;
        i++;
        continue;
      }
    }

    if (char === "'" && !inDoubleQuote) {
      if (inSingleQuote && nextChar === "'") {
        current += "''";
        i++;
        continue;
      }
      inSingleQuote = !inSingleQuote;
      current += char;
      continue;
    }

    if (char === '"' && !inSingleQuote) {
      if (inDoubleQuote && nextChar === '"') {
        current += '""';
        i++;
        continue;
      }
      inDoubleQuote = !inDoubleQuote;
      current += char;
      continue;
    }

    if (!inSingleQuote && !inDoubleQuote) {
      const remainingSlice = sqlText.slice(i);
      const beginMatch = remainingSlice.match(/^begin\b/i);
      if (beginMatch) {
        beginDepth++;
      } else {
        const endMatch = remainingSlice.match(/^end\b/i);
        if (endMatch) {
          if (beginDepth > 0) beginDepth--;
        }
      }
    }

    if (char === ';' && !inSingleQuote && !inDoubleQuote) {
      if (beginDepth === 0) {
        const trimmed = current.trim();
        if (trimmed.length > 0) {
          statements.push(trimmed);
        }
        current = '';
        continue;
      }
    }

    current += char;
  }

  const remaining = current.trim();
  if (remaining.length > 0) {
    statements.push(remaining);
  }

  return statements;
}

export function chunkArray(arr, size) {
  if (!Array.isArray(arr) || size <= 0) return [];
  const chunks = [];
  for (let i = 0; i < arr.length; i += size) {
    chunks.push(arr.slice(i, i + size));
  }
  return chunks;
}

export function escapeSqlValue(val) {
  if (val === null || val === undefined) return 'NULL';
  if (typeof val === 'number') return Number.isFinite(val) ? String(val) : 'NULL';
  if (typeof val === 'boolean') return val ? '1' : '0';
  const str = String(val);
  // SQLite TEXT can contain NUL, but SQL source cannot contain a literal NUL.
  // Preserve the complete UTF-8 value rather than truncating or dropping it.
  if (str.includes('\u0000')) return `CAST(X'${Buffer.from(str, 'utf8').toString('hex')}' AS TEXT)`;
  return `'${str.replace(/'/g, "''")}'`;
}

export function buildInsertSql(tableName, rows) {
  if (!rows || rows.length === 0) return '';
  const lines = [];
  for (const row of rows) {
    const cols = Object.keys(row);
    const colList = cols.map((c) => `"${c}"`).join(', ');
    const valList = cols.map((c) => escapeSqlValue(row[c])).join(', ');
    lines.push(`INSERT INTO "${tableName}" (${colList}) VALUES (${valList});`);
  }
  return lines.join('\n');
}

export const TABLE_DEPENDENCY_ORDER = [
  'caregiver',
  'event',
  'content_type',
  'content_item',
  'intake_rate_limit',
  'portal_token',
  'registration',
  'grant_application',
  'award',
  'followup',
  'contact_history',
  'note',
  'agent_change',
  'audit_log'
];

export function sortTablesForInsert(tableNames) {
  return [...tableNames].sort((a, b) => {
    const idxA = TABLE_DEPENDENCY_ORDER.indexOf(a);
    const idxB = TABLE_DEPENDENCY_ORDER.indexOf(b);
    const posA = idxA === -1 ? 999 : idxA;
    const posB = idxB === -1 ? 999 : idxB;
    return posA - posB;
  });
}

export function sortTablesForDelete(tableNames) {
  return [...tableNames].sort((a, b) => {
    const idxA = TABLE_DEPENDENCY_ORDER.indexOf(a);
    const idxB = TABLE_DEPENDENCY_ORDER.indexOf(b);
    const posA = idxA === -1 ? -1 : idxA;
    const posB = idxB === -1 ? -1 : idxB;
    return posB - posA;
  });
}

export function validateAuditSnapshot(rows) {
  const ids = new Set();
  for (const row of rows) {
    if (!Number.isSafeInteger(row.id) || ids.has(row.id)) {
      throw new Error('REFUSAL: Backup audit IDs must be unique safe integers.');
    }
    ids.add(row.id);
  }
}

// Page by validated numeric ID/offset; no snapshot values enter query SQL or logs.
// A truncated result or an additional row must fail, never silently pass counts.
export async function verifyAuditSnapshot(queryFn, expectedRows) {
  if (expectedRows === undefined) {
    return { verified: false, comparedRows: 0, basis: 'audit-not-in-snapshot' };
  }
  validateAuditSnapshot(expectedRows);
  const expected = [...expectedRows].sort((a, b) => a.id - b.id);
  const pageSize = 100;
  for (let offset = 0; offset < expected.length; offset += pageSize) {
    const rows = await queryFn(`SELECT * FROM "audit_log" ORDER BY id LIMIT ${pageSize} OFFSET ${offset}`);
    const length = Math.min(pageSize, expected.length - offset);
    if (!Array.isArray(rows) || rows.length !== length) {
      throw new Error('Audit integrity mismatch: incomplete snapshot comparison.');
    }
    for (let index = 0; index < length; index++) {
      const original = expected[offset + index];
      const actual = rows[index];
      const keys = Object.keys(original);
      if (!actual || typeof actual !== 'object' || Object.keys(actual).length !== keys.length
          || keys.some(key => !Object.hasOwn(actual, key) || actual[key] !== original[key])) {
        throw new Error('Audit integrity mismatch: restored record differs from cached snapshot.');
      }
    }
  }
  const tail = await queryFn(`SELECT * FROM "audit_log" ORDER BY id LIMIT 1 OFFSET ${expected.length}`);
  if (!Array.isArray(tail) || tail.length !== 0) {
    throw new Error('Audit integrity mismatch: unexpected audit rows.');
  }
  return { verified: true, comparedRows: expected.length, basis: 'cached-backup-audit-rows' };
}

export async function spotCheckRelationships(queryFn) {
  const checks = {
    caregiverFound: false,
    caregiverId: null,
    hasGrant: false,
    grantId: null,
    hasAward: false,
    awardId: null,
    followupCount: 0,
    contactHistoryCount: 0,
    noteCount: 0,
    auditLogPreserved: false,
    auditLogCount: 0
  };

  // Find a caregiver that has a grant application and award
  const cgRows = await queryFn(
    `SELECT c.id as caregiver_id, c.first_name, c.last_name, g.id as grant_id, a.id as award_id
     FROM caregiver c
     JOIN grant_application g ON g.caregiver_id = c.id
     LEFT JOIN award a ON a.grant_application_id = g.id
     ORDER BY (CASE WHEN a.id IS NOT NULL THEN 0 ELSE 1 END), c.id
     LIMIT 1`
  );

  if (cgRows && cgRows.length > 0) {
    const cg = cgRows[0];
    checks.caregiverFound = true;
    checks.caregiverId = cg.caregiver_id;
    checks.hasGrant = Boolean(cg.grant_id);
    checks.grantId = cg.grant_id;
    checks.hasAward = Boolean(cg.award_id);
    checks.awardId = cg.award_id;
    const caregiverIdLiteral = escapeSqlValue(cg.caregiver_id);

    // Followups
    const fuRows = await queryFn(`SELECT COUNT(*) as count FROM followup WHERE caregiver_id = ${caregiverIdLiteral}`);
    checks.followupCount = fuRows[0]?.count ?? 0;

    // Contact history
    const chRows = await queryFn(`SELECT COUNT(*) as count FROM contact_history WHERE caregiver_id = ${caregiverIdLiteral}`);
    checks.contactHistoryCount = chRows[0]?.count ?? 0;

    // Notes
    const noteRows = await queryFn(`SELECT COUNT(*) as count FROM note WHERE caregiver_id = ${caregiverIdLiteral}`);
    checks.noteCount = noteRows[0]?.count ?? 0;
  }

  // Audit log count
  const alRows = await queryFn(`SELECT COUNT(*) as count FROM audit_log`);
  checks.auditLogCount = alRows[0]?.count ?? 0;
  // Counts alone cannot establish preservation. restoreDatabase sets this only
  // after exact snapshot comparison; standalone spot checks leave it false.

  return checks;
}

// Compare original file bytes to the supplied manifest, never to reserialized rows.
// The manifest must be independently trusted: these hashes are not authentication.
export function verifyBackupIntegrity(manifest, payloads, { requireIntegrity = false } = {}) {
  const record = value => value !== null && typeof value === 'object'
    && (Object.getPrototypeOf(value) === Object.prototype || Object.getPrototypeOf(value) === null);
  if (typeof requireIntegrity !== 'boolean') throw new Error('REFUSAL: Invalid integrity requirement.');
  if (!record(manifest) || !record(manifest.tables) || !Object.keys(manifest.tables).length) {
    throw new Error('REFUSAL: Invalid backup manifest for integrity verification.');
  }
  if (!Object.hasOwn(manifest, 'integrity')) {
    if (requireIntegrity) throw new Error('REFUSAL: Backup integrity metadata is required.');
    return { verified: false, tableCount: 0, basis: 'legacy-manifest-without-digests' };
  }
  const metadata = manifest.integrity;
  if (!record(metadata) || metadata.algorithm !== 'SHA-256' || metadata.encoding !== 'utf-8'
      || !record(metadata.tables) || !record(manifest.tables) || !(payloads instanceof Map)) {
    throw new Error('REFUSAL: Invalid backup integrity metadata.');
  }
  const names = Object.keys(manifest.tables);
  if (!names.length || Object.keys(metadata.tables).length !== names.length
      || names.some(name => !Object.hasOwn(metadata.tables, name))) {
    throw new Error('REFUSAL: Backup integrity must cover exactly the declared tables.');
  }
  let prefix;
  for (const name of names) {
    const reference = metadata.tables[name];
    const suffix = `/${name}.json`;
    if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(name) || !record(reference)
        || typeof reference.key !== 'string' || !reference.key.endsWith(suffix)
        || !Number.isSafeInteger(reference.byte_length) || reference.byte_length < 0
        || typeof reference.sha256 !== 'string' || !/^[0-9a-f]{64}$/.test(reference.sha256)) {
      throw new Error('REFUSAL: Invalid backup object integrity reference.');
    }
    const objectPrefix = reference.key.slice(0, -suffix.length);
    if (!/^legacy-hub\/[A-Za-z0-9_./-]+$/.test(objectPrefix)
        || objectPrefix.split('/').some(part => part === '' || part === '.' || part === '..')
        || (prefix !== undefined && prefix !== objectPrefix)) {
      throw new Error('REFUSAL: Backup integrity object keys must share one safe prefix.');
    }
    prefix = objectPrefix;
    const bytes = payloads.get(name);
    if (!(bytes instanceof Uint8Array)) throw new Error('REFUSAL: Backup object bytes are unavailable.');
    try { new TextDecoder('utf-8', { fatal: true }).decode(bytes); }
    catch (_) { throw new Error('REFUSAL: Backup object encoding is not valid UTF-8.'); }
    if (bytes.byteLength !== reference.byte_length
        || createHash('sha256').update(bytes).digest('hex') !== reference.sha256) {
      throw new Error('REFUSAL: Backup object bytes do not match integrity metadata.');
    }
  }
  return { verified: true, tableCount: names.length, basis: 'sha256-matches-supplied-manifest' };
}

// A shared snapshot cannot replace a private journal or its login records.
// Refuse the entire operation before dropping even an unrelated table. A
// partial restore could invalidate owner references or revive old sessions.
function sharedDropOrder(rows) {
  if (!Array.isArray(rows) || rows.some(row => typeof row?.name !== 'string'
      || !/^[A-Za-z_][A-Za-z0-9_]*$/.test(row.name))) {
    throw new Error('REFUSAL: Unverified restore target catalog.');
  }
  if (rows.some(row => privateTable(row.name))) {
    throw new Error('REFUSAL: Protected tables exist. Use an isolated shared restore target.');
  }
  return sortTablesForDelete(rows.map(row => row.name));
}

export async function restoreDatabase({
  dumpDir,
  targetDatabase,
  databaseId = null,
  db = null,
  isLocal = true,
  configPath = null,
  schemaDir = null,
  batchSize = 25,
  requireIntegrity = false,
  execFn = execSync,
  execFileFn = execFileSync
} = {}) {
  // 1. Live DB refusal guard
  checkTargetDatabase(targetDatabase);
  if (typeof requireIntegrity !== 'boolean') {
    throw new Error('REFUSAL: Invalid integrity requirement.');
  }
  // Reject invalid batching before metadata lookup, input reads or target SQL.
  // Otherwise zero/NaN can omit inserts after the target has been recreated.
  if (!Number.isSafeInteger(batchSize) || batchSize <= 0) {
    throw new Error('REFUSAL: Restore batch size must be a positive safe integer.');
  }
  let restoreIdentity = null;
  if (db) {
    if (databaseId !== null || configPath !== null) {
      throw new Error('REFUSAL: Direct database fixtures cannot carry CLI identity overrides.');
    }
  } else {
    restoreIdentity = resolveRestoreTarget({ targetDatabase, databaseId, configPath, execFn });
    targetDatabase = restoreIdentity.name;
  }

  const dumpPath = resolve(dumpDir);
  const manifestPath = join(dumpPath, 'manifest.json');
  if (!existsSync(manifestPath)) {
    throw new Error('REFUSAL: Backup manifest is missing.');
  }
  let manifest;
  try {
    manifest = JSON.parse(readFileSync(manifestPath, 'utf8'));
  } catch (_) {
    throw new Error('REFUSAL: Backup manifest is unreadable or invalid JSON.');
  }
  const isPlainRecord = (value) => value !== null && typeof value === 'object'
    && (Object.getPrototypeOf(value) === Object.prototype || Object.getPrototypeOf(value) === null);
  if (!isPlainRecord(manifest) || !isPlainRecord(manifest.tables)
      || Object.keys(manifest.tables).length === 0) {
    throw new Error('REFUSAL: Backup tables must be a nonempty object.');
  }
  const identifierPattern = /^[A-Za-z_][A-Za-z0-9_]*$/;
  const tableNames = Object.keys(manifest.tables);
  if (tableNames.some(privateTable) || readdirSync(dumpPath).some(privateTable)) {
    throw new Error('REFUSAL: Protected backup content requires separate recovery.');
  }
  const tableRows = new Map();
  const tableBytes = new Map();
  // Validate and preload every declared file, including zero-count tables, before
  // either restore branch can prepare/execute target SQL or create CLI files.
  for (const tableName of tableNames) {
    if (!identifierPattern.test(tableName)) {
      throw new Error('REFUSAL: Invalid backup table identifier.');
    }
    const expectedCount = manifest.tables[tableName];
    if (!Number.isSafeInteger(expectedCount) || expectedCount < 0) {
      throw new Error('REFUSAL: Backup row counts must be safe nonnegative integers.');
    }
    const tableFile = join(dumpPath, `${tableName}.json`);
    if (!existsSync(tableFile)) {
      throw new Error('REFUSAL: A required backup table file is missing.');
    }
    let rows;
    try {
      const bytes = readFileSync(tableFile);
      tableBytes.set(tableName, bytes);
      rows = JSON.parse(bytes.toString('utf8'));
    } catch (_) {
      throw new Error('REFUSAL: A backup table file is unreadable or invalid JSON.');
    }
    if (!Array.isArray(rows) || rows.length !== expectedCount) {
      throw new Error('REFUSAL: Backup table rows must be an array matching the declared count.');
    }
    for (const row of rows) {
      if (!isPlainRecord(row) || Object.keys(row).length === 0) {
        throw new Error('REFUSAL: Backup rows must be nonempty objects.');
      }
      for (const [column, value] of Object.entries(row)) {
        if (!identifierPattern.test(column)) {
          throw new Error('REFUSAL: Invalid backup column identifier.');
        }
        if (!(value === null || typeof value === 'string' || typeof value === 'boolean'
            || (typeof value === 'number' && Number.isFinite(value)))) {
          throw new Error('REFUSAL: Backup values must be finite JSON scalars.');
        }
      }
    }
    tableRows.set(tableName, rows);
  }
  const integrityVerification = verifyBackupIntegrity(manifest, tableBytes, { requireIntegrity });
  tableBytes.clear(); // Release original bytes before schema/target operations.
  if (tableRows.has('audit_log')) validateAuditSnapshot(tableRows.get('audit_log'));

  const schemasPath = schemaDir ? resolve(schemaDir) : join(ROOT_DIR, 'schema');
  const schemaFiles = readdirSync(schemasPath)
    .filter((f) => f.endsWith('.sql'))
    .sort();

  // If a direct db instance (or DatabaseSync) is passed
  if (db) {
    // 0. Drop existing tables if any
    const existingRes = typeof db.prepare === 'function'
      ? await db.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%' AND name NOT LIKE '_cf_%' ORDER BY name").all()
      : await db.all("SELECT name FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%' AND name NOT LIKE '_cf_%' ORDER BY name");
    const dropOrder = sharedDropOrder(Array.isArray(existingRes) ? existingRes
      : existingRes?.success === true ? existingRes.results : null);
    if (dropOrder.length) {
      const fullDrop = ['PRAGMA foreign_keys = OFF;',
        ...dropOrder.map(t => `DROP TABLE IF EXISTS "${t}";`),
        'PRAGMA foreign_keys = ON;'].join('\n');
      if (typeof db.exec === 'function') db.exec(fullDrop);
      else await db.prepare(fullDrop).run();
    }

    // a) Apply schema in order statement-by-statement
    for (const sf of schemaFiles) {
      const sqlContent = readFileSync(join(schemasPath, sf), 'utf8');
      const statements = splitSqlStatements(sqlContent);
      for (const stmt of statements) {
        if (typeof db.exec === 'function') {
          db.exec(stmt);
        } else {
          await db.prepare(stmt).run();
        }
      }
    }

    // b) Load table data
    if (typeof db.exec === 'function') {
      db.exec('PRAGMA foreign_keys = OFF;');
    } else {
      await db.prepare('PRAGMA foreign_keys = OFF;').run();
    }

    // Delete in reverse dependency order (children first)
    const deleteOrder = sortTablesForDelete(tableNames);
    for (const tableName of deleteOrder) {
      if (tableName !== 'audit_log') {
        if (typeof db.exec === 'function') {
          db.exec(`DELETE FROM "${tableName}";`);
        } else {
          await db.prepare(`DELETE FROM "${tableName}";`).run();
        }
      }
    }

    // Insert in dependency order (parents first) in batches
    const insertOrder = sortTablesForInsert(tableNames);
    for (const tableName of insertOrder) {
      const rows = tableRows.get(tableName);
      if (rows.length > 0) {
        const chunks = chunkArray(rows, batchSize);
        for (const chunk of chunks) {
          const insertSql = buildInsertSql(tableName, chunk);
          if (insertSql) {
            if (typeof db.exec === 'function') {
              db.exec(insertSql);
            } else {
              await db.prepare(insertSql).run();
            }
          }
        }
      }
    }

    if (typeof db.exec === 'function') {
      db.exec('PRAGMA foreign_keys = ON;');
    } else {
      await db.prepare('PRAGMA foreign_keys = ON;').run();
    }

    // c) Verify row counts against manifest
    const verifiedCounts = {};
    for (const tableName of tableNames) {
      let count = 0;
      if (typeof db.prepare === 'function') {
        const stmt = db.prepare(`SELECT COUNT(*) as count FROM "${tableName}"`);
        let res;
        if (typeof stmt.first === 'function') {
          res = await stmt.first();
        } else if (typeof stmt.get === 'function') {
          res = stmt.get();
        } else {
          const all = await stmt.all();
          res = (all.results || all)[0];
        }
        count = res?.count ?? 0;
      } else {
        const res = db.prepare(`SELECT COUNT(*) as count FROM "${tableName}"`).get();
        count = res?.count ?? 0;
      }
      verifiedCounts[tableName] = count;
      if (count !== manifest.tables[tableName]) {
        throw new Error(
          `Row count mismatch for table '${tableName}': expected ${manifest.tables[tableName]}, got ${count}`
        );
      }
    }

    // d) Spot-check relationships
    const queryFn = async (sql, { requireRows = false } = {}) => {
      if (typeof db.prepare === 'function') {
        const stmt = db.prepare(sql);
        const res = typeof stmt.all === 'function' ? await stmt.all() : (typeof stmt.get === 'function' ? stmt.get() : null);
        if (res?.success === false) throw new Error('Audit integrity mismatch: query failed.');
        if (res && Array.isArray(res.results)) return res.results;
        if (Array.isArray(res)) return res;
        if (requireRows) throw new Error('Audit integrity mismatch: query rows unavailable.');
        if (res) return [res];
        return [];
      } else {
        return db.all(sql);
      }
    };
    const spotChecks = await spotCheckRelationships(queryFn);
    const auditVerification = await verifyAuditSnapshot(sql => queryFn(sql, { requireRows: true }), tableRows.get('audit_log'));
    spotChecks.auditLogPreserved = auditVerification.verified;

    return {
      success: true,
      targetDatabase,
      verifiedCounts,
      manifest,
      spotChecks,
      integrityVerification,
      auditVerification
    };
  }

  // CLI / Wrangler mode
  const wranglerEntry = join(ROOT_DIR, 'node_modules', 'wrangler', 'bin', 'wrangler.js');
  if (!existsSync(wranglerEntry)) {
    throw new Error('REFUSAL: Required project-local Wrangler entry is missing.');
  }
  let tempConfig = null;

  try {
    if (!process.env.CLOUDFLARE_API_TOKEN && process.env.CF_API_TOKEN) {
      process.env.CLOUDFLARE_API_TOKEN = process.env.CF_API_TOKEN;
    }

    tempConfig = createTempWranglerConfig(restoreIdentity.name, restoreIdentity.uuid);
    const effectiveConfig = tempConfig;

    const persistDir = join(ROOT_DIR, '.wrangler', 'state', 'v3');
    const localFlag = isLocal ? `--local --persist-to "${persistDir}"` : '--remote';

    const executeCmd = (sql) => {
      if (!sql.trim()) return;
      const tmpFile = join(ROOT_DIR, `.wrangler-chunk-${Date.now()}-${Math.random().toString(36).slice(2)}.sql`);
      try {
        writeFileSync(tmpFile, sql, 'utf8');
        const cmd = `npx wrangler d1 execute "${targetDatabase}" ${localFlag} -c "${effectiveConfig}" --file "${tmpFile}"`;
        execFn(cmd, { cwd: ROOT_DIR, stdio: ['ignore', 'pipe', 'pipe'] });
      } finally {
        if (existsSync(tmpFile)) unlinkSync(tmpFile);
      }
    };

    const queryCmd = (sql, { requireRows = false, catalog = false } = {}) => {
      // Remote --file returns import statistics, not SELECT rows. Preserve the
      // --command query API without passing SQL through a shell or .cmd wrapper.
      const args = [wranglerEntry, 'd1', 'execute', targetDatabase,
        ...(isLocal ? ['--local', '--persist-to', persistDir] : ['--remote']),
        '-c', effectiveConfig, '--json', '--command', sql];
      const out = execFileFn(process.execPath, args, {
        cwd: ROOT_DIR, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'],
        shell: false, windowsHide: true
      });
      const parsed = JSON.parse(out);
      if (requireRows && (!Array.isArray(parsed) || parsed.length !== 1
          || parsed[0]?.success !== true || !Array.isArray(parsed[0].results))) {
        if (catalog) throw new Error('REFUSAL: Unverified restore target catalog.');
        throw new Error('Audit integrity mismatch: successful query rows unavailable.');
      }
      if (Array.isArray(parsed) && parsed.length > 0 && parsed[0].results) {
        return parsed[0].results;
      }
      return [];
    };

    // 0. Drop existing tables if any, in reverse dependency order, to ensure clean schema recreation
    const existingTables = queryCmd(
      "SELECT name FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%' AND name NOT LIKE '_cf_%' ORDER BY name",
      { requireRows: true, catalog: true }
    );
    const dropOrder = sharedDropOrder(existingTables);
    if (dropOrder.length) {
      executeCmd('PRAGMA foreign_keys = OFF;');
      for (const t of dropOrder) {
        executeCmd(`DROP TABLE IF EXISTS "${t}";`);
      }
      executeCmd('PRAGMA foreign_keys = ON;');
    }

    // 1. Recreate schema from schema/*.sql in order, statement by statement
    console.log(`[restore] Recreating schema on '${targetDatabase}' (${schemaFiles.length} files) statement-by-statement...`);
    executeCmd('PRAGMA foreign_keys = OFF;');
    for (const sf of schemaFiles) {
      const fileSql = readFileSync(join(schemasPath, sf), 'utf8');
      const statements = splitSqlStatements(fileSql);
      for (const stmt of statements) {
        executeCmd(stmt);
      }
    }
    executeCmd('PRAGMA foreign_keys = ON;');
    console.log(`[restore] Schema recreated successfully.`);

    // 2. Load table data in batches over unchanged SQL files
    console.log(`[restore] Loading table data from ${dumpPath} (batch size: ${batchSize})...`);
    executeCmd('PRAGMA foreign_keys = OFF;');
    // Delete in reverse dependency order (children first)
    const deleteOrder = sortTablesForDelete(tableNames);
    for (const tableName of deleteOrder) {
      if (tableName !== 'audit_log') {
        executeCmd(`DELETE FROM "${tableName}";`);
      }
    }

    // Insert in dependency order (parents first) in batches
    const insertOrder = sortTablesForInsert(tableNames);
    for (const tableName of insertOrder) {
      const rows = tableRows.get(tableName);
      if (rows.length > 0) {
        const chunks = chunkArray(rows, batchSize);
        for (const chunk of chunks) {
          const insertSql = buildInsertSql(tableName, chunk);
          if (insertSql) {
            executeCmd(insertSql);
          }
        }
      }
    }
    executeCmd('PRAGMA foreign_keys = ON;');
    console.log(`[restore] Table data loaded.`);

    // 3. Verify row counts against manifest
    console.log(`[restore] Verifying row counts against manifest.json...`);
    const verifiedCounts = {};
    for (const tableName of tableNames) {
      const res = queryCmd(`SELECT COUNT(*) as count FROM "${tableName}"`);
      const count = res[0]?.count ?? 0;
      verifiedCounts[tableName] = count;
      const expected = manifest.tables[tableName];
      if (count !== expected) {
        throw new Error(
          `Row count mismatch on '${tableName}': expected ${expected}, got ${count}`
        );
      }
      console.log(`  - ${tableName}: ${count} rows (MATCH)`);
    }

    // 4. Spot check relationships
    console.log(`[restore] Spot-checking entity relationships...`);
    const spotChecks = await spotCheckRelationships(queryCmd);
    const auditVerification = await verifyAuditSnapshot(sql => queryCmd(sql, { requireRows: true }), tableRows.get('audit_log'));
    spotChecks.auditLogPreserved = auditVerification.verified;
    if (spotChecks.caregiverFound) {
      console.log(`  - Caregiver (${spotChecks.caregiverId}): found`);
      console.log(`  - Grant Application (${spotChecks.grantId}): ${spotChecks.hasGrant ? 'verified' : 'missing'}`);
      console.log(`  - Award (${spotChecks.awardId}): ${spotChecks.hasAward ? 'verified' : 'missing'}`);
      console.log(`  - Follow-ups: ${spotChecks.followupCount} record(s) linked`);
      console.log(`  - Contact History: ${spotChecks.contactHistoryCount} record(s) linked`);
      console.log(`  - Staff Notes: ${spotChecks.noteCount} record(s) linked`);
    }
    console.log(`  - Audit Log: ${spotChecks.auditLogCount} entry(ies) present (count only; original records not verified)`);
    console.log(`  - Audit snapshot comparison: ${auditVerification.verified ? 'MATCH' : 'NOT INCLUDED'} (${auditVerification.comparedRows} rows; supplied snapshot provenance and other-table contents remain unverified)`);

    console.log(`\n[RESTORE ROW COUNT VERIFICATION SUCCESS]: Database '${targetDatabase}' row counts match the backup manifest; original audit records are not verified by this check.`);

    return {
      success: true,
      targetDatabase,
      verifiedCounts,
      manifest,
      spotChecks,
      integrityVerification,
      auditVerification
    };
  } finally {
    if (tempConfig && existsSync(tempConfig)) {
      unlinkSync(tempConfig);
    }
  }
}

// CLI entry point
if (process.argv[1] && resolve(process.argv[1]) === __filename) {
  const args = process.argv.slice(2);
  let dumpDir = null;
  let targetDatabase = null;
  let databaseId = null;
  let isLocal = true;
  let configPath = null;
  let batchSize = 25;
  let requireIntegrity = false;

  for (let i = 0; i < args.length; i++) {
    if (args[i] === '--dump' || args[i] === '-d') {
      dumpDir = args[++i];
    } else if (args[i] === '--target' || args[i] === '-t') {
      targetDatabase = args[++i];
    } else if (args[i] === '--database-id' || args[i] === '--databaseId') {
      databaseId = args[++i];
    } else if (args[i] === '--batch-size' || args[i] === '--batchSize') {
      batchSize = Number(args[++i]);
    } else if (args[i] === '--remote') {
      isLocal = false;
    } else if (args[i] === '--require-integrity') {
      requireIntegrity = true;
    } else if (args[i] === '--local') {
      isLocal = true;
    } else if (args[i] === '--config' || args[i] === '-c') {
      configPath = args[++i];
    } else if (!args[i].startsWith('-')) {
      if (!dumpDir) dumpDir = args[i];
      else if (!targetDatabase) targetDatabase = args[i];
    }
  }

  if (!dumpDir || !targetDatabase) {
    console.error('Usage: node scripts/restore-from-backup.mjs <dump-dir> <target-d1-name> [--local|--remote] [--database-id <uuid>] [--batch-size <n>] [--require-integrity]');
    process.exit(1);
  }

  restoreDatabase({ dumpDir, targetDatabase, databaseId, isLocal, configPath, batchSize, requireIntegrity })
    .then(() => {
      process.exit(0);
    })
    .catch((err) => {
      console.error(`[restore error]: ${err.message}`);
      process.exit(1);
    });
}
