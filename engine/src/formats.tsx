// The formats, drawn. Each is timed in beats of its music track (cuts land on the beat) and ends on
// the brand's end card. library.ts holds each format's recipe; this file only draws it.
import React from "react";
import { AbsoluteFill, Audio, Img, interpolate, Sequence, staticFile, useCurrentFrame, useVideoConfig } from "remotion";
import { BRANDS, BODY, DISPLAY, DISPLAY_VARIATION, FPS, photoNoteLayout, type Brand, type SizeId } from "./brand";
import type { FormatId } from "./library";
import { carouselSlides, slidePics } from "./plan";
import { Badge, EndCard, Headline, HookSize, HookY, Line, Mark, Photo, PhotoNote, Wordmark, useIn, useSafe, type Pic } from "./parts";

export interface Spot {
  fx: number;
  fy: number;
  /** How close the camera goes; unset is the format's usual zoom (2.1). */
  z?: number;
  label: string;
}

export interface PieceProps {
  [key: string]: unknown;
  brand: string;
  format: FormatId;
  size: SizeId;
  bpm: number;
  /** Path under engine/public, or null for silence (never posted silent: plan.ts requires music on reels). */
  music: string | null;
  pics: Pic[];
  hook: string;
  lines: string[];
  count?: number;
  spots?: Spot[];
  /** detail-zoom: a framed picture starts here (plan.pictureTop). */
  pictureTop?: number;
  /** pov, rate-it, quick-tip: the line card starts at this share of the height (plan.lineY). */
  lineY?: number;
  endLine?: string;
  /** Where the hook sits, as a share of the height (plan.hookY). */
  hookY?: number;
  /** The hook's size in px at 1080 wide (plan.hookSize). */
  hookSize?: number;
  /** The end card's wordmark in px at 1080 wide (plan.endMark). */
  endMark?: number;
  panelW?: number;
  /** A reel whose note sits lower (plan.lowNote): the words above it move down with it. */
  lowNote?: boolean;
  /** Carousel only: which slide this still is. */
  slide?: number;
  /** Carousel cover: the first picture full-bleed (default) or the first two side by side, tagged 1 and 2. */
  cover?: "pair" | "once";
}

/** Where a line card starts: plan.lineY when the picture's subject is low, else `up` px above the safe bottom. */
const lineAt = (p: PieceProps, s: { height: number; bottom: number }, up: number) => (p.lineY !== undefined ? p.lineY * s.height : s.bottom - up);

const beat = (bpm: number) => Math.round((FPS * 60) / bpm);
const END = 4; // end card, in beats

/** Each format's body length in beats (before the end card). */
function bodyBeats(p: PieceProps): number {
  switch (p.format) {
    case "wait-for-it":
      // one picture: dim, then the lights; a real before → after (+ a second look): 3 + 6 (+ 5)
      return p.pics.length === 1 ? 12 : 3 + 6 + (p.pics.length > 2 ? 5 : 0);
    case "pov":
      return p.pics.length > 1 ? 12 : 9;
    case "which-one":
      return 16;
    case "rate-it":
      return 3 + 4 * p.pics.length;
    case "three-ideas":
      return 3 + 4 * 3;
    case "quick-tip":
      return 3 + 3 * p.lines.length + 2;
    case "how-it-works":
      return 3 + 4 * 3;
    case "checklist":
      return 4 + 2 * p.lines.length + 2;
    case "countdown":
      return 4 + 7;
    case "real-montage":
      return 3 + 2 * (p.pics.length - 1) + 1;
    case "detail-zoom":
      return 3 + 4 * (p.spots?.length ?? 3) + 3;
    case "this-or-that":
      // per round: each one full-screen (2 beats each), then the two side by side (4)
      return 8 * (p.pics.length / 2) + 4;
    case "do-dont":
      return 2 + 5 + 5;
    case "office-party":
      return 3 + 4 * 3;
    case "carousel":
      return 1;
  }
}

export const durationFrames = (p: PieceProps): number => (p.format === "carousel" ? 1 : (bodyBeats(p) + END) * beat(p.bpm));
export { carouselSlides };

const Music: React.FC<{ src: string | null; total: number }> = ({ src, total }) => {
  if (!src) return null;
  return <Audio src={staticFile(src)} volume={(f) => interpolate(f, [0, 6, total - 18, total], [0, 0.9, 0.9, 0], { extrapolateLeft: "clamp", extrapolateRight: "clamp" })} />;
};

