// Reading a seed file's clean-up block (tests/e2e/demo.ts). A seed file starts with the statements that
// remove its own demo rows, then its INSERTs. The block used to be cut at the first "INSERT" in the TEXT,
// so a header comment that says "before the first INSERT" cut it at the comment and none of its DELETEs
// ran (seed-help-extra.sql, seed-help-lights.sql). Here the file is read as SQL: comments and quoted
// strings never count, and the block is every statement before the first INSERT statement. Pure.

/** The file's statements, in order, with comments removed and the trailing ";" dropped. */
export function sqlStatements(sql: string): string[] {
  const out: string[] = [];
  let cur = "";
  let i = 0;
  while (i < sql.length) {
    const ch = sql[i];
    const next = sql[i + 1];
    if (ch === "'") {
      // a quoted string ('' inside it is an escaped quote): copied whole, never read as SQL
      let j = i + 1;
      while (j < sql.length) {
        if (sql[j] === "'" && sql[j + 1] === "'") j += 2;
        else if (sql[j] === "'") break;
        else j++;
      }
      cur += sql.slice(i, j + 1);
      i = j + 1;
    } else if (ch === "-" && next === "-") {
      const nl = sql.indexOf("\n", i);
      i = nl === -1 ? sql.length : nl;
    } else if (ch === "/" && next === "*") {
      const end = sql.indexOf("*/", i + 2);
      i = end === -1 ? sql.length : end + 2;
    } else if (ch === ";") {
      if (cur.trim()) out.push(cur.replace(/\s+/g, " ").trim());
      cur = "";
      i++;
    } else {
      cur += ch;
      i++;
    }
  }
  if (cur.trim()) out.push(cur.replace(/\s+/g, " ").trim());
  return out;
}

/** The clean-up block: every statement before the first INSERT statement, as one command. None is an error. */
export function cleanupBlock(sql: string, file = "seed file"): string {
  const all = sqlStatements(sql);
  const first = all.findIndex((s) => /^INSERT\b/i.test(s));
  const block = first === -1 ? all : all.slice(0, first);
  if (!block.length) throw new Error(`${file} has no clean-up statements before its first INSERT`);
  return block.map((s) => `${s};`).join(" ");
}
