import { afterEach, describe, expect, test, vi } from 'vitest';
import { NoSourceError } from './errors';
import { PLAY_SPACING_MS, playCooldownRemaining, requestPlay, resetPlayThrottle } from './listen-source';

const ID = '158277974031556608';
const OTHER_ID = '158277974031556609';

const at = (list: readonly number[], i: number): number => list[i] ?? Number.NaN;

const play = (n: number) =>
    Response.json({
        url: `https://node.test/a/t${n}`,
        rid: `r${n}`,
        exp: 0,
        quality: 'lossless',
        lossless: true,
        source: `s${n}`,
    });

const rateLimited = (seconds: number) =>
    new Response(null, { status: 429, headers: { 'Retry-After': String(seconds) } });

const serve = (plays: Response[]) => {
    const arrivals: number[] = [];
    const played: string[] = [];
    vi.spyOn(globalThis, 'fetch').mockImplementation(async (input) => {
        const url = new URL(String(input), 'https://app.test');
        if (url.pathname === '/session') return Response.json({ session: 's', expires: 4_000_000_000 });
        if (!url.pathname.startsWith('/v2/play/')) return new Response(null, { status: 404 });
        arrivals.push(Date.now());
        played.push(decodeURIComponent(url.pathname.split('/').pop() ?? ''));
        return plays.shift() ?? new Response(null, { status: 500 });
    });
    return { arrivals, played };
};

afterEach(() => {
    vi.restoreAllMocks();
    resetPlayThrottle();
    vi.useRealTimers();
    localStorage.clear();
});

describe('listen rate limit', () => {
    test('spaces concurrent play requests by at least 300 ms', async () => {
        vi.useFakeTimers();
        const { arrivals } = serve([play(1), play(2)]);
        const both = Promise.all([requestPlay(ID, 'HIGH'), requestPlay(ID, 'HIGH')]);
        const resolved = expect(both).resolves.toHaveLength(2);
        await vi.runAllTimersAsync();
        await resolved;
        expect(arrivals).toHaveLength(2);
        expect(at(arrivals, 1) - at(arrivals, 0)).toBeGreaterThanOrEqual(PLAY_SPACING_MS);
    });

    test('shares cooldown after a 429 with another play request', async () => {
        vi.useFakeTimers();
        vi.spyOn(Math, 'random').mockReturnValue(0.5);
        const { arrivals, played } = serve([rateLimited(3), play(1), play(2)]);
        const a = requestPlay(ID, 'HIGH');
        await vi.advanceTimersByTimeAsync(0);
        expect(arrivals).toHaveLength(1);
        expect(playCooldownRemaining()).toBeGreaterThan(0);
        await vi.advanceTimersByTimeAsync(100);
        const b = requestPlay(OTHER_ID, 'HIGH');
        const all = Promise.all([a, b]);
        const resolved = expect(all).resolves.toHaveLength(2);
        await vi.runAllTimersAsync();
        await resolved;
        expect(arrivals).toHaveLength(3);
        const bIndex = played.indexOf(OTHER_ID);
        expect(bIndex).toBeGreaterThan(0);
        expect(at(arrivals, bIndex) - at(arrivals, 0)).toBeGreaterThanOrEqual(3000);
    });

    test('honors the dev backoff with Retry-After and neutral jitter', async () => {
        vi.useFakeTimers();
        vi.spyOn(Math, 'random').mockReturnValue(0.5);
        const { arrivals } = serve([rateLimited(2), play(1)]);
        const pending = requestPlay(ID, 'HIGH');
        const resolved = expect(pending).resolves.toMatchObject({ rid: 'r1' });
        await vi.advanceTimersByTimeAsync(1999);
        expect(arrivals).toHaveLength(1);
        await vi.advanceTimersByTimeAsync(1);
        expect(arrivals).toHaveLength(2);
        const gap = at(arrivals, 1) - at(arrivals, 0);
        expect(gap).toBeGreaterThanOrEqual(2000);
        expect(gap).toBeLessThanOrEqual(2010);
        await resolved;
    });

    test('exhausts the waits with the dev NoSourceError and leaves cooldown active', async () => {
        vi.useFakeTimers();
        vi.spyOn(Math, 'random').mockReturnValue(0.5);
        const { arrivals } = serve(Array.from({ length: 7 }, () => rateLimited(1)));
        const caught = requestPlay(ID, 'HIGH').catch((error) => error);
        await vi.runAllTimersAsync();
        const error = await caught;
        expect(arrivals).toHaveLength(7);
        expect(error).toBeInstanceOf(NoSourceError);
        expect(error).toMatchObject({ code: 'NO_SOURCE', missing: false, message: 'Play failed: 429' });
        expect(playCooldownRemaining()).toBeGreaterThan(0);
    });

    test('aborts during a slot wait and still allows a later request', async () => {
        vi.useFakeTimers();
        const { arrivals } = serve([play(1), play(2)]);
        const first = requestPlay(ID, 'HIGH');
        const firstDone = expect(first).resolves.toMatchObject({ rid: 'r1' });
        await vi.advanceTimersByTimeAsync(0);
        expect(arrivals).toHaveLength(1);
        const controller = new AbortController();
        const aborted = requestPlay(OTHER_ID, 'HIGH', { signal: controller.signal }).catch((error) => error);
        await vi.advanceTimersByTimeAsync(100);
        const reason = new DOMException('Aborted', 'AbortError');
        controller.abort(reason);
        const error = await aborted;
        expect(error === reason || (error as { name?: string } | null)?.name === 'AbortError').toBe(true);
        const later = requestPlay(ID, 'HIGH');
        const laterDone = expect(later).resolves.toMatchObject({ rid: 'r2' });
        await vi.runAllTimersAsync();
        await Promise.all([firstDone, laterDone]);
        expect(arrivals).toHaveLength(2);
    });

    test('stops at a 404 with missing true after one request', async () => {
        const { arrivals } = serve([new Response(null, { status: 404 })]);
        const error = await requestPlay(ID, 'HIGH').catch((caught) => caught);
        expect(error).toBeInstanceOf(NoSourceError);
        expect(error).toMatchObject({ code: 'NO_SOURCE', missing: true });
        expect(arrivals).toHaveLength(1);
    });

    test('recovers from fractional jittered backoff without spinning', async () => {
        vi.useFakeTimers();
        vi.spyOn(Math, 'random').mockReturnValue(0.123456);
        const { arrivals } = serve([...Array.from({ length: 5 }, () => new Response(null, { status: 429 })), play(1)]);
        const pending = requestPlay(ID, 'HIGH');
        const resolved = expect(pending).resolves.toMatchObject({ rid: 'r1' });
        await vi.runAllTimersAsync();
        await resolved;
        expect(arrivals).toHaveLength(6);
    });
});
