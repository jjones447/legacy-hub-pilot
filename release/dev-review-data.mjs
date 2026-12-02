// The stock renderer requests published sections. Narrow its data read at the
// binding boundary, before rows or their JSON enter the review Worker.
export const rendererQuery = "SELECT id, data FROM content_item WHERE id LIKE 'ps_%' AND status = 'published'";
const sectionQuery = "SELECT id, data FROM content_item WHERE status = 'published' AND type_id = 'page_section' AND id GLOB 'ps_*'";
const publicReads = new Set([
  "SELECT COUNT(*) AS n FROM sqlite_master WHERE type = 'table'",
  "SELECT id, photo_key FROM event WHERE photo_key = ? AND publish_state = 'published' LIMIT 1",
]);

export function publicDatabase(db) {
  return {
    prepare(sql) {
      if (sql === rendererQuery) return db.prepare(sectionQuery);
      if (!publicReads.has(sql)) throw new Error('Query outside the public dev review');
      return db.prepare(sql);
    },
  };
}
