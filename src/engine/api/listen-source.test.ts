import { afterEach, describe, expect, test, vi } from 'vitest';
import { openAlternate, openListen } from '../downloads/source';
import { fetchListen, playUrl, reportPlay, requestPlay, resetPlayThrottle } from './listen-source';
import { resetSpectrimaForTests } from './spectrima';

const ID = '158277974031556608';

type Reply = Response | Error | ((init?: RequestInit) => Promise<Response>);

const play = (n: number, extra: Record<string, unknown> = {}) =>
    Response.json({
        url: `https://node.test/a/t${n}`,
        rid: `r${n}`,
        exp: 0,
        quality: 'lossless',
        lossless: true,
        source: `s${n}`,
        ...extra,
    });

const serve = (plays: Reply[], streams: Reply[] = []) => {
    const asked: URL[] = [];
    const fetched: URL[] = [];
    const reports: string[] = [];
    vi.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => {
        const url = new URL(String(input));
        if (url.pathname === '/session') return Response.json({ session: 's', expires: 4_000_000_000 });
        if (url.pathname.startsWith('/v2/report/')) {
            reports.push(url.pathname.split('/').pop() ?? '');
            return new Response(null, { status: 204 });
        }
        const queue = url.pathname.startsWith('/v2/play/') ? plays : streams;
        (queue === plays ? asked : fetched).push(url);
        const reply = queue.shift() ?? new Response(null, { status: 500 });
        if (reply instanceof Error) throw reply;
        return typeof reply === 'function' ? reply(init) : reply;
    });
    return { asked, fetched, reports };
};

afterEach(() => {
    vi.restoreAllMocks();
    resetPlayThrottle();
    vi.useRealTimers();
    localStorage.clear();
});

describe('playUrl', () => {
    test('builds the conductor play URL', () => {
        expect(playUrl('x:abc_DEF-123', 'LOSSLESS')).toBe(
            'https://api.jukebox.work/v2/play/x%3Aabc_DEF-123?q=lossless'
        );
        expect(playUrl(ID, 'HIGH', 'r1')).toBe(`https://api.jukebox.work/v2/play/${ID}?q=high&failed=r1`);
    });
});