/** A soft dark wash at the top so cotton text boxes read over bright photos. */
const TopWash: React.FC = () => <AbsoluteFill style={{ background: "linear-gradient(180deg, rgba(20,12,18,.38) 0%, rgba(20,12,18,0) 34%)" }} />;

// ------------------------------------------------------------------ the formats

const WaitForIt: React.FC<{ p: PieceProps; b: Brand; B: number }> = ({ p, b, B }) => {
  const f = useCurrentFrame();
  const s = useSafe();
  const reveal = p.pics.length > 1;
  const on = reveal ? 3 * B : 4 * B;
  const total = bodyBeats(p) * B;
  const dim = reveal ? 0 : interpolate(f, [on - 2, on + 10], [0.62, 0], { extrapolateLeft: "clamp", extrapolateRight: "clamp" });
  const glow = interpolate(f, [on, on + 6, on + 24], [0, 0.22, 0], { extrapolateLeft: "clamp", extrapolateRight: "clamp" });
  const second = on + 6 * B;
  return (
    <AbsoluteFill>
      {reveal ? (
        <>
          <Sequence durationInFrames={on}>
            <Photo pic={p.pics[0]} dur={on} zoomFrom={1.02} zoomTo={1.1} />
          </Sequence>
          <Sequence from={on} durationInFrames={p.pics[2] ? 6 * B + 8 : undefined}>
            <Photo pic={p.pics[1]} dur={p.pics[2] ? 6 * B + 8 : total - on} zoomFrom={1.02} zoomTo={1.12} />
          </Sequence>
          {p.pics[2] ? (
            <Sequence from={second}>
              <Fade len={8}>
                <Photo pic={p.pics[2]} dur={total - second} zoomFrom={1.12} zoomTo={1.03} />
              </Fade>
            </Sequence>
          ) : null}
        </>
      ) : (
        <Photo pic={p.pics[0]} dur={total} dim={dim} zoomFrom={1.02} zoomTo={1.1} />
      )}
      <AbsoluteFill style={{ backgroundColor: `rgba(255,214,140,${glow})` }} />
      <TopWash />
      <Sequence durationInFrames={on + 6}>
        <Headline brand={b} text={p.hook} hookFrame0 size={88} />
      </Sequence>
      <Sequence from={on + 4} durationInFrames={p.lines[1] && p.pics[2] ? second - on - 4 : undefined}>
        <Line brand={b} text={p.lines[0]} y={s.bottom - 170} size={56} tone="plum" />
      </Sequence>
      {p.lines[1] && p.pics[2] ? (
        <Sequence from={second + 4}>
          <Line brand={b} text={p.lines[1]} y={s.bottom - 170} size={56} tone="plum" />
        </Sequence>
      ) : null}
    </AbsoluteFill>
  );
};

const Pov: React.FC<{ p: PieceProps; b: Brand; B: number }> = ({ p, b, B }) => {
  const s = useSafe();
  const total = bodyBeats(p) * B;
  const half = p.pics.length > 1 ? 6 * B : total;
  return (
    <AbsoluteFill>
      <Sequence durationInFrames={half + 8}>
        <Photo pic={p.pics[0]} dur={half + 8} />
      </Sequence>
      {p.pics[1] ? (
        <Sequence from={half}>
          <Fade len={8}>
            <Photo pic={p.pics[1]} dur={total - half} zoomFrom={1.1} zoomTo={1.03} />
          </Fade>
        </Sequence>
      ) : null}
      <TopWash />
      <Headline brand={b} text={p.hook} hookFrame0 size={80} />
      <Sequence from={3 * B}>
        <Line brand={b} text={p.lines[0]} y={lineAt(p, s, 190)} size={62} tone="plum" />
      </Sequence>
    </AbsoluteFill>
  );
};

const Fade: React.FC<{ len: number; children: React.ReactNode }> = ({ len, children }) => {
  const o = useIn(0, len);
  return <AbsoluteFill style={{ opacity: o }}>{children}</AbsoluteFill>;
};

