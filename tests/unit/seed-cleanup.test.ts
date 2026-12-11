// The e2e seed files' clean-up blocks (tests/e2e/seed-sql.ts, used by tests/e2e/demo.ts). The old reader
// cut each file at the first "INSERT" in its text, which seed-help-extra.sql and seed-help-lights.sql
// carry in a header comment, so their DELETEs never ran. Read as SQL, every DELETE before the first
// INSERT statement is in the block, and no INSERT ever is.
import { readFileSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { cleanupOf } from "../e2e/demo";
import { cleanupBlock, sqlStatements } from "../e2e/seed-sql";

const root = path.resolve(__dirname, "../..");
const read = (f: string) => readFileSync(path.join(root, "tests", "e2e", f), "utf8");
const deletes = (block: string) => sqlStatements(block).filter((s) => /^DELETE\b/i.test(s));

describe("a seed file's clean-up block", () => {
  it("a header comment that says INSERT does not cut it: the DELETEs after it are kept", () => {
    const sql = "-- Everything before the first INSERT is the clean-up block.\nDELETE FROM a WHERE id LIKE 'demo_%';\nDELETE FROM b WHERE id LIKE 'demo_%';\n\nINSERT INTO a (id) VALUES ('demo_1');";
    expect(cleanupBlock(sql)).toBe("DELETE FROM a WHERE id LIKE 'demo_%'; DELETE FROM b WHERE id LIKE 'demo_%';");
  });

  it("a quoted ';' or 'INSERT', a trailing comment and a block comment are not statements", () => {
    const sql = "/* INSERT here is a comment */ DELETE FROM a WHERE note = 'it''s; INSERT';  -- INSERT\nUPDATE v SET x = 0;\nINSERT INTO a VALUES ('x;y');\nDELETE FROM late;";
    expect(sqlStatements(sql)).toEqual(["DELETE FROM a WHERE note = 'it''s; INSERT'", "UPDATE v SET x = 0", "INSERT INTO a VALUES ('x;y')", "DELETE FROM late"]);
    expect(cleanupBlock(sql)).toBe("DELETE FROM a WHERE note = 'it''s; INSERT'; UPDATE v SET x = 0;");
  });

  it("a file with nothing before its first INSERT is refused, never an empty command", () => {
    expect(() => cleanupBlock("-- only rows\nINSERT INTO a VALUES (1);", "x.sql")).toThrow(/x\.sql has no clean-up/);
  });

  for (const f of ["seed-help-extra.sql", "seed-help-lights.sql", "seed-clipping.sql", "seed-demo.sql"]) {
    it(`${f}: every DELETE before its first INSERT is in the block, and no INSERT is`, () => {
      const sql = read(f);
      const all = sqlStatements(sql);
      const firstInsert = all.findIndex((s) => /^INSERT\b/i.test(s));
      const want = all.slice(0, firstInsert).filter((s) => /^DELETE\b/i.test(s));
      expect(want.length, f).toBeGreaterThan(0);
      const block = cleanupBlock(sql, f);
      expect(deletes(block)).toEqual(want);
      expect(sqlStatements(block).some((s) => /^INSERT\b/i.test(s))).toBe(false);
    });
  }

  it("the command demo.ts runs for seed-help-extra.sql removes its demo social posts (the delete that never ran)", () => {
    const cmd = cleanupOf(path.join("tests", "e2e", "seed-help-extra.sql"));
    expect(cmd).toContain("DELETE FROM social_posts WHERE id LIKE 'demo_%';");
    expect(deletes(cmd)).toHaveLength(deletes(cleanupBlock(read("seed-help-extra.sql"))).length);
  });
});