describe('requestPlay on desktop (Spectrima)', () => {
    type Invoke = (cmd: string, args?: Record<string, unknown>) => Promise<unknown>;

    const install = (impl: Invoke) => {
        const invoke = vi.fn(impl);
        (window as unknown as { __TAURI_INTERNALS__?: { invoke: Invoke } }).__TAURI_INTERNALS__ = { invoke };
        return invoke;
    };

    afterEach(() => {
        delete (window as unknown as { __TAURI_INTERNALS__?: unknown }).__TAURI_INTERNALS__;
        resetSpectrimaForTests();
    });

    test('uses Spectrima lossless reply and skips jukebox play', async () => {
        const { asked } = serve([]);
        const invoke = install(async (cmd) => {
            if (cmd === 'spectrima_request') {
                return {
                    status: 200,
                    body: JSON.stringify({
                        url: '/api/media/audio/t9',
                        rid: 'sr1',
                        quality: 'lossless',
                        lossless: true,
                        source: 'Bromine',
                    }),
                    retry_after: null,
                };
            }
            if (cmd === 'spectrima_stream_base') return 'http://127.0.0.1:5/key/';
            return null;
        });
        const d = await requestPlay(ID, 'LOSSLESS');
        expect(d).toMatchObject({
            url: 'http://127.0.0.1:5/key/spectrima/t9',
            sourceUrl: 'https://api.spectrima.org/api/media/audio/t9',
            quality: 'LOSSLESS',
            rid: 'sr1',
            source: 'Bromine',
        });
        expect(invoke).toHaveBeenCalledWith(
            'spectrima_request',
            expect.objectContaining({ method: 'GET', path: expect.stringContaining('/api/v2/play/') })
        );
        expect(asked.length).toBe(0);
    });

    test('retries Spectrima after a 429', async () => {
        vi.useFakeTimers();
        serve([]);
        let playCalls = 0;
        const invoke = install(async (cmd: string) => {
            if (cmd === 'spectrima_stream_base') return 'http://127.0.0.1:5/key/';
            if (cmd === 'spectrima_request') {
                playCalls++;
                if (playCalls === 1) return { status: 429, body: '', retry_after: '1' };
                return {
                    status: 200,
                    body: JSON.stringify({ url: '/api/media/audio/t9', rid: 'sr1' }),
                };
            }
            return null;
        });
        const promise = requestPlay(ID, 'LOSSLESS');
        await vi.advanceTimersByTimeAsync(1100);
        const descriptor = await promise;
        expect(descriptor.url).toBe('http://127.0.0.1:5/key/spectrima/t9');
        const getCalls = invoke.mock.calls.filter(
            (call) => call[0] === 'spectrima_request' && (call[1] as { method?: string })?.method === 'GET',
        );
        expect(getCalls).toHaveLength(2);
    });

    test('falls back to jukebox when Spectrima answers 403', async () => {
        serve([play(1)]);
        install(async () => ({ status: 403, body: '{"error":"FORBIDDEN"}', retry_after: null }));
        const d = await requestPlay(ID, 'LOSSLESS');
        expect(d.rid).toBe('r1');
    });

    test('LOW quality never calls invoke', async () => {
        serve([play(1, { quality: 'low', lossless: false })]);
        const invoke = install(async () => {
            throw new Error('should not be called');
        });
        await requestPlay(ID, 'LOW');
        expect(invoke).not.toHaveBeenCalled();
    });

    test('fetchListen never asks Spectrima for play', async () => {
        serve([play(1)], [new Response('audio', { status: 200 })]);
        const invoke = install(async () => ({ status: 200, body: '{}', retry_after: null }));
        const result = await fetchListen(ID, 'LOSSLESS');
        expect(result.descriptor.rid).toBe('r1');
        const playCalls = invoke.mock.calls.filter(
            (call) => call[0] === 'spectrima_request' && (call[1] as { method?: string } | undefined)?.method === 'GET'
        );
        expect(playCalls.length).toBe(0);
    });

    test('reportPlay after a Spectrima play posts via invoke', async () => {
        const { reports } = serve([]);
        const invoke = install(async (cmd) => {
            if (cmd === 'spectrima_request') {
                return {
                    status: 200,
                    body: JSON.stringify({ url: '/api/media/audio/t9', rid: 'sr1', quality: 'lossless', lossless: true }),
                    retry_after: null,
                };
            }
            if (cmd === 'spectrima_stream_base') return 'http://127.0.0.1:5/key/';
            return null;
        });
        const d = await requestPlay(ID, 'LOSSLESS');
        expect(d.rid).toBe('sr1');
        expect(d.url).toBe('http://127.0.0.1:5/key/spectrima/t9');
        expect(d.sourceUrl).toBe('https://api.spectrima.org/api/media/audio/t9');
        reportPlay('sr1', { ok: true, ms: 10, lossless: true });
        const posts = invoke.mock.calls.filter(
            (call) => call[0] === 'spectrima_request' && (call[1] as { method?: string } | undefined)?.method === 'POST'
        );
        expect(posts.length).toBe(1);
        expect((posts[0]?.[1] as { path?: string } | undefined)?.path).toBe('/api/v2/report/sr1');
        expect(reports.length).toBe(0);
    });

    test('falls back to jukebox when the stream relay is unavailable', async () => {
        serve([play(1)]);
        install(async (cmd) => {
            if (cmd === 'spectrima_request') {
                return {
                    status: 200,
                    body: JSON.stringify({
                        url: '/api/media/audio/t9',
                        rid: 'sr1',
                        quality: 'lossless',
                        lossless: true,
                    }),
                    retry_after: null,
                };
            }
            if (cmd === 'spectrima_stream_base') return null;
            return null;
        });
        const d = await requestPlay(ID, 'LOSSLESS');
        expect(d.rid).toBe('r1');
    });
});

