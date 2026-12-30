// Synthetic review fixture only. Only in-memory SQLite and ephemeral keys.
// Version 1: version byte, uint32 key ID, 40-byte wrapped AES key, 12-byte IV,
// then AES-GCM ciphertext and 16-byte tag. The authenticated context includes
// the complete header and the existing [owner, entry, revision] contract.
const { subtle } = globalThis.crypto;
const headerBytes = 57;
const validId = (id) => Number.isInteger(id) && id > 0 && id <= 0xffffffff;
function demand(ok) {
  if (!ok) throw new Error('unavailable');
}
async function guarded(action) {
  try {
    return await action();
  } catch {
    throw new Error('unavailable');
  }
}
function context(scope, header) {
  demand(Array.isArray(scope) && scope.length === 3);
  const [owner, id, revision] = scope;
  demand(
    [owner, id].every(
      (v) => typeof v === 'string' && v.trim().length && v.length <= 256 && v.isWellFormed(),
    ),
  );
  demand(Number.isSafeInteger(revision) && revision >= 1 && revision <= 2147483647);
  return new TextEncoder().encode(
    JSON.stringify(['journal-review/v1', owner, id, revision, ...header]),
  );
}
export const fixtureKey = () =>
  subtle.generateKey({ name: 'AES-KW', length: 256 }, false, ['wrapKey', 'unwrapKey']);

// The caller supplies an explicit, immutable key-ring snapshot per operation.
// Recovery in this fixture means supplying the exact original handle again.
export function reviewVault(active, keys) {
  demand(keys instanceof Map && validId(active));
  const ring = new Map(keys);
  function resolve(id) {
    const key = ring.get(id);
    demand(
      validId(id) &&
        key?.algorithm.name === 'AES-KW' &&
        key.algorithm.length === 256 &&
        !key.extractable &&
        key.usages.includes('wrapKey') &&
        key.usages.includes('unwrapKey'),
    );
    return key;
  }
  const seal = (plain, scope) =>
    guarded(async () => {
      demand(plain instanceof Uint8Array && plain.length > 0 && plain.length <= 8192);
      const master = resolve(active),
        header = new Uint8Array(headerBytes);
      header[0] = 1;
      new DataView(header.buffer).setUint32(1, active);
      const data = Uint8Array.from(plain);
      try {
        demand(Array.isArray(scope));
        const identity = [...scope];
        const dek = await subtle.generateKey({ name: 'AES-GCM', length: 256 }, true, ['encrypt']);
        header.set(new Uint8Array(await subtle.wrapKey('raw', dek, master, 'AES-KW')), 5);
        const iv = crypto.getRandomValues(header.subarray(45));
        const encrypted = await subtle.encrypt(
          { name: 'AES-GCM', iv, additionalData: context(identity, header), tagLength: 128 },
          dek,
          data,
        );
        return new Uint8Array([...header, ...new Uint8Array(encrypted)]);
      } finally {
        data.fill(0);
      }
    });
  const open = (envelope, scope) =>
    guarded(async () => {
      demand(
        envelope instanceof Uint8Array &&
          envelope.length > headerBytes + 16 &&
          envelope.length <= headerBytes + 16 + 8192,
      );
      const bytes = Uint8Array.from(envelope),
        header = bytes.subarray(0, headerBytes);
      demand(header[0] === 1);
      const key = resolve(new DataView(bytes.buffer).getUint32(1));
      const additionalData = context(scope, header);
      const dek = await subtle.unwrapKey(
        'raw',
        header.subarray(5, 45),
        key,
        'AES-KW',
        { name: 'AES-GCM', length: 256 },
        false,
        ['decrypt'],
      );
      return new Uint8Array(
        await subtle.decrypt(
          { name: 'AES-GCM', iv: header.subarray(45), additionalData, tagLength: 128 },
          dek,
          bytes.subarray(headerBytes),
        ),
      );
    });
  async function rotate(envelope, scope) {
    demand(Array.isArray(scope));
    const identity = [...scope];
    const plain = await open(envelope, identity);
    try {
      const next = [identity[0], identity[1], identity[2] + 1];
      const rotated = await seal(plain, next);
      const current = reviewVault(active, new Map([[active, resolve(active)]]));
      const check = await current.open(rotated, next);
      try {
        demand(check.length === plain.length && check.every((byte, i) => byte === plain[i]));
        return rotated;
      } finally {
        check.fill(0);
      }
    } finally {
      plain.fill(0);
    }
  }
  // Verify with the current key before acquiring the write lock. Compare those
  // exact bytes on readback. No async work inside the connection's savepoint.
  // A migrated row alone never permits retiring a key needed by other rows.
  const rotateEntry = (sql, scope) =>
    guarded(async () => {
      demand(Array.isArray(scope));
      const identity = [...scope];
      context(identity, []);
      const [owner, id, revision] = identity;
      const match = 'caregiver_id=? AND id=? AND revision=? AND deleted_at IS NULL';
      const read = sql.prepare('SELECT sealed FROM private_journal_entry WHERE ' + match);
      const prior = read.get(...identity);
      if (!prior) return 0;
      const rotated = await rotate(prior.sealed, identity);
      sql.exec('SAVEPOINT journal_rotation');
      try {
        const { changes } = sql
          .prepare(
            'UPDATE private_journal_entry SET sealed=?,revision=revision+1 WHERE ' +
              match +
              ' AND sealed=?',
          )
          .run(rotated, ...identity, prior.sealed);
        demand(changes === 0 || changes === 1);
        if (changes === 1) {
          const saved = read.get(owner, id, revision + 1)?.sealed;
          demand(saved?.length === rotated.length && rotated.every((byte, i) => saved[i] === byte));
        }
        sql.exec('RELEASE journal_rotation');
        return changes;
      } catch (error) {
        sql.exec('ROLLBACK TO journal_rotation; RELEASE journal_rotation');
        throw error;
      }
    });
  return Object.freeze({ seal, open, rotate, rotateEntry });
}
