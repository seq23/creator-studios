// A failed upload says why. A duplicate video came back from the server as a 409 "You already uploaded this
// exact video before." but the list showed only "Failed" (the reason sat in state, never shown).
import { createElement } from "react";
import { renderToString } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { UPLOAD_DROPPED, uploadFailureWords } from "../../app/lib/uploadWords";
// @ts-expect-error a .tsx component, imported by a test only to render it
import { UploadLine } from "../../app/components/UploadLine";
// @ts-expect-error the page itself: its catch must store the plain words, not the raw message
import * as DumpModule from "../../app/pages/Dump";
import { readFileSync } from "node:fs";

// Same shape as ApiFailure in app/lib/api.ts (status, body.error, message = body.error); the real class is pinned below.
class ApiFailure extends Error {
  constructor(public status: number, public body: { error: string }) {
    super(body.error);
  }
}

describe("a failed upload tells her why", () => {
  it("keeps the server's own plain reason, and hides a technical one", () => {
    const dup = new ApiFailure(409, { error: "You already uploaded this exact video before." });
    expect(uploadFailureWords(dup)).toBe("You already uploaded this exact video before.");
    expect(uploadFailureWords(new Error("part 3 failed (500)"))).toBe(UPLOAD_DROPPED);
    expect(uploadFailureWords(new TypeError("Failed to fetch"))).toBe(UPLOAD_DROPPED);
    expect(uploadFailureWords(new ApiFailure(500, { error: "  " }))).toBe(UPLOAD_DROPPED);
    expect(UPLOAD_DROPPED).not.toMatch(/\(\d{3}\)|part \d/);
  });
  it("never shows the raw code when the server's answer could not be read", () => {
    // app/lib/api.ts fills this in itself when an error answer is not JSON (a 502 page, a cut-off reply).
    expect(readFileSync("app/lib/api.ts", "utf8")).toContain("error: `Something went wrong (${res.status}).`");
    for (const status of [413, 500, 502]) {
      expect(uploadFailureWords(new ApiFailure(status, { error: `Something went wrong (${status}).` }))).toBe(UPLOAD_DROPPED);
    }
    // The Worker's own plain sentence has no code in it, so it still comes through as written.
    const plain = "Something went wrong on our side. Try again in a moment.";
    expect(uploadFailureWords(new ApiFailure(500, { error: plain }))).toBe(plain);
  });
  it("the list row shows the reason under the file name, next to Failed", () => {
    const html = renderToString(createElement(UploadLine, { l: { file: { name: "IMG_0412.mov" }, fraction: 0, status: "failed", error: "You already uploaded this exact video before." } }));
    expect(html).toContain("IMG_0412.mov");
    expect(html).toContain("Failed");
    expect(html).toMatch(/data-upload-error[^>]*>You already uploaded this exact video before\./);
  });
  it("a file that is still going, or done, shows no error line", () => {
    for (const status of ["uploading", "uploaded"] as const) {
      expect(renderToString(createElement(UploadLine, { l: { file: { name: "a.mov" }, fraction: 0.4, status, error: "old" } }))).not.toContain("data-upload-error");
    }
  });
  it("the Dump page stores the plain words for a failed file and draws the row with UploadLine", () => {
    expect(DumpModule.Dump).toBeTypeOf("function");
    expect(readFileSync("app/lib/api.ts", "utf8")).toMatch(/class ApiFailure[\s\S]*public body: ApiError[\s\S]*super\(body\.error\)/);
    const src = readFileSync("app/pages/Dump.tsx", "utf8");
    expect(src).toContain("error: uploadFailureWords(e)");
    expect(src).toContain("<UploadLine");
  });
});
