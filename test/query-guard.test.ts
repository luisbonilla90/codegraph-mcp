// cypher_read guard. Bypasses found in review are pinned here as regressions.
import assert from "node:assert/strict";
import { describe, test } from "node:test";
import { assertSafeReadQuery, tokenize } from "../src/access/graph-store/query-guard.ts";
import { UnsafeQueryError } from "../src/contracts/errors.ts";

const allowed = [
  "MATCH (n:CodeNode {repo: $repo}) RETURN n.name LIMIT 5",
  "MATCH (n) WHERE n.name = 'LOAD CSV' RETURN n // INSTALL in a comment",
  "MATCH (n) /* COPY */ RETURN n.`load` AS x",
  "UNWIND $ids AS i CALL (i) { MATCH (n {id: i}) RETURN n } RETURN n",
  "CALL { MATCH (n) RETURN n } RETURN count(*)",
  "CALL table_info('CodeNode') RETURN *",
  "CALL show_tables() WHERE name = 'CodeNode' RETURN name",
  "CALL show_tables",
  "CALL show_tables() RETURN *",
  "MATCH (a)-[:IMPORTS|CALLS]->(b) WHERE NOT (a)-->(b) AND b.file STARTS WITH 'src' RETURN DISTINCT b ORDER BY b.file DESC",
  "MATCH (f:CodeNode) WHERE f.repo = $repo AND f.kind = 'File' RETURN f.file AS file, size(f.file) AS n, toLower(f.name)",
  "MATCH p = (a)-[*1..3]->(b) RETURN nodes(p), [x IN nodes(p) WHERE x.cc > 3 | x.name], CASE WHEN a.cc >= 10 THEN 'hi' ELSE 'lo' END",
  "MATCH (n) WHERE EXISTS { MATCH (n)-->() } RETURN COUNT { (n)-->() } AS c",
  "MATCH (n) RETURN n {.name, .file}",
  "EXPLAIN MATCH (n) RETURN n",
];

const rejected: [string, RegExp][] = [
  ["LOAD CSV FROM 'http://x' AS l RETURN l", /LOAD/],
  ["load from '/etc/passwd' return *", /LOAD/],
  ["INSTALL httpfs", /INSTALL/],
  ["UPDATE httpfs", /UPDATE/],
  ["UNINSTALL json", /UNINSTALL/],
  ["COPY CodeNode FROM 'x.csv'", /COPY/],
  ["COPY CodeNode FROM '/home/u/.codegraph/ladybug/.build-1-a/rows.csv' (HEADER=FALSE)", /COPY/],
  ["COPY (MATCH (n) RETURN n.id) TO '/tmp/rows.csv'", /COPY/],
  ["LOAD FROM '/home/u/.codegraph/ladybug/.build-1-a/rows.csv' (HEADER=FALSE) RETURN *", /LOAD/],
  ["ATTACH 'x.lbug' AS x (dbtype lbug)", /ATTACH/],
  ["EXPORT DATABASE '/tmp/x'", /EXPORT/],
  ["MATCH (n) DETACH DELETE n", /DETACH/],
  ["MATCH (n) SET n.x = 1", /SET/],
  ["CREATE (n:X)", /CREATE/],
  ["SHOW SETTINGS", /SHOW/],
  ["CALL apoc.load.json('http://x')", /CALL apoc\.load\.json/],
  ["CALL dbms.components()", /CALL dbms\.components/],
  ["CALL current_setting('home_directory') RETURN *", /CALL current_setting/],
  ["MATCH (n) RETURN n; CALL show_tables()", /";"/],
  // Review bypasses: a comment marker inside a string must not hide the rest of the query.
  ["WITH '//' AS x LOAD FROM '/etc/hostname' (header=false) RETURN *", /LOAD/],
  ["WITH '/*' AS a, '*/' AS b LOAD FROM '/etc/hostname' RETURN *", /LOAD/],
  ["RETURN '//' AS a UNION ALL LOAD FROM '/etc/hostname' RETURN *", /LOAD/],
  // Quoted names cannot sneak a procedure or function past the allow-lists.
  ["CALL `current_setting`('threads')", /CALL of this form|CALL of a quoted name/],
  ["CALL `storage_info`('CodeNode')", /CALL/],
  ["CALL `dbms`.`listConfig`()", /CALL/],
  ["RETURN `read_csv`('/etc/passwd')", /as a function/],
  ["MATCH (n) RETURN `n`.name", /namespace/],
  // Settings assignment.
  ["CALL timeout=1", /CALL timeout/],
  ["CALL threads=1", /CALL threads/],
  ["CALL show_tables = 1", /CALL show_tables=/],
  ["CALL db.labels()", /CALL db\.labels/],
  // Table functions and other unknown functions.
  ["RETURN READ_CSV('/etc/passwd')", /function READ_CSV/],
  ["MATCH (n) RETURN file_info('/etc')", /function file_info/],
  ["RETURN apoc.text.join(['a'], ',')", /function apoc.text.join|function text.join/],
  // Escapes and quote tricks.
  ["RETURN 'a\\' LOAD FROM '/etc/passwd' RETURN *//'", /backslash/],
  ["RETURN '\\u0027' AS x", /backslash/],
  ["RETURN 'a''b' AS x", /adjacent quoted/],
  ["RETURN 'unterminated", /"'"/],
  ["MATCH (n) RETURN n ?", /"\?"/],
];

describe("cypher_read guard", () => {
  for (const q of allowed) test(`allows: ${q}`, () => assert.doesNotThrow(() => assertSafeReadQuery(q)));
  for (const [q, re] of rejected) {
    test(`rejects: ${q}`, () =>
      assert.throws(
        () => assertSafeReadQuery(q),
        (e) => e instanceof UnsafeQueryError && re.test(e.message),
      ));
  }

  test("tokenize: one pass, strings and comments are opaque", () => {
    assert.deepEqual(
      tokenize("RETURN '//x' // c\n$p").map((t) => `${t.kind}:${t.text}`),
      ["word:RETURN", "ws: ", "string:'//x'", "ws: ", "comment:// c", "ws:\n", "param:$p"],
    );
  });
});
