#!/usr/bin/env node
// On-demand database export script (Slice 10a, Requirement 3)
// Discovers shared backup tables from sqlite_master and dumps to local directory as JSON + manifest.json.
// No HTTP routes. Can be invoked directly or via Wrangler.

import { readdirSync, mkdirSync, writeFileSync, unlinkSync, existsSync, lstatSync } from 'node:fs';
import { resolve, join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { execFileSync } from 'node:child_process';
import os from 'node:os';
import {privateTable, sharedCatalogSql} from '../workers/backup/src/shared-backup-scope.mjs';

const exportCatalog = `SELECT name FROM sqlite_master
  WHERE type='table' AND name NOT LIKE 'sqlite_%' AND name NOT LIKE '_cf_%'
    AND ${sharedCatalogSql()} ORDER BY name`;

function sharedNames(rows) {
  return rows.map(row => row.name).filter(name => !privateTable(name));
}

const __filename = fileURLToPath(import.meta.url);
const __dirname = dirname(__filename);
const ROOT_DIR = resolve(__dirname, '..');

export function resolveLatestMigration(schemaDir = join(ROOT_DIR, 'schema')) {
  schemaDir ??= join(ROOT_DIR, 'schema');
  try {
    if (existsSync(schemaDir)) {
      const files = readdirSync(schemaDir)
        .filter((f) => f.endsWith('.sql'))
        .sort();
      if (files.length > 0) {
        return files[files.length - 1];
      }
    }
  } catch (_) {}
  return '0008_agent_change.sql';
}

export function selectExportDatabaseIdentity(records, target) {
  const uuidPattern = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
  const validName = value => typeof value === 'string' && value.trim().length > 0 && !/[\u0000-\u001f\u007f]/.test(value);
  if (!Array.isArray(records) || !validName(target)) {
    throw new Error('REFUSAL: Invalid export database identity metadata or target.');
  }
  const identities = records.map(record => {
    if (!record || Array.isArray(record) || typeof record !== 'object' || !validName(record.name)
        || typeof record.uuid !== 'string' || !uuidPattern.test(record.uuid)) {
      throw new Error('REFUSAL: Malformed export database identity metadata.');
    }
    return { name: record.name, uuid: record.uuid.toLowerCase() };
  });
  const matches = identities.filter(record => record.name === target || record.uuid === target.toLowerCase());
  if (matches.length !== 1) {
    throw new Error('REFUSAL: Export database identity is missing or ambiguous.');
  }
  const identity = matches[0];
  if (identities.filter(record => record.name === identity.name).length !== 1
      || identities.filter(record => record.uuid === identity.uuid).length !== 1) {
    throw new Error('REFUSAL: Export database identity is ambiguous.');
  }
  return identity;
}

function createTempWranglerConfig(dbName, dbId) {
  const identity = selectExportDatabaseIdentity([{ name: dbName, uuid: dbId }], dbId);
  const tmpPath = join(ROOT_DIR, `.wrangler-export-${Date.now()}-${Math.random().toString(36).slice(2)}.toml`);
  const content = `name = "legacy-hub"\ncompatibility_date = "2026-07-01"\n[[d1_databases]]\nbinding = "DB"\ndatabase_name = ${JSON.stringify(identity.name)}\ndatabase_id = ${JSON.stringify(identity.uuid)}\n`;
  writeFileSync(tmpPath, content, 'utf8');
  return tmpPath;
}

export async function exportDatabase({
  db = null,
  databaseName = 'legacy-hub-db',
  outputDir = null,
  isLocal = true,
  configPath = null,
  schemaDir = null
} = {}) {
  const now = new Date();
  const dateStr = now.toISOString().slice(0, 10);
  const targetDir = outputDir ? resolve(outputDir) : resolve(ROOT_DIR, 'backups', dateStr);

  // Preserve any existing completion entry without reading or repairing its body.
  // Lookup errors fail closed; this preflight is not a concurrent-export lock.
  if (lstatSync(join(targetDir, 'manifest.json'), { throwIfNoEntry: false }) !== undefined) {
    throw new Error(`Refusal: completed export already exists at ${targetDir}`);
  }

  mkdirSync(targetDir, { recursive: true });

  // Never complete a new export alongside files left by a pre-fix attempt.
  if (readdirSync(targetDir).some(privateTable)) {
    throw new Error('Refusal: protected data may exist in the export destination');
  }
  const latestMigration = resolveLatestMigration(schemaDir);

  // If a direct db instance (or D1 mock) is passed
  if (db) {
    let masterRes;
    if (typeof db.prepare === 'function') {
      masterRes = await db.prepare(exportCatalog).all();
    } else {
      masterRes = db.all(exportCatalog);
    }
    const rawTables = masterRes.results || masterRes || [];
    const tables = sharedNames(rawTables);

    const tableCounts = {};
    let totalRows = 0;

    for (const tableName of tables) {
      let rows;
      if (typeof db.prepare === 'function') {
        const rowRes = await db.prepare(`SELECT * FROM ${tableName}`).all();
        rows = rowRes.results || rowRes || [];
      } else {
        rows = db.all(`SELECT * FROM ${tableName}`);
      }
      tableCounts[tableName] = rows.length;
      totalRows += rows.length;

      writeFileSync(join(targetDir, `${tableName}.json`), JSON.stringify(rows, null, 2), 'utf8');
    }

    const manifest = {
      version: 1,
      timestamp: now.toISOString(),
      latest_migration: latestMigration,
      tables: tableCounts,
      total_rows: totalRows
    };

    writeFileSync(join(targetDir, 'manifest.json'), JSON.stringify(manifest, null, 2), 'utf8');

    return {
      outputDir: targetDir,
      tables: tableCounts,
      tableCount: tables.length,
      totalRows,
      manifest
    };
  }

  // Otherwise, invoke via Wrangler CLI
  const wranglerEntry = join(ROOT_DIR, 'node_modules', 'wrangler', 'bin', 'wrangler.js');
  if (!existsSync(wranglerEntry)) {
    throw new Error('REFUSAL: Required project-local Wrangler entry is missing.');
  }
  let tempConfig = null;
  try {
    let effectiveConfig = configPath;
    if (!effectiveConfig) {
      // Listing reads remote account metadata even for a local export.
      // Do not expose provider output/errors or guess an unresolved identity.
      let records;
      try {
        const output = execFileSync(process.execPath, [wranglerEntry, 'd1', 'list', '--json'], {
          cwd: ROOT_DIR, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'],
          shell: false, windowsHide: true
        });
        records = JSON.parse(output);
      } catch (_) {
        throw new Error('REFUSAL: Cannot read export database identity metadata.');
      }
      const identity = selectExportDatabaseIdentity(records, databaseName);
      databaseName = identity.name;
      tempConfig = createTempWranglerConfig(identity.name, identity.uuid);
      effectiveConfig = tempConfig;
    }

    const persistDir = join(ROOT_DIR, '.wrangler', 'state', 'v3');
    const queryCmd = (sql) => {
      const args = [wranglerEntry, 'd1', 'execute', databaseName,
        ...(isLocal ? ['--local', '--persist-to', persistDir] : ['--remote']),
        '-c', effectiveConfig, '--json', '--command', sql];
      const out = execFileSync(process.execPath, args, {
        cwd: ROOT_DIR, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'],
        shell: false, windowsHide: true
      });
      const parsed = JSON.parse(out);
      if (Array.isArray(parsed) && parsed.length > 0 && parsed[0].results) {
        return parsed[0].results;
      }
      return [];
    };

    const tablesRes = queryCmd(exportCatalog);
    const tables = sharedNames(tablesRes);

    const tableCounts = {};
    let totalRows = 0;

    for (const tableName of tables) {
      const rows = queryCmd(`SELECT * FROM ${tableName}`);
      tableCounts[tableName] = rows.length;
      totalRows += rows.length;
      writeFileSync(join(targetDir, `${tableName}.json`), JSON.stringify(rows, null, 2), 'utf8');
    }

    const manifest = {
      version: 1,
      timestamp: now.toISOString(),
      latest_migration: latestMigration,
      tables: tableCounts,
      total_rows: totalRows
    };

    writeFileSync(join(targetDir, 'manifest.json'), JSON.stringify(manifest, null, 2), 'utf8');

    console.log(`[export] Exported ${tables.length} tables (${totalRows} total rows) to ${targetDir}`);
    return {
      outputDir: targetDir,
      tables: tableCounts,
      tableCount: tables.length,
      totalRows,
      manifest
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
  let outputDir = null;
  let databaseName = 'legacy-hub-db';
  let isLocal = true;
  let configPath = null;

  for (let i = 0; i < args.length; i++) {
    if (args[i] === '--output' || args[i] === '-o') {
      outputDir = args[++i];
    } else if (args[i] === '--database' || args[i] === '--db') {
      databaseName = args[++i];
    } else if (args[i] === '--remote') {
      isLocal = false;
    } else if (args[i] === '--local') {
      isLocal = true;
    } else if (args[i] === '--config' || args[i] === '-c') {
      configPath = args[++i];
    } else if (!args[i].startsWith('-') && !outputDir) {
      outputDir = args[i];
    }
  }

  exportDatabase({ outputDir, databaseName, isLocal, configPath })
    .then((res) => {
      console.log(`[export] Successfully dumped database to: ${res.outputDir}`);
    })
    .catch((err) => {
      console.error(`[export error]: ${err.message}`);
      process.exit(1);
    });
}