/** Two pictures stacked, each in its own half. */
const Split: React.FC<{ a: Pic; c: Pic; dur: number; la?: string; lc?: string; b: Brand; badges?: boolean }> = ({ a, c, dur, la, lc, b, badges }) => {
  const { width, height } = useVideoConfig();
  const s = useSafe();
  const half = height / 2;
  return (
    <AbsoluteFill>
      <div style={{ position: "absolute", left: 0, top: 0, width, height: half - 4, overflow: "hidden" }}>
        <AbsoluteFill style={{ width, height: half }}>
          <Photo pic={a} dur={dur} />
        </AbsoluteFill>
      </div>
      <div style={{ position: "absolute", left: 0, top: half + 4, width, height: half - 4, overflow: "hidden" }}>
        <AbsoluteFill style={{ width, height: half }}>
          <Photo pic={c} dur={dur} zoomFrom={1.1} zoomTo={1.03} />
        </AbsoluteFill>
      </div>
      <div style={{ position: "absolute", left: 0, top: half - 4, width, height: 8, backgroundColor: b.colors.ground }} />
      {badges ? (
        <>
          <Badge brand={b} n="1" x={s.right - 130} y={half - 170} />
          <Badge brand={b} n="2" x={s.right - 130} y={half + 50} at={3} />
        </>
      ) : null}
      {la ? <Line brand={b} text={la} y={half - 150} size={50} /> : null}
      {lc ? <Line brand={b} text={lc} y={half + 60} size={50} at={3} /> : null}
    </AbsoluteFill>
  );
};

const WhichOne: React.FC<{ p: PieceProps; b: Brand; B: number }> = ({ p, b, B }) => {
  const s = useSafe();
  const [a, c] = p.pics;
  return (
    <AbsoluteFill>
      <Sequence durationInFrames={4 * B}>
        <Split a={a} c={c} dur={4 * B} b={b} badges />
      </Sequence>
      {[a, c].map((pic, k) => (
        // each one full-screen, its number and its name together, so the name explains itself
        <Sequence key={k} from={(4 + 4 * k) * B} durationInFrames={4 * B}>
          <Photo pic={pic} dur={4 * B} zoomFrom={k ? 1.1 : 1.02} zoomTo={k ? 1.02 : 1.1} />
          <Badge brand={b} n={String(k + 1)} x={s.left} y={s.bottom - 190} />
          {pic.label ? <Line brand={b} text={pic.label} x={s.left + 140} y={s.bottom - 176} width={s.inner - 140} size={56} at={3} /> : null}
        </Sequence>
      ))}
      <Sequence from={12 * B} durationInFrames={4 * B}>
        <Split a={a} c={c} dur={4 * B} b={b} badges />
        <Line brand={b} text={p.lines[0]} y={s.bottom - 130} size={56} tone="plum" />
      </Sequence>
      <Sequence durationInFrames={4 * B + 4}>
        <Headline brand={b} text={p.hook} hookFrame0 size={74} y={s.top} />
      </Sequence>
    </AbsoluteFill>
  );
};

const RateIt: React.FC<{ p: PieceProps; b: Brand; B: number }> = ({ p, b, B }) => {
  const s = useSafe();
  const total = bodyBeats(p) * B;
  const each = 4 * B;
  return (
    <AbsoluteFill>
      {p.pics.map((pic, i) => (
        <Sequence key={i} from={i === 0 ? 0 : 3 * B + i * each} durationInFrames={i === 0 ? 3 * B + each + 8 : each + 8}>
          {i === 0 ? (
            <Photo pic={pic} dur={3 * B + each + 8} />
          ) : (
            <Fade len={8}>
              <Photo pic={pic} dur={each + 8} zoomFrom={1.1} zoomTo={1.03} />
            </Fade>
          )}
        </Sequence>
      ))}
      <TopWash />
      <Headline brand={b} text={p.hook} hookFrame0 size={80} />
      <Sequence from={total - 4 * B}>
        <Line brand={b} text={p.lines[0]} y={lineAt(p, s, 150)} size={54} tone="plum" />
      </Sequence>
    </AbsoluteFill>
  );
};

const Numbered: React.FC<{ p: PieceProps; b: Brand; B: number; steps: string[]; badges: boolean }> = ({ p, b, B, steps, badges }) => {
  const s = useSafe();
  const each = 4 * B;
  return (
    <AbsoluteFill>
      <Sequence durationInFrames={3 * B + 6}>
        <Photo pic={p.pics[0]} dur={3 * B} />
        <TopWash />
        <AbsoluteFill style={{ justifyContent: "center" }}>
          <Headline brand={b} text={p.hook} hookFrame0 size={92} y={s.top + 160} />
        </AbsoluteFill>
      </Sequence>
      {p.pics.slice(0, 3).map((pic, i) => (
        <Sequence key={i} from={3 * B + i * each} durationInFrames={each + (i === 2 ? 0 : 6)}>
          <Fade len={6}>
            <Photo pic={pic} dur={each} zoomFrom={i % 2 ? 1.12 : 1.03} zoomTo={i % 2 ? 1.04 : 1.11} />
            <TopWash />
            {/* top of the frame: the plain wall or sky above the subject (review 20 Nov 2026: a label low on the
                frame covered the teddy and the gifts sign) */}
            {badges ? <Badge brand={b} n={String(i + 1)} x={s.left} y={s.top} /> : null}
            <Line brand={b} text={steps[i] ?? ""} y={s.top + 150} size={62} at={3} />
          </Fade>
        </Sequence>
      ))}
    </AbsoluteFill>
  );
};

