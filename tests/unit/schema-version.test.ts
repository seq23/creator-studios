// Every migration from 0052 on records itself in schema_version (repo-conventions: a forgotten row
// fails CI), so a studio's D1 can say which migration it last took.
import { describe, expect, it } from "vitest";
import { readdirSync } from "node:fs";
import path from "node:path";
import { sqliteD1 } from "./helpers/sqlite-d1";

const FIRST = "0052";
const dir = path.resolve(__dirname, "../../migrations");
const stems = readdirSync(dir)
  .filter((f) => f.endsWith(".sql"))
  .sort()
  .map((f) => f.replace(/\.sql$/, ""));

describe("schema_version", () => {
  it("the newest migration is the newest schema_version row, and every one since 0052 recorded itself", () => {
    const tracked = stems.filter((s) => s >= FIRST);
    expect(tracked.length).toBeGreaterThan(0);
    const { raw } = sqliteD1();
    const rows = (raw.prepare("SELECT migration FROM schema_version ORDER BY migration").all() as { migration: string }[]).map((r) => r.migration);
    expect(rows).toEqual(tracked);
    expect(rows[rows.length - 1]).toBe(stems[stems.length - 1]);
  });
});
