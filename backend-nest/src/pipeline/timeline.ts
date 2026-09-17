/**
 * Slot boundaries and time-fitting maths.
 *
 * Deliberately free of file and ffmpeg access so the timing rules - the part
 * that decides whether an interruption lands on the right sample - can be
 * tested directly.
 *
 * Three guarantees this module exists to provide:
 *
 * 1. A dubbed line starts at exactly the sample the original speaker started,
 *    and never plays past the sample the *next* speaker starts. If a woman cuts
 *    a man off mid-sentence, his dub stops there and hers begins there.
 * 2. A line ends where the original line ended whenever that is achievable
 *    without an absurd speaking rate.
 * 3. A line that renders shorter than the original does not simply stop early;
 *    the leftover time is reported so assembly can spread it through the line's
 *    own pauses.
 */
import { Segment, segmentDuration } from '../common/models';

export interface Slot {
  start: number;
  /** Where the original speaker stopped. */
  preferredEnd: number;
  /** Where the next speaker starts - never cross this. */
  hardEnd: number;
}

export interface FitPlan {
  /** atempo factor to apply; 1.0 leaves the audio untouched. */
  tempo: number;
  /** Seconds the fitted clip should occupy. */
  target: number;
  /** Speech lost because even the maximum rate would not fit. */
  truncated: number;
  /** Silence to spread through the line's pauses so it reaches the end. */
  fill: number;
}

export function preferredLength(slot: Slot): number {
  return Math.max(0, slot.preferredEnd - slot.start);
}

export function hardLength(slot: Slot): number {
  return Math.max(0, slot.hardEnd - slot.start);
}

/**
 * Give every segment a start, a preferred end and a hard boundary.
 *
 * The hard boundary is the next segment's start *whoever is speaking*. That is
 * what makes interruptions exact: an overlapping original (the next segment
 * starting before this one ends) produces a slot that stops at the
 * interruption, not at the end of the interrupted sentence.
 */
export function computeSlots(
  segments: Segment[],
  totalDuration: number,
): Slot[] {
  const order = segments
    .map((segment, index) => ({ segment, index }))
    .sort((a, b) => a.segment.start - b.segment.start);

  const slots = new Array<Slot>(segments.length);

  order.forEach(({ segment, index }, position) => {
    const start = Math.max(0, segment.start);
    let hardEnd: number;

    if (position + 1 < order.length) {
      const nextStart = order[position + 1].segment.start;
      // A genuinely simultaneous start is two people talking at once, not an
      // interruption. Collapsing this segment to nothing would silence it
      // entirely, so it keeps its own end and the two simply overlap - which
      // is what the original did.
      hardEnd = nextStart > start ? nextStart : segment.end;
    } else {
      hardEnd = totalDuration;
    }

    if (totalDuration > 0) hardEnd = Math.min(hardEnd, totalDuration);
    hardEnd = Math.max(start, hardEnd);

    slots[index] = {
      start,
      preferredEnd: Math.max(start, Math.min(segment.end, hardEnd)),
      hardEnd,
    };
  });

  return slots;
}

/**
 * Work out how to make `clipSeconds` of speech occupy the slot.
 *
 * Preference order: land exactly on the original line's end; if that needs an
 * unreasonable speed-up, borrow the following silence up to the hard boundary;
 * only if that is still not enough do we speed to the cap and truncate.
 */
export function planFit(
  clipSeconds: number,
  slot: Slot,
  maxTempoUp: number,
  minTempoDown: number,
): FitPlan {
  const preferred = preferredLength(slot);
  const hard = hardLength(slot);

  if (clipSeconds <= 0 || hard <= 0) {
    return { tempo: 1, target: Math.max(0, preferred), truncated: 0, fill: 0 };
  }

  // Nothing to borrow and nowhere to go.
  if (preferred <= 0) {
    const target = hard;
    const tempo =
      target > 0
        ? Math.min(Math.max(clipSeconds / target, 1), maxTempoUp)
        : 1;
    const played = Math.min(clipSeconds / tempo, target);
    return {
      tempo,
      target,
      truncated: Math.max(0, clipSeconds / tempo - played),
      fill: 0,
    };
  }

  if (clipSeconds <= preferred) {
    // Shorter than the original line - the common case translating a verbose
    // language into a terser one.
    //
    // Slowing alone cannot close a large gap: past roughly 0.8x speech turns to
    // sludge, so the factor is clamped. Whatever the clamp leaves over is
    // reported as `fill` and spread through the line's own pauses during
    // assembly, rather than dumped after the last word - which is what made the
    // dub stop dead while the original speaker was still talking.
    const tempo = Math.max(clipSeconds / preferred, minTempoDown);
    const stretched = clipSeconds / tempo;
    return {
      tempo,
      target: preferred,
      truncated: 0,
      fill: Math.max(0, preferred - stretched),
    };
  }

  // Longer than the original line.
  const needed = clipSeconds / preferred;
  if (needed <= maxTempoUp) {
    return { tempo: needed, target: preferred, truncated: 0, fill: 0 };
  }

  // Too long to fit the original window at a sane rate - borrow the silence
  // that follows, but never past the hard boundary.
  const wanted = clipSeconds / maxTempoUp;
  const target = Math.min(hard, Math.max(preferred, wanted));
  const tempo =
    target > 0 ? Math.min(clipSeconds / target, maxTempoUp) : maxTempoUp;

  return {
    tempo,
    target,
    truncated: Math.max(0, clipSeconds / tempo - target),
    fill: 0,
  };
}

/** The window synthesis should aim at: the original speaker's own turn. */
export function targetSeconds(slot: Slot): number {
  const preferred = preferredLength(slot);
  return preferred > 0 ? preferred : hardLength(slot);
}

/** Characters of translated text that fit a slot, used to budget translation. */
export const CHARS_PER_SECOND: Record<string, number> = { hi: 15, en: 16 };

export function charBudget(seconds: number, language: string): number {
  const rate = CHARS_PER_SECOND[language] ?? 15;
  return Math.max(20, Math.floor(seconds * rate));
}

export function slotForSegment(
  segments: Segment[],
  index: number,
  totalDuration: number,
): Slot {
  return computeSlots(segments, totalDuration)[index];
}

export { segmentDuration };
