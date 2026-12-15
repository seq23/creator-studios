// Voice-overs only when chosen (Creator Studio rebuild phase 4, owner direction 15 Dec 2026),
// behind the per-studio upgrade "voiceWhenChosen". The Voice switch in Settings keeps its meaning
// (voice-overs are available, on by default); this choice says whether they are added on their
// own to clips with no talking ("auto") or offered in Review for her to add one by one ("offer",
// the default where the upgrade is on). Without the upgrade nothing changes: "auto", as before.
// Pure.
export const VOICE_MODES = ["auto", "offer"] as const;
export type VoiceMode = (typeof VOICE_MODES)[number];
export const VOICE_MODE_KEY = "voice_mode";
/** Where the upgrade is on and she never chose: offer them in Review, add nothing on its own. */
export const VOICE_MODE_DEFAULT: VoiceMode = "offer";

export function cleanVoiceMode(input: unknown, base: VoiceMode = VOICE_MODE_DEFAULT): VoiceMode {
  return input === "auto" || input === "offer" ? input : base;
}