const QuickTip: React.FC<{ p: PieceProps; b: Brand; B: number }> = ({ p, b, B }) => {
  const s = useSafe();
  const total = bodyBeats(p) * B;
  const half = Math.round(total / 2);
  return (
    <AbsoluteFill>
      <Sequence durationInFrames={p.pics[1] ? half + 8 : total}>
        <Photo pic={p.pics[0]} dur={total} />
      </Sequence>
      {p.pics[1] ? (
        <Sequence from={half}>
          <Fade len={8}>
            <Photo pic={p.pics[1]} dur={total - half} zoomFrom={1.1} zoomTo={1.03} />
          </Fade>
        </Sequence>
      ) : null}
      <TopWash />
      <Headline brand={b} text={p.hook} hookFrame0 size={82} />
      {p.lines.map((l, i) => (
        // one thought on screen at a time: each line replaces the one before
        <Sequence key={i} from={3 * B + i * 3 * B} durationInFrames={i < p.lines.length - 1 ? 3 * B : undefined}>
          <Line brand={b} text={l} y={lineAt(p, s, 250)} size={72} tone="plum" />
        </Sequence>
      ))}
    </AbsoluteFill>
  );
};

const Checklist: React.FC<{ p: PieceProps; b: Brand; B: number }> = ({ p, b, B }) => {
  const s = useSafe();
  const total = bodyBeats(p) * B;
  const { width } = useVideoConfig();
  const scale = width / 1080;
  const panelIn = useIn(3 * B, 9);
  return (
    <AbsoluteFill>
      <Sequence durationInFrames={p.pics[1] ? 6 * B + 8 : total}>
        <Photo pic={p.pics[0]} dur={p.pics[1] ? 6 * B + 8 : total} dim={0.2} />
      </Sequence>
      {p.pics[1] ? (
        <Sequence from={6 * B}>
          <Fade len={8}>
            <Photo pic={p.pics[1]} dur={total - 6 * B} dim={0.2} zoomFrom={1.1} zoomTo={1.03} />
          </Fade>
        </Sequence>
      ) : null}
      <TopWash />
      <Headline brand={b} text={p.hook} hookFrame0 size={78} />
      <div style={{ position: "absolute", left: s.left, top: s.top + 360 * scale, width: p.panelW ? p.panelW * scale : s.inner + 60 * scale, backgroundColor: b.colors.ground, borderRadius: 26 * scale, padding: `${34 * scale}px ${36 * scale}px`, boxShadow: "0 20px 50px rgba(0,0,0,.28)", opacity: panelIn, transform: `translateY(${(1 - panelIn) * 24}px)`, display: "flex", flexDirection: "column", gap: 26 * scale }}>
        {p.lines.map((l, i) => (
          <ChecklistRow key={i} b={b} text={l} at={4 * B + i * 2 * B} scale={scale} />
        ))}
      </div>
    </AbsoluteFill>
  );
};

const ChecklistRow: React.FC<{ b: Brand; text: string; at: number; scale: number }> = ({ b, text, at, scale }) => {
  const p = useIn(at, 7);
  return (
    <div style={{ display: "flex", alignItems: "center", gap: 22 * scale, opacity: 0.6 + 0.4 * p }}>
      <div style={{ width: 66 * scale, height: 66 * scale, borderRadius: 12 * scale, border: `4px solid ${b.colors.ink}`, backgroundColor: b.colors.tag, display: "flex", alignItems: "center", justifyContent: "center", flex: "none" }}>
        <Mark kind="check" size={50 * scale} color={b.colors.ink} at={at} />
      </div>
      <div style={{ fontFamily: BODY, fontWeight: 700, fontSize: 46 * scale, color: b.colors.ink, lineHeight: 1.15 }}>{text}</div>
    </div>
  );
};