describe('requestPlay', () => {
    test('returns the signed link and rid', async () => {
        serve([play(1)]);
        const d = await requestPlay(ID, 'LOSSLESS', { attempt: 2 });
        expect(d).toMatchObject({
            url: 'https://node.test/a/t1',
            rid: 'r1',
            source: 's1',
            attempt: 2,
            quality: 'LOSSLESS',
        });
    });

    test('resolves a link that is relative to the service', async () => {
        serve([play(1, { url: '/a/t1' })]);
        expect((await requestPlay(ID, 'HIGH')).url).toBe('https://api.jukebox.work/a/t1');
    });

    test('stops at a 404', async () => {
        const { asked } = serve([Response.json({ error: 'NOT_AVAILABLE' }, { status: 404 })]);
        await expect(requestPlay(ID, 'LOSSLESS')).rejects.toMatchObject({ code: 'NO_SOURCE' });
        expect(asked).toHaveLength(1);
    });

    test('waits out a rate limit', async () => {
        vi.useFakeTimers();
        const { asked } = serve([new Response(null, { status: 429, headers: { 'Retry-After': '2' } }), play(1)]);
        const pending = requestPlay(ID, 'HIGH');
        await vi.advanceTimersByTimeAsync(1900);
        expect(asked).toHaveLength(1);
        await vi.advanceTimersByTimeAsync(200);
        expect((await pending).rid).toBe('r1');
    });

    test('waits longer after each rate limit', async () => {
        vi.useFakeTimers();
        const limited = () => new Response(null, { status: 429, headers: { 'Retry-After': '1' } });
        const { asked } = serve([limited(), limited(), limited(), limited(), limited(), limited(), play(1)]);
        const pending = requestPlay(ID, 'HIGH');
        await vi.advanceTimersByTimeAsync(10_000);
        expect(asked.length).toBeLessThan(6);
        await vi.advanceTimersByTimeAsync(25_000);
        expect((await pending).rid).toBe('r1');
        expect(asked).toHaveLength(7);
    });

    test('renews the session once after a 401', async () => {
        const { asked } = serve([new Response(null, { status: 401 }), play(1)]);
        expect((await requestPlay(ID, 'HIGH')).rid).toBe('r1');
        expect(asked).toHaveLength(2);
    });
});

describe('fetchListen', () => {
    test('reports the failed rid when the link fails', async () => {
        const { asked, reports } = serve(
            [play(1), play(2, { source: 'b' })],
            [new TypeError('network'), new Response('ok', { headers: { 'X-Source': 'b' } })]
        );
        const result = await fetchListen(ID, 'LOSSLESS', { from: 1 });
        expect(result.source).toBe('b');
        expect(result.descriptor.attempt).toBe(2);
        expect(asked[0]?.searchParams.has('failed')).toBe(false);
        expect(asked[1]?.searchParams.get('failed')).toBe('r1');
        expect(reports).toEqual(['r2']);
    });

    test('times out a link that never sends headers', async () => {
        const hang = (init?: RequestInit) =>
            new Promise<Response>((_resolve, reject) =>
                init?.signal?.addEventListener('abort', () => reject(init.signal?.reason))
            );
        serve([play(1), play(2)], [hang, new Response('ok')]);
        const result = await fetchListen(ID, 'LOSSLESS', { timeoutMs: 20 });
        expect(result.descriptor.rid).toBe('r2');
    });
});

describe('download sources', () => {
    test('openListen passes the failed rid and starting attempt', async () => {
        const { asked } = serve([play(1)], [new Response('ok')]);
        const opened = await openListen(ID, 'LOSSLESS', { from: 3, failed: 'r0' });
        expect(opened.descriptor.attempt).toBe(3);
        expect(asked[0]?.searchParams.get('failed')).toBe('r0');
    });

    test('openAlternate asks for another source and returns null when it fails', async () => {
        const { asked } = serve([play(1), play(2)], [new Response('ok'), new Response(null, { status: 502 })]);
        const opened = await openListen(ID, 'LOSSLESS');
        expect(await openAlternate(opened.descriptor, undefined)).toBeNull();
        expect(asked[1]?.searchParams.get('failed')).toBe('r1');
    });
});
