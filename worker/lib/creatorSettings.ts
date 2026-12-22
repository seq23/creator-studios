// Reads of the creator-side settings (shared/creatorSettings.ts) from the studio's own D1.
import type { Env } from "../env";
import { getSetting } from "./db";
import {
  cleanPayHow, cleanWording, cleanYoutubeCategory, KEEP_ORIGINALS_DEFAULT, KEEP_ORIGINALS_KEY, PAY_HOW_KEY, WORDING_KEY, YOUTUBE_CATEGORY_DEFAULT, YOUTUBE_CATEGORY_KEY,
  type Wording,
} from "@shared/creatorSettings";

/** How brands pay her; "" when she has not said. A failed read is "" (the invoice then asks her), never made-up text. */
export async function readPayHow(env: Env): Promise<string> {
  try { return cleanPayHow(await getSetting<unknown>(env.DB, PAY_HOW_KEY, "")); } catch { return ""; }
}
/** On unless she turned it off. A failed read keeps her originals (on): retention only ever skips deletes. */
export async function readKeepOriginals(env: Env): Promise<boolean> {
  try { return (await getSetting<unknown>(env.DB, KEEP_ORIGINALS_KEY, KEEP_ORIGINALS_DEFAULT)) !== false; } catch { return true; }
}
export async function readWording(env: Env): Promise<Wording> {
  try { return cleanWording(await getSetting<unknown>(env.DB, WORDING_KEY, "business")); } catch { return "business"; }
}
/** Her YouTube category; the default (26) when never chosen, unreadable or not one YouTube knows. */
export async function readYoutubeCategory(env: Env): Promise<string> {
  try { return cleanYoutubeCategory(await getSetting<unknown>(env.DB, YOUTUBE_CATEGORY_KEY, YOUTUBE_CATEGORY_DEFAULT)); } catch { return YOUTUBE_CATEGORY_DEFAULT; }
}
