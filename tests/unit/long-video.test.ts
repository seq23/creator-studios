import { describe, expect, it } from "vitest";
import { longChoice, minutesLabel } from "../../shared/longVideo";

describe("what a long upload is told before it is sent", () => {
  it("says nothing for a short video, an unreadable length or the old-posts door", () => {
    expect(longChoice(9 * 60 + 59, "new")).toBeNull();
    expect(longChoice(null, "new")).toBeNull();
    expect(longChoice(Number.NaN, "youtube")).toBeNull();
    expect(longChoice(0, "youtube")).toBeNull();
    expect(longChoice(3000, "recycle")).toBeNull();
  });
  it("the clips door says it becomes clips, keeps the original and names the other door", () => {
    const c = longChoice(47 * 60, "new")!;
    expect(c.line).toMatch(/47 min/);
    expect(c.line).toMatch(/short clips/);
    expect(c.line).toMatch(/whole original/);
    expect(c.switchTo).toEqual({ door: "youtube", label: "Post it whole on YouTube instead" });
    expect(c.limits).toBeNull();
  });
  it("the full-video door says it stays long, undoable, and shows the posting limits", () => {
    const c = longChoice(11 * 60, "youtube")!;
    expect(c.line).toMatch(/stays long/);
    expect(c.line).toMatch(/undo/);
    expect(c.limits).toMatch(/3 minutes or less/);
    expect(c.limits).toMatch(/Buffer/);
    expect(c.switchTo.door).toBe("new");
    expect(c.limits).not.toMatch(/verified/); // 11 min is under YouTube's 15 minute limit
  });
  it("the 15 minute verification note appears only above 15 minutes (boundary)", () => {
    expect(longChoice(15 * 60, "youtube")!.limits).not.toMatch(/verified/);
    expect(longChoice(15 * 60 + 1, "youtube")!.limits).toMatch(/verified/);
    expect(longChoice(60 * 60, "youtube")!.limits).toMatch(/youtube\.com\/verify/);
  });
  it("the length reads in plain words", () => {
    expect(minutesLabel(47 * 60)).toBe("47 min");
    expect(minutesLabel(3000)).toBe("50 min");
    expect(minutesLabel(3600)).toBe("1 h");
    expect(minutesLabel(3600 + 20 * 60)).toBe("1 h 20 min");
  });
});
