import { describe, expect, test } from 'vitest';
import { decideBusyRetry, decideMidPlayRecovery } from './failover';

const TRACK = 'track-1';

describe('decideBusyRetry', () => {
    test('retries a busy track with a jittered delay and records the attempt', () => {
        const now = 10_000;
        const decision = decideBusyRetry(null, TRACK, now, () => 0.25);
        expect(decision.retry).toBe(true);
        expect(decision.delayMs).toBe(5000);
        expect(decision.state).toEqual({ id: TRACK, count: 1, at: now });
    });

    test('uses the full 4000-8000 ms jitter range', () => {
        expect(decideBusyRetry(null, TRACK, 10_000, () => 0).delayMs).toBe(4000);
        expect(decideBusyRetry(null, TRACK, 10_000, () => 1).delayMs).toBe(8000);
    });

    test('does not retry the same track again after the first retry', () => {
        const now = 10_000;
        const first = decideBusyRetry(null, TRACK, now, () => 0);
        const again = decideBusyRetry(first.state, TRACK, now + 60_000, () => 0);
        expect(again.retry).toBe(false);
        expect(again.delayMs).toBe(0);
    });

    test('keeps the retry spent past 60_000 ms while the attempt is uninterrupted', () => {
        const now = 10_000;
        const first = decideBusyRetry(null, TRACK, now, () => 0);
        const later = decideBusyRetry(first.state, TRACK, now + 600_000, () => 0);
        expect(later.retry).toBe(false);
        expect(later.delayMs).toBe(0);
        expect(later.state).toEqual(first.state);
    });

    test('retries a different track immediately', () => {
        const now = 10_000;
        const first = decideBusyRetry(null, TRACK, now, () => 0);
        const other = decideBusyRetry(first.state, 'track-2', now + 1000, () => 0);
        expect(other.retry).toBe(true);
        expect(other.delayMs).toBe(4000);
        expect(other.state).toEqual({ id: 'track-2', count: 1, at: now + 1000 });
    });
});

test('decideMidPlayRecovery still retries position 5 on the first attempt', () => {
    const decision = decideMidPlayRecovery(null, TRACK, 5, 10_000);
    expect(decision).toMatchObject({
        retry: true,
        state: { id: TRACK, count: 1, pos: 5, at: 10_000 },
        delayMs: 750,
    });
});
