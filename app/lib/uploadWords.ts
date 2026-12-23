// What a failed upload says. The server's own reason (a 409 "You already uploaded this exact video before.",
// a 413 too big, a storage-full refusal) is already plain words, so it is shown as it came. Anything else
// (a dropped connection, a part that kept failing) is a technical message she should never read.
export const UPLOAD_DROPPED = "It did not finish uploading. Check your connection, then add the file again.";

// What app/lib/api.ts writes itself when an error answer is not JSON: a bare status code, not the server's words.
const RAW_CODE = /Something went wrong \(\d{3}\)/;

export function uploadFailureWords(e: unknown): string {
  // An ApiFailure (app/lib/api.ts) carries the server's words in body.error; matched by shape, so this stays a pure helper.
  const reason = (e as { body?: { error?: unknown } } | null)?.body?.error;
  if (typeof reason !== "string" || !reason.trim() || RAW_CODE.test(reason)) return UPLOAD_DROPPED;
  return reason.trim();
}