const Countdown: React.FC<{ p: PieceProps; b: Brand; B: number }> = ({ p, b, B }) => {
  const f = useCurrentFrame();
  const s = useSafe();
  const { width } = useVideoConfig();
  const n = p.count ?? 7;
  // Frame 0 is a picture with the true number and the hook on it (the cover); the number only settles.
  const settle = interpolate(f, [0, 10], [1.05, 1], { extrapolateRight: "clamp" });
  const total = bodyBeats(p) * B;
  const cut = 5 * B;
  const scale = width / 1080;
  return (
    <AbsoluteFill>
      <Sequence durationInFrames={p.pics[1] ? cut + 8 : total}>
        <Photo pic={p.pics[0]} dur={p.pics[1] ? cut + 8 : total} />
      </Sequence>
      {p.pics[1] ? (
        <Sequence from={cut}>
          <Fade len={8}>
            <Photo pic={p.pics[1]} dur={total - cut} zoomFrom={1.1} zoomTo={1.03} />
          </Fade>
        </Sequence>
      ) : null}
      <TopWash />
      <Sequence durationInFrames={cut + 4}>
        <div style={{ position: "absolute", left: s.left, top: s.top, display: "flex", alignItems: "center", gap: 26 * scale, backgroundColor: b.colors.ground, color: b.colors.ink, borderRadius: 26 * scale, padding: `${18 * scale}px ${40 * scale}px ${18 * scale}px ${30 * scale}px`, boxShadow: "0 12px 34px rgba(0,0,0,.22)", transform: `scale(${settle})`, transformOrigin: "left top" }}>
          <div style={{ fontFamily: BODY, fontWeight: 900, fontSize: 210 * scale, lineHeight: 1, fontVariantNumeric: "lining-nums" }}>{n}</div>
          <div style={{ fontFamily: DISPLAY, fontVariationSettings: DISPLAY_VARIATION, fontWeight: 800, fontSize: 66 * scale, lineHeight: 1.04, whiteSpace: "pre-line", maxWidth: s.inner * 0.62 }}>{p.hook}</div>
        </div>
      </Sequence>
      <Sequence from={cut}>
        <Line brand={b} text={p.lines[0]} y={s.height * 0.22} size={58} at={6} />
      </Sequence>
    </AbsoluteFill>
  );
};

const RealMontage: React.FC<{ p: PieceProps; b: Brand; B: number }> = ({ p, b, B }) => {
  const s = useSafe();
  const first = 3 * B;
  const each = 2 * B;
  return (
    <AbsoluteFill>
      {p.pics.map((pic, i) => {
        const from = i === 0 ? 0 : first + (i - 1) * each;
        const len = i === 0 ? first : i === p.pics.length - 1 ? each + B : each;
        return (
          <Sequence key={i} from={from} durationInFrames={len}>
            <Photo pic={pic} dur={len} zoomFrom={i % 2 ? 1.1 : 1.02} zoomTo={i % 2 ? 1.03 : 1.09} />
            {i > 0 && pic.label ? <Line brand={b} text={pic.label} y={s.bottom - 140} size={46} tone="haint" at={2} /> : null}
          </Sequence>
        );
      })}
      <Sequence durationInFrames={first}>
        <TopWash />
        <Headline brand={b} text={p.hook} hookFrame0 size={84} />
      </Sequence>
    </AbsoluteFill>
  );
};

