// Keep the same active, doubly tagged fixture boundary on reads and writes.
// Store queries use c for the caregiver row. Only the dispatcher supplies the
// optional signed deadline on the mounted TEST paths.
const fixture = `c.status='active' AND (SELECT COUNT(DISTINCT value) FROM json_each(
  CASE WHEN json_valid(c.segment_tags) AND json_type(c.segment_tags)='array' THEN c.segment_tags ELSE '[]' END
) WHERE type='text' AND value IN ('qa_test','exclude_reporting'))=2`;

// Match the persisted eligibility signals in respite_pending_eligibility_guard.sql.
// The pending request trigger independently enforces them on its own insert.
const eligible = `(
  EXISTS(SELECT 1 FROM caregiver_profile p WHERE p.caregiver_id=c.id
    AND json_extract(p.fields_json,'$.respite_interest') IN ('Yes','Maybe'))
  OR EXISTS(SELECT 1 FROM caregiver_profile p,json_each(p.fields_json,'$.support_needs') n
    WHERE p.caregiver_id=c.id AND json_type(p.fields_json,'$.support_needs')='array' AND n.type='text' AND n.value='Respite care')
  OR EXISTS(SELECT 1 FROM portal_support_request s,json_each(s.needs_json) n
    WHERE s.caregiver_id=c.id AND json_type(s.needs_json)='array' AND n.type='text' AND n.value='break')
  OR EXISTS(SELECT 1 FROM respite_staff_eligibility g WHERE g.caregiver_id=c.id AND g.enabled=1)
)`;

export function respiteTrialFixtureCondition(syntheticOnly = false) {
  return syntheticOnly ? `${fixture} AND lower(c.email) LIKE '%@example.invalid'` : fixture;
}

export async function respiteTrialFixtureIsActive(db, id, syntheticOnly = false) {
  if (typeof id !== 'string' || !/^[-A-Za-z0-9_]{1,160}$/.test(id)) return false;
  const row = await db.prepare(`SELECT c.id FROM caregiver c WHERE c.id=? AND ${respiteTrialFixtureCondition(syntheticOnly)}`)
    .bind(id).first();
  return row?.id === id;
}

export function respiteTrialWriteFence(expiresAtMs, requireEligibility = false, syntheticOnly = false) {
  if (expiresAtMs === undefined) return { condition: '', bindings: [] };
  if (!Number.isSafeInteger(expiresAtMs) || expiresAtMs <= 0) throw new Error('invalid trial session deadline');
  return {
    condition: ` AND ${respiteTrialFixtureCondition(syntheticOnly)} AND round(unixepoch('now','subsec') * 1000) < ?${requireEligibility ? ` AND ${eligible}` : ''}`,
    bindings: [expiresAtMs],
  };
}
