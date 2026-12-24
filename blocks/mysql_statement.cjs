'use strict';

/**
 * Execute one MySQL statement without leaving it in mysql2's prepared statement
 * cache. Pools are borrowed for exactly one execution; existing connections are
 * kept open for callers that manage a transaction or a batch.
 */
async function executeClosedStatement(database, sql, parameters = []) {
  if (!database) throw new Error('Database is not initialized');

  const borrowed = typeof database.getConnection === 'function';
  const connection = borrowed ? await database.getConnection() : database;
  let statement;

  try {
    if (typeof connection.prepare !== 'function') {
      if (typeof connection.execute !== 'function') throw new Error('The MySQL connection cannot execute statements');
      return await connection.execute(String(sql), parameters);
    }
    statement = await connection.prepare(String(sql));
    return await statement.execute(parameters);
  } finally {
    try {
      if (statement) await statement.close();
    } finally {
      if (borrowed) connection.release();
    }
  }
}

module.exports = { executeClosedStatement };