const DetailZoom: React.FC<{ p: PieceProps; b: Brand; B: number }> = ({ p, b, B }) => {
  const f = useCurrentFrame();
  const s = useSafe();
  const spots = p.spots ?? [];
  const pic = p.pics[0];
  const each = 4 * B;
  const keys: number[] = [0, 3 * B];
  spots.forEach((_, i) => keys.push(3 * B + i * each + 8, 3 * B + (i + 1) * each));
  const back = 3 * B + spots.length * each;
  // Camera: whole → each spot → whole. A spot sets its own z when 2.1 is too close for it (soft, or too big).
  const ZOOM = 2.1;
  const at = (i: number) => (i < 0 ? { x: 0.5, y: 0.5, z: 1 } : { x: spots[i].fx, y: spots[i].fy, z: spots[i].z ?? ZOOM });
  let cur = at(-1);
  for (let i = 0; i < spots.length; i++) {
    const start = 3 * B + i * each;
    const prev = at(i - 1);
    const next = at(i);
    const t = interpolate(f, [start, start + 12], [0, 1], { extrapolateLeft: "clamp", extrapolateRight: "clamp" });
    if (f >= start) cur = { x: prev.x + (next.x - prev.x) * t, y: prev.y + (next.y - prev.y) * t, z: prev.z + (next.z - prev.z) * t };
  }
  if (f >= back) {
    const t = interpolate(f, [back, back + 14], [0, 1], { extrapolateLeft: "clamp", extrapolateRight: "clamp" });
    const last = at(spots.length - 1);
    cur = { x: last.x + (0.5 - last.x) * t, y: last.y + (0.5 - last.y) * t, z: last.z + (1 - last.z) * t };
  }
  const label = spots.findIndex((_, i) => f >= 3 * B + i * each + 10 && f < 3 * B + (i + 1) * each);
  // pictureTop frames the picture from there to just above the photo note, over a blurred fill of the same
  // picture: a wide picture shows whole and sharp, the frame is never half empty, and the note, the hook and
  // the labels stay off the setup.
  const framed = p.pictureTop !== undefined;
  const top = framed ? p.pictureTop! * s.height : 0;
  const camera = (
    <AbsoluteFill style={{ transform: `scale(${cur.z})`, transformOrigin: `${cur.x * 100}% ${cur.y * 100}%` }}>
      <Photo pic={pic} dur={1} still />
    </AbsoluteFill>
  );
  return (
    <AbsoluteFill style={framed ? { backgroundColor: b.colors.ground } : undefined}>
      {framed ? (
        <>
          <AbsoluteFill style={{ filter: "blur(44px) brightness(0.8)", transform: "scale(1.2)" }}>
            <Photo pic={pic} dur={1} still />
          </AbsoluteFill>
          <div style={{ position: "absolute", left: 0, top, width: "100%", height: s.bottom - top, overflow: "hidden" }}>{camera}</div>
        </>
      ) : (
        camera
      )}
      {f < 3 * B + 4 ? (
        <>
          {framed ? null : <TopWash />}
          <Headline brand={b} text={p.hook} hookFrame0 size={84} />
        </>
      ) : null}
      {label >= 0 ? (
        <Sequence from={3 * B + label * each + 10} durationInFrames={each - 10}>
          <Line brand={b} text={spots[label].label} y={framed ? s.top : lineAt(p, s, 190)} size={60} tone="haint" />
        </Sequence>
      ) : null}
    </AbsoluteFill>
  );
};

const ThisOrThat: React.FC<{ p: PieceProps; b: Brand; B: number }> = ({ p, b, B }) => {
  const s = useSafe();
  const rounds = p.pics.length / 2;
  const each = 8 * B;
  return (
    <AbsoluteFill>
      {Array.from({ length: rounds }, (_, r) => {
        const [x, y] = [p.pics[2 * r], p.pics[2 * r + 1]];
        return (
          <Sequence key={r} from={r * each} durationInFrames={r === rounds - 1 ? each + 4 * B : each}>
            {[x, y].map((pic, k) => (
              <Sequence key={k} from={2 * B * k} durationInFrames={2 * B + 4}>
                <Fade len={k ? 4 : 1}>
                  <Photo pic={pic} dur={2 * B + 4} zoomFrom={k ? 1.1 : 1.02} zoomTo={k ? 1.02 : 1.1} />
                  {pic.label ? <Line brand={b} text={pic.label} y={s.bottom - 200} size={60} tone="haint" at={2} /> : null}
                </Fade>
              </Sequence>
            ))}
            <Sequence from={4 * B}>
              <Split a={x} c={y} dur={r === rounds - 1 ? 8 * B : 4 * B} la={x.label} lc={y.label} b={b} />
            </Sequence>
          </Sequence>
        );
      })}
      <Sequence durationInFrames={4 * B}>
        <TopWash />
        <Headline brand={b} text={p.hook} hookFrame0 size={76} align="center" />
      </Sequence>
      <Sequence from={rounds * each}>
        <Headline brand={b} text={p.lines[0]} size={72} tone="plum" align="center" />
      </Sequence>
    </AbsoluteFill>
  );
};

const DoDont: React.FC<{ p: PieceProps; b: Brand; B: number }> = ({ p, b, B }) => {
  const s = useSafe();
  const { width } = useVideoConfig();
  const scale = width / 1080;
  const row = (kind: "check" | "cross", text: string) => (
    <div style={{ position: "absolute", left: s.left, top: s.bottom - 230 * scale, width: s.inner + 60 * scale, display: "flex", alignItems: "center", gap: 20 * scale, backgroundColor: b.colors.ground, borderRadius: 22 * scale, padding: `${22 * scale}px ${28 * scale}px`, boxShadow: "0 12px 30px rgba(0,0,0,.25)" }}>
      <Mark kind={kind} size={74 * scale} color={kind === "cross" ? "#B3261E" : b.colors.ink} at={4} />
      <div style={{ fontFamily: BODY, fontWeight: 700, fontSize: 48 * scale, color: b.colors.ink, lineHeight: 1.15, whiteSpace: "pre-line", textWrap: "balance" }}>{text}</div>
    </div>
  );
  // frame 0 is the pair (the don't over the do) so the cover shows the payoff; then each full-screen
  return (
    <AbsoluteFill>
      <Sequence durationInFrames={2 * B + 6}>
        <Split a={p.pics[0]} c={p.pics[1]} dur={2 * B + 6} b={b} />
      </Sequence>
      <Sequence from={2 * B} durationInFrames={5 * B + 6}>
        <Fade len={6}>
          <Photo pic={p.pics[0]} dur={5 * B + 6} dim={0.08} />
          <TopWash />
          <Sequence from={B}>{row("cross", p.lines[0])}</Sequence>
        </Fade>
      </Sequence>
      <Sequence from={7 * B}>
        <Fade len={6}>
          <Photo pic={p.pics[1]} dur={5 * B} />
          <TopWash />
          {row("check", p.lines[1])}
        </Fade>
      </Sequence>
      <Sequence durationInFrames={7 * B}>
        <Headline brand={b} text={p.hook} hookFrame0 size={80} />
      </Sequence>
    </AbsoluteFill>
  );
};

