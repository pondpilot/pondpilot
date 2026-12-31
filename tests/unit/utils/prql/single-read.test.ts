import { describe, expect, it } from '@jest/globals';
import { isSingleRead } from '@utils/prql/single-read';

describe('SQL that may run by itself', () => {
  it.each([
    'SELECT 1',
    'WITH a AS (SELECT 1) SELECT * FROM a',
    'SELECT \'a;b\' AS x, "c;d" FROM t',
    "SELECT 'it''s; fine'",
    "SELECT 'delete from x' AS note",
    '\n\nSELECT\n  *\nFROM\n  copy',
  ])('allows %j', (sql) => expect(isSingleRead(sql)).toBe(true));

  it.each([
    'DROP TABLE x',
    'SELECT 1; DROP TABLE x',
    'WITH table_0 AS (SELECT 1) t; DROP TABLE x; --) SELECT * FROM table_0',
    "SELECT 1 -- '\n; DROP TABLE x --'",
    "SELECT $$'$$; DROP TABLE x --'",
    "SELECT E'\\''; DROP TABLE x --'",
    'WITH a AS (DELETE FROM x RETURNING *) SELECT * FROM a',
    'WITH a AS ( insert into x values (1) returning *) SELECT * FROM a',
  ])('refuses %j', (sql) => expect(isSingleRead(sql)).toBe(false));
});
