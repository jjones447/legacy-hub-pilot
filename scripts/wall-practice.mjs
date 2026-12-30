// Generate one parameterized D1 statement for the existing Customer-Test operator.
// No credentials, remote client, output file or production/default destination.
// Bind the configured test-inbox ID, test-inbox email and distinct practice member ID.
import {pathToFileURL} from 'node:url';
import {activeMemberSql} from '../functions/_lib/community-wall-session.mjs';

const fixtures = `WITH practice(id, request_id, body) AS (VALUES
  ('8891de29-c2aa-45eb-9ffa-5cfc6a012c17','wall_trial_174_one','Practice post: I enjoyed a quiet walk today.'),
  ('2a917db5-42d8-4c64-b35e-18148264b4ea','wall_trial_174_two','Practice post: What is a favorite song that makes you smile?'),
  ('06eba684-52d4-4cf1-987f-f90172d907e9','wall_trial_174_three','Practice post: A friend brought a puzzle to share.')
), eligible AS (
  SELECT id, first_name, last_name, lower(trim(email)) AS address FROM caregiver
  WHERE id IN (?1,?3) AND ${activeMemberSql}
    AND (SELECT count(DISTINCT value) FROM json_each(
      CASE WHEN json_valid(segment_tags) AND json_type(segment_tags)='array' THEN segment_tags ELSE '[]' END)
      WHERE value IN ('qa_test','exclude_reporting'))=2
), pair AS (
  SELECT reader.id AS viewer, writer.id AS author,
    trim(writer.first_name) || ' ' || upper(substr(trim(writer.last_name),1,1)) || '.' AS label
  FROM eligible reader CROSS JOIN eligible writer
  WHERE reader.id=?1 AND writer.id=?3 AND reader.id<>writer.id
    -- Narrow the controlled inbox format to printable ASCII practice addresses.
    AND typeof(?1)='text' AND length(?1) BETWEEN 1 AND 128
    AND instr(?1,char(0))=0 AND ?1 NOT GLOB '*[^A-Za-z0-9_-]*'
    AND typeof(?2)='text' AND length(?2) BETWEEN 5 AND 254
    AND instr(?2,char(0))=0 AND ?2 NOT GLOB '*[^!-~]*' AND ?2 NOT GLOB '*[,;<>]*'
    AND instr(?2,'@')>1 AND instr(substr(?2,instr(?2,'@')+1),'@')=0
    AND substr(?2,instr(?2,'@')+1) GLOB '?*.?*'
    AND reader.address=lower(?2)
    AND (SELECT count(*) FROM caregiver WHERE lower(trim(email))=reader.address AND status<>'archived')=1
    AND length(trim(writer.first_name)) BETWEEN 1 AND 60
    AND trim(writer.first_name) NOT GLOB '*[^a-zA-Z]*'
    AND substr(trim(writer.last_name),1,1) GLOB '[A-Za-z]'
), disposable(id, request_id, body) AS (VALUES
  ('ba8740a2-e278-4458-af42-21c89b923c70','wall_check_174_hide','Walkthrough only — Hide for me.'),
  ('dc2ae688-a84f-4d78-8fb4-a102ed39435c','wall_check_174_report','Walkthrough only — Report and hide, Other.'),
  ('41bc6892-5ea4-44ee-9a64-78a5b6162899','wall_check_174_crisis','Walkthrough only — Report and hide, Crisis concern.')
), visible AS (
  SELECT p.id, p.request_id, p.body FROM pair JOIN community_wall_post p
    ON p.owner_id=pair.author AND p.author_label=pair.label AND p.removed_at IS NULL
  WHERE NOT EXISTS (SELECT 1 FROM community_wall_hide h
                    WHERE h.viewer_id=pair.viewer AND h.post_id=p.id)
    AND NOT EXISTS (SELECT 1 FROM community_wall_visibility v
                    WHERE v.post_id=p.id AND v.action='hide' AND v.revision=(
                      SELECT max(revision) FROM community_wall_visibility WHERE post_id=p.id))
), reserved AS (
  SELECT p.id FROM community_wall_post p
  WHERE p.id IN (SELECT id FROM practice) OR p.request_id IN (SELECT request_id FROM practice)
), samples AS (
  SELECT p.id FROM community_wall_post p
  WHERE p.id IN (SELECT id FROM disposable) OR p.request_id IN (SELECT request_id FROM disposable)
), counts AS (
  SELECT (SELECT count(*) FROM pair) AS eligible_pairs,
         (SELECT count(*) FROM reserved) AS reserved_posts,
         (SELECT count(*) FROM practice JOIN visible USING(id,request_id,body)) AS visible_practice_posts
), recent AS (
  SELECT created_at FROM community_wall_post JOIN pair ON owner_id=pair.author
  WHERE created_at>unixepoch()-3600
)`;

// Only fixed SQL fragments are selected. Never interpolate a caller-supplied identifier.
// Count removed posts too. A batch of three fits only when two or fewer remain.
function insert(disposable) {
  const source = disposable ? 'disposable' : 'practice';
  const guard = disposable
    ? 'reserved_posts=3 AND visible_practice_posts=3 AND NOT EXISTS (SELECT 1 FROM samples)'
    : 'reserved_posts=0';
  return fixtures + `
INSERT INTO community_wall_post (id, owner_id, request_id, author_label, body)
SELECT f.id, pair.author, f.request_id, pair.label, f.body
FROM pair CROSS JOIN ${source} f CROSS JOIN counts
WHERE ${guard} AND (SELECT count(*) FROM recent)<=2
RETURNING 1 AS inserted;`;
}

export function practiceSQL(mode) {
  if (mode === 'seed') return insert(false);
  if (mode === 'disposable-seed') return insert(true);
  if (mode === 'check') return fixtures + '\nSELECT * FROM counts;';
  if (mode === 'disposable-check') return fixtures + `
SELECT counts.*,
       (SELECT count(*) FROM samples) AS disposable_posts,
       (SELECT count(*) FROM disposable JOIN visible USING(id,request_id,body)) AS visible_disposable_posts,
       (SELECT count(*) FROM disposable d JOIN community_wall_post p USING(id,request_id)
        JOIN pair ON p.owner_id=pair.author WHERE p.removed_at IS NOT NULL) AS removed_disposable_posts,
       (SELECT count(*) FROM community_wall_hide h JOIN samples ON samples.id=h.post_id
        WHERE h.reported_at IS NOT NULL AND h.dismissed_at IS NULL) AS open_sample_reports,
       coalesce((SELECT created_at+3600-unixepoch() FROM recent
                 ORDER BY created_at DESC LIMIT 1 OFFSET 2),0) AS wait_seconds
FROM counts;`;
  throw Error('Expected check, seed, disposable-check or disposable-seed');
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  if (process.argv.length !== 3) throw Error('Usage: node scripts/wall-practice.mjs check|seed|disposable-check|disposable-seed');
  console.log(practiceSQL(process.argv[2]));
}
