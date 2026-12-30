// No Wrangler, live D1, real data or bucket. Read barriers fail on row access.
import {test} from 'node:test';
import assert from 'node:assert/strict';
import {DatabaseSync} from 'node:sqlite';
import {mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync} from 'node:fs';
import {join} from 'node:path';
import {tmpdir} from 'node:os';
import {exportDatabase} from '../scripts/export-all.mjs';
import {restoreDatabase} from '../scripts/restore-from-backup.mjs';
import {runBackup as scheduled} from '../workers/backup/src/index.mjs';
import {runBackup as bounded} from '../workers/backup/candidates/pre-return-bounded.mjs';

function setup(t) {
  const raw = new DatabaseSync(':memory:');
  const root = mkdtempSync(join(tmpdir(),'legacy-backup-scope-'));
  t.after(() => { raw.close(); rmSync(root, {recursive:true, force:true}); });
  raw.exec(`CREATE TABLE ordinary(id INTEGER PRIMARY KEY, title TEXT);
    INSERT INTO ordinary VALUES(1,'Fictional');
    CREATE TABLE private_journal_entry(sealed BLOB, caregiver_id TEXT);
    INSERT INTO private_journal_entry VALUES (X'010203', 'owner-marker');
    CREATE TABLE private_journal_session(session_digest TEXT);
    INSERT INTO private_journal_session VALUES ('session-marker');
    CREATE TABLE Private_Journal_Future(metadata TEXT);
    INSERT INTO Private_Journal_Future VALUES ('metadata-marker');
    CREATE TABLE community_wall_session(session_digest TEXT);
    INSERT INTO community_wall_session VALUES ('wall-marker');
    CREATE TABLE privateXjournal_entry(id INTEGER);`);
  const prepare = sql => {
    // Verify exclusion happens in the SQL catalog query, even before JS filtering.
    const all = () => {
      assert.doesNotMatch(sql, /\bFROM\s+["`\[]?(?:private_journal|community_wall_session)/i);
      const results = raw.prepare(sql).all();
      if (sql.includes('sqlite_master')) {
        assert.doesNotMatch(JSON.stringify(results), /private_journal|community_wall_session/i);
      }
      return {success:true, results};
    };
    return {all};
  };
  const db = {prepare, async batch(statements) {
    raw.exec('BEGIN');
    try {
      const results = statements.map(q => q.all());
      raw.exec('COMMIT');
      return results;
    } catch (err) { raw.exec('ROLLBACK'); throw err; }
  }};
  return {db,root};
}

function verify(objects) {
  assert.deepEqual([...objects.keys()].sort(), ['manifest.json','ordinary.json','privateXjournal_entry.json']);
  const manifest = JSON.parse(objects.get('manifest.json'));
  assert.deepEqual(manifest.tables, {ordinary:1, privateXjournal_entry:0});
  assert.equal(manifest.total_rows, 1);
  assert.deepEqual(JSON.parse(objects.get('ordinary.json')), [{id:1,title:'Fictional'}]);
  assert.doesNotMatch([...objects.values()].join(''), /private_journal|community_wall_session|-marker/i);
}

for (const mode of ['prepared','direct']) {
  test('on-demand '+mode+' export skips protected rows and metadata', async t => {
    const {root, db} = setup(t);
    const client = mode === 'prepared' ? db : {all:sql => db.prepare(sql).all().results};
    await exportDatabase({db:client, outputDir:root, schemaDir:root});
    verify(new Map(readdirSync(root).map(name => [name, readFileSync(join(root,name),'utf8')])));
  });
}

for (const [name,runBackup] of [['scheduled',scheduled],['bounded candidate',bounded]]) {
  test(name+' backup omits protected tables from reads, uploads and manifest', async t => {
    const {db} = setup(t), objects = new Map();
    const bucket = {
      async head() {return null;},
      async put(key,body) {objects.set(key.split('/').at(-1),body);},
      async list() {return {objects:[],truncated:false};},
      async delete() {assert.fail('unexpected deletion');},
    };
    await runBackup({DB:db,BACKUPS:bucket},{now:'2026-12-29T02:00:00Z'});
    verify(objects);
  });
}

test('an interrupted pre-fix dump cannot be completed or silently purged', async t => {
  const {root,db} = setup(t);
  writeFileSync(join(root,'Private_Journal_Entry.json'),'fixture');
  await assert.rejects(exportDatabase({db,outputDir:root,schemaDir:root}), /protected data/);
  assert.deepEqual(readdirSync(root),['Private_Journal_Entry.json']);
});

function restoreFixture(t) {
  const dumpDir = mkdtempSync(join(tmpdir(),'legacy-shared-restore-'));
  const db = new DatabaseSync(':memory:');
  t.after(() => {db.close(); rmSync(dumpDir, {recursive:true, force:true});});
  writeFileSync(join(dumpDir,'manifest.json'), JSON.stringify({tables:{ordinary:0}}));
  writeFileSync(join(dumpDir,'ordinary.json'), '[]');
  db.exec('CREATE TABLE ordinary(id INTEGER); INSERT INTO ordinary VALUES (9);');
  return {db,dumpDir,schemaDir:dumpDir,targetDatabase:'legacy-hub-restore-synthetic'};
}

for (const table of ['private_journal_entry','PRIVATE_JOURNAL_SESSION','Private_Journal_Future','community_wall_session']) {
  test('shared restore preserves entire target containing '+table, async t => {
    const f = restoreFixture(t);
    f.db.exec(`CREATE TABLE "${table}"(id INTEGER); INSERT INTO "${table}" VALUES (7);`);
    await assert.rejects(restoreDatabase(f), /Protected tables/);
    assert.equal(f.db.prepare('SELECT id FROM ordinary').get().id, 9);
    assert.equal(f.db.prepare(`SELECT id FROM "${table}"`).get().id, 7);
  });
}

for (const mode of ['declared', 'stray']) {
  test('shared restore quarantines '+mode+' private snapshot before payload or SQL', async t => {
    const f = restoreFixture(t);
    if (mode === 'declared') {
      writeFileSync(join(f.dumpDir,'manifest.json'), JSON.stringify({tables:{missing:1,private_journal_session:0}}));
    } else {
      writeFileSync(join(f.dumpDir,'PRIVATE_JOURNAL_ENTRY.json'), 'not a valid payload');
    }
    await assert.rejects(restoreDatabase({...f, db:{prepare(){assert.fail('unexpected SQL');}}}), /Protected backup/);
  });
}

test('unavailable or malformed target catalog never permits writes', async t => {
  const f = restoreFixture(t);
  for (const response of [null,{}, {success:false,results:[]}, {success:true,results:[{}]}, [{name:null}]]) {
    const db = {all:async () => response, exec(){assert.fail('unexpected write');}};
    await assert.rejects(restoreDatabase({...f,db}), /Unverified restore target catalog/);
  }
  const db = {all(){throw new Error('offline');}, exec(){assert.fail('unexpected write');}};
  await assert.rejects(restoreDatabase({...f,db}), /offline/);
});