// ------------------------------------------------------------------ carousel stills

export const CarouselSlide: React.FC<PieceProps> = (p) => {
  const b = BRANDS[p.brand];
  const { width, height: frameH } = useVideoConfig();
  const scale = width / 1080;
  const i = p.slide ?? 0;
  // the cover's bottom row (wordmark, Swipe) sits above the photo note when the brand has one
  const note = photoNoteLayout(b, { width, height: frameH }, "slide");
  const rowBottom = Math.max(52 * scale, note ? frameH - note.textBottom : 0);
  const last = carouselSlides(p) - 1;
  if (i === last) {
    return (
      <AbsoluteFill style={{ backgroundColor: b.colors.ground, alignItems: "center", justifyContent: "center", flexDirection: "column", gap: 44 * scale }}>
        <Wordmark brand={b} size={84 * scale} />
        <div style={{ fontFamily: BODY, fontWeight: 700, fontSize: 52 * scale, color: b.colors.ink, textAlign: "center", maxWidth: width * 0.84, lineHeight: 1.25, whiteSpace: "pre-line" }}>{p.endLine ?? b.line}</div>
        <div style={{ backgroundColor: b.colors.accent, color: b.colors.ink, fontFamily: BODY, fontWeight: 800, fontSize: 48 * scale, padding: `${22 * scale}px ${44 * scale}px`, borderRadius: 16 * scale, border: `${3 * scale}px solid ${b.colors.ink}`, boxShadow: `0 ${5 * scale}px 0 ${b.colors.ink}` }}>{b.cta}</div>
        <div style={{ fontFamily: BODY, fontWeight: 700, fontSize: 50 * scale, color: b.colors.ink }}>{b.ctaUrl}</div>
      </AbsoluteFill>
    );
  }
  if (i === 0) {
    // The cover: the set's own picture full-bleed (no prints, no collage: brand rule), or the first
    // two side by side tagged 1 and 2 for a "pick one" set; the headline on a plum box at the top.
    const height = width * 1.25;
    const pair = p.cover === "pair" && p.pics.length > 1;
    return (
      <AbsoluteFill style={{ backgroundColor: b.colors.ink }}>
        {pair ? (
          <>
            {[0, 1].map((k) => (
              <div key={k} style={{ position: "absolute", top: 0, height, left: k ? width / 2 + 4 * scale : 0, width: width / 2 - 4 * scale, overflow: "hidden" }}>
                <Img src={staticFile(p.pics[k].src)} style={{ width: "100%", height: "100%", objectFit: "cover", objectPosition: `${(p.pics[k].fx ?? 0.5) * 100}% ${(p.pics[k].fy ?? 0.5) * 100}%` }} />
              </div>
            ))}
            {[0, 1].map((k) => (
              <Badge key={k} brand={b} n={String(k + 1)} x={(k ? width / 2 : 0) + width / 4 - 60 * scale} y={height * 0.6} size={120 * scale} />
            ))}
          </>
        ) : (
          <Photo pic={p.pics[0]} dur={1} still />
        )}
        <AbsoluteFill style={{ background: "linear-gradient(180deg, rgba(20,12,18,.35) 0%, rgba(20,12,18,0) 40%)" }} />
        <div style={{ position: "absolute", left: 56 * scale, right: 56 * scale, top: 56 * scale, display: "flex" }}>
          <div style={{ backgroundColor: b.colors.ink, color: b.colors.ground, fontFamily: DISPLAY, fontVariationSettings: DISPLAY_VARIATION, fontWeight: 800, fontSize: 80 * scale, lineHeight: 1.04, letterSpacing: "-0.01em", padding: `${22 * scale}px ${30 * scale}px ${26 * scale}px`, borderRadius: 18 * scale, whiteSpace: "pre-line", textWrap: "balance", boxShadow: "0 12px 30px rgba(0,0,0,.25)" }}>{p.hook}</div>
        </div>
        <div style={{ position: "absolute", right: 56 * scale, bottom: rowBottom, fontFamily: BODY, fontWeight: 800, fontSize: 36 * scale, color: b.colors.ink, backgroundColor: b.colors.tag, borderRadius: 999, padding: `${12 * scale}px ${28 * scale}px`, border: `3px solid ${b.colors.ink}` }}>Swipe ›</div>
        <div style={{ position: "absolute", ...(p.cover === "once" ? { right: 56 * scale, bottom: rowBottom + 92 * scale } : { left: 56 * scale, bottom: rowBottom }), backgroundColor: b.colors.ground, borderRadius: 999, padding: `${10 * scale}px ${24 * scale}px` }}>
          <Wordmark brand={b} size={40 * scale} />
        </div>
      </AbsoluteFill>
    );
  }
  const pic = slidePics(p)[i - 1];
  // the label sits about 72% down, inside the left two-thirds (clear of the platforms' buttons and caption)
  return (
    <AbsoluteFill>
      <Photo pic={pic} dur={1} still />
      {pic.label ? (
        <div style={{ position: "absolute", left: 56 * scale, top: pic.labelY !== undefined ? frameH * pic.labelY : width * 1.25 * 0.66, maxWidth: width * 0.66, fontFamily: BODY, fontWeight: 700, fontSize: 48 * scale, lineHeight: 1.15, color: b.colors.ink, backgroundColor: b.colors.ground, borderRadius: 14 * scale, padding: `${16 * scale}px ${28 * scale}px`, boxShadow: "0 8px 24px rgba(0,0,0,.25)", whiteSpace: "pre-line", textWrap: "balance" }}>{pic.label}</div>
      ) : null}
    </AbsoluteFill>
  );
};

