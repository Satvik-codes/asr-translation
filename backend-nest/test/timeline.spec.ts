/**
 * The timing guarantees, ported from the Python suite.
 *
 * These are the assertions that matter for "when Lilly cuts Neil off, Neil
 * stops on that sample and Lilly starts on it", so they are checked against the
 * same numbers the Python implementation was verified with.
 */
import { Segment } from '../src/common/models';
import {
  Slot,
  charBudget,
  computeSlots,
  planFit,
  preferredLength,
  hardLength,
} from '../src/pipeline/timeline';

const MAX_UP = 1.6;
const MIN_DOWN = 0.85;

function segment(
  id: number,
  start: number,
  end: number,
  speaker: string,
): Segment {
  return {
    id,
    start,
    end,
    speaker,
    text: 'x',
    language: null,
    words: [],
    translated: null,
    edited: false,
    slotEnd: null,
    ttsDuration: null,
    speed: null,
    atempo: null,
    drift: null,
  };
}

const slot = (start: number, preferredEnd: number, hardEnd: number): Slot => ({
  start,
  preferredEnd,
  hardEnd,
});

describe('slot boundaries', () => {
  it('cuts an interrupted speaker at the interrupter‘s first sample', () => {
    const slots = computeSlots(
      [segment(0, 0, 10, 'neil'), segment(1, 4, 8, 'lilly')],
      12,
    );

    // Neil is interrupted at 4.0 even though his sentence ran to 10.0.
    expect(slots[0].hardEnd).toBeCloseTo(4);
    expect(slots[0].preferredEnd).toBeCloseTo(4);
    // Lilly owns everything after, to the end of the video.
    expect(slots[1].start).toBeCloseTo(4);
    expect(slots[1].hardEnd).toBeCloseTo(12);
  });

  it('keeps the following silence borrowable but prefers the speaker‘s own end', () => {
    const slots = computeSlots(
      [segment(0, 0, 2, 's'), segment(1, 6, 7, 's')],
      10,
    );

    expect(slots[0].preferredEnd).toBeCloseTo(2);
    expect(slots[0].hardEnd).toBeCloseTo(6);
    expect(preferredLength(slots[0])).toBeCloseTo(2);
    expect(hardLength(slots[0])).toBeCloseTo(6);
  });

  it('follows playback order, not array order', () => {
    const slots = computeSlots(
      [segment(0, 5, 7, 'b'), segment(1, 0, 3, 'a')],
      9,
    );

    expect(slots[1].hardEnd).toBeCloseTo(5);
    expect(slots[0].hardEnd).toBeCloseTo(9);
  });

  it('lets simultaneous starts overlap rather than silencing one', () => {
    const slots = computeSlots(
      [segment(0, 0, 2, 'a'), segment(1, 0, 2, 'b')],
      4,
    );
    // Neither may collapse to nothing.
    expect(hardLength(slots[0])).toBeGreaterThan(0);
    expect(hardLength(slots[1])).toBeGreaterThan(0);
  });
});

describe('fit planning', () => {
  it('slows a short line rather than letting it finish early', () => {
    const plan = planFit(3.4, slot(0, 4, 8), MAX_UP, MIN_DOWN);
    expect(plan.tempo).toBeCloseTo(0.85, 2);
    expect(plan.tempo).toBeLessThan(1);
    expect(plan.target).toBeCloseTo(4);
  });

  it('reports leftover fill when slowing alone cannot reach the end', () => {
    const plan = planFit(4, slot(0, 10, 12), MAX_UP, MIN_DOWN);
    expect(plan.tempo).toBeCloseTo(MIN_DOWN);
    expect(plan.target).toBeCloseTo(10);
    // 4s at 0.85 is ~4.7s, so ~5.3s still has to come from somewhere.
    expect(plan.fill).toBeCloseTo(10 - 4 / MIN_DOWN, 2);
  });

  it('reports no fill once slowing already reaches the end', () => {
    expect(planFit(3.8, slot(0, 4, 8), MAX_UP, MIN_DOWN).fill).toBeCloseTo(0, 2);
  });

  it('fits a slightly long line into the speaker‘s own window', () => {
    const plan = planFit(5, slot(0, 4, 9), MAX_UP, MIN_DOWN);
    expect(plan.tempo).toBeCloseTo(1.25);
    expect(plan.target).toBeCloseTo(4);
    expect(plan.truncated).toBe(0);
  });

  it('borrows following silence before speeding past the cap', () => {
    const plan = planFit(12, slot(0, 4, 10), MAX_UP, MIN_DOWN);
    expect(plan.tempo).toBeCloseTo(MAX_UP, 2);
    expect(plan.target).toBeCloseTo(7.5, 2);
    expect(plan.truncated).toBeCloseTo(0, 2);
  });

  it('truncates and reports it when an interruption leaves no room', () => {
    const plan = planFit(12, slot(0, 2, 2), MAX_UP, MIN_DOWN);
    expect(plan.tempo).toBeCloseTo(MAX_UP);
    expect(plan.target).toBeCloseTo(2);
    expect(plan.truncated).toBeGreaterThan(5);
  });

  it('is harmless on an empty clip', () => {
    const plan = planFit(0, slot(0, 3, 5), MAX_UP, MIN_DOWN);
    expect(plan.tempo).toBe(1);
    expect(plan.truncated).toBe(0);
  });
});

describe('character budget', () => {
  it('scales with the slot and keeps a workable floor', () => {
    expect(charBudget(10, 'hi')).toBe(150);
    expect(charBudget(10, 'en')).toBe(160);
    expect(charBudget(0.1, 'hi')).toBe(20);
  });
});
