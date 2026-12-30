// Shared pilot backups have no custody of private journal data, metadata or
// login witnesses. Apply the same scope BEFORE row discovery, not after export.
// SQLite GLOB treats the underscores literally. Match case-insensitively and
// cover future tables in the journal namespace as well as today's two tables.
const excluded = ['private_journal', 'community_wall_session'];

export function privateTable(name) {
  return typeof name === 'string' && excluded.some(prefix => name.toLowerCase().startsWith(prefix));
}

export function sharedCatalogSql(column = 'name') {
  if (!['name', 'm.name'].includes(column)) throw new Error('Unexpected catalog column');
  return excluded.map(prefix => `lower(${column}) NOT GLOB '${prefix}*'`).join(' AND ');
}