// ------------------------------------------------------------------ the piece

export const Piece: React.FC<PieceProps> = (p) => {
  const b = BRANDS[p.brand];
  const B = beat(p.bpm);
  const body = bodyBeats(p) * B;
  const total = durationFrames(p);
  let main: React.ReactNode;
  switch (p.format) {
    case "wait-for-it":
      main = <WaitForIt p={p} b={b} B={B} />;
      break;
    case "pov":
      main = <Pov p={p} b={b} B={B} />;
      break;
    case "which-one":
      main = <WhichOne p={p} b={b} B={B} />;
      break;
    case "rate-it":
      main = <RateIt p={p} b={b} B={B} />;
      break;
    case "three-ideas":
      main = <Numbered p={p} b={b} B={B} steps={p.pics.map((x) => x.label ?? "")} badges />;
      break;
    case "how-it-works":
      main = <Numbered p={p} b={b} B={B} steps={p.lines} badges />;
      break;
    case "office-party":
      main = <Numbered p={p} b={b} B={B} steps={p.lines} badges={false} />;
      break;
    case "quick-tip":
      main = <QuickTip p={p} b={b} B={B} />;
      break;
    case "checklist":
      main = <Checklist p={p} b={b} B={B} />;
      break;
    case "countdown":
      main = <Countdown p={p} b={b} B={B} />;
      break;
    case "real-montage":
      main = <RealMontage p={p} b={b} B={B} />;
      break;
    case "detail-zoom":
      main = <DetailZoom p={p} b={b} B={B} />;
      break;
    case "this-or-that":
      main = <ThisOrThat p={p} b={b} B={B} />;
      break;
    case "do-dont":
      main = <DoDont p={p} b={b} B={B} />;
      break;
    case "carousel":
      return (
        <AbsoluteFill>
          <CarouselSlide {...p} />
          <PhotoNote brand={b} kind="slide" />
        </AbsoluteFill>
      );
  }
  return (
    <AbsoluteFill style={{ backgroundColor: b.colors.ink }}>
      <Sequence durationInFrames={body}>
        <HookY.Provider value={p.hookY}>
          <HookSize.Provider value={p.hookSize}>{main}</HookSize.Provider>
        </HookY.Provider>
      </Sequence>
      <Sequence from={body}>
        <EndCard brand={b} line={p.endLine} mark={p.endMark} />
      </Sequence>
      <Music src={p.music} total={total} />
      <PhotoNote brand={b} kind="reel" low={p.lowNote} />
    </AbsoluteFill>
  );
};
