// Exact changes still use the governed draft/preview/confirmation pipeline.
export function localDraftProposal(body, workflow) {
  if (typeof body?.target_id !== 'string' || !body.target_id.trim() || body.target_id === 'new'
      || typeof body.request !== 'string' || body.request.length > 4000
      || Object.hasOwn(body, 'idempotency_key')) return null;

  let change;
  try {
    change = JSON.parse(body.request, (key, value) => {
      if (['__proto__', 'prototype', 'constructor'].includes(key)) throw new Error('Unsupported key');
      return value;
    });
  } catch {
    return null;
  }

  if (!isObject(change) || !Object.keys(change).length) return null;
  if (workflow) {
    if (Object.keys(change).length !== 2 || typeof change.operation !== 'string'
        || !isObject(change.payload)) return null;
    return { ok: true, operation: change.operation, payload: change.payload };
  }
  if (typeof body.type_id !== 'string' || !body.type_id || body.type_id === 'auto'
      || Object.hasOwn(change, 'section_key')) return null;
  return { ok: true, change };
}

function isObject(value) {
  return !!value && typeof value === 'object' && !Array.isArray(value);
}
