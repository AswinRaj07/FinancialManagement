const { bad, notFound } = require('./http');

// Resolve a person for this user from either { person_id } or { person_name, person_phone }.
// Reuses an existing person with the same name (case-insensitive) or creates one.
// `db` can be the pool helpers or a transaction client.
async function resolvePerson(db, userId, body) {
  if (body.person_id) {
    const { rows } = await db.query('SELECT id FROM people WHERE id = $1 AND user_id = $2', [body.person_id, userId]);
    if (!rows[0]) throw notFound('Person');
    return rows[0].id;
  }
  const name = (body.person_name || '').trim();
  if (!name) throw bad('person_id or person_name is required');
  const existing = await db.query(
    'SELECT id FROM people WHERE user_id = $1 AND lower(name) = lower($2) ORDER BY id LIMIT 1',
    [userId, name]
  );
  if (existing.rows[0]) return existing.rows[0].id;
  const created = await db.query(
    'INSERT INTO people (user_id, name, phone) VALUES ($1, $2, $3) RETURNING id',
    [userId, name, body.person_phone || null]
  );
  return created.rows[0].id;
}

module.exports = { resolvePerson };
