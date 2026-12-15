// Voice-overs only when chosen (Creator Studio rebuild phase 4, owner direction 15 Dec 2026; in
// every studio since the owner's "Yes to both", 15 Dec 2026: "the user has to tell u they want to put
// one in"). The Voice switch in Settings keeps its meaning (voice-overs are available, on by
// default); this choice says whether they are added on their own to clips with no talking ("auto",
// only when she picks it) or offered in Review for her to add one by one ("offer", the default in
// every studio, whatever its upgrades or camera sound). Pure.
export const VOICE_MODES = ["auto", "offer"] as const;
export type VoiceMode = (typeof VOICE_MODES)[number];
export const VOICE_MODE_KEY = "voice_mode";
/** Where she never chose: offer them in Review, add nothing on its own (every studio). */
export const VOICE_MODE_DEFAULT: VoiceMode = "offer";

export function cleanVoiceMode(input: unknown, base: VoiceMode = VOICE_MODE_DEFAULT): VoiceMode {
  return input === "auto" || input === "offer" ? input : base;
}
