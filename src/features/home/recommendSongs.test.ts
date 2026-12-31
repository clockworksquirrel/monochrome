import { describe, expect, test, vi } from 'vitest';
import { ApiError } from '@/engine/api/errors';
import { normalizeTrack } from '@/engine/api/normalize';
import type { UserLibrary } from './personalize';
import { SONG_RETRIES, SONG_RETRY_GAP_MS, loadRecommendedSongs, type SongDeps } from './recommendSongs';

const track = (id: string, artist = `Artist ${id}`) =>
    normalizeTrack({
        trackId: id,
        title: id,
        releaseId: 'r',
        artists: [{ artistId: `artist-${id}`, name: artist }],
    });

const library = (overrides: Partial<UserLibrary> = {}): UserLibrary => ({
    playlistTracks: [],
    favoriteTracks: [],
    history: [],
    favoriteAlbumIds: new Set(),
    favoriteArtistIds: new Set(),
    ...overrides,
});

const finish: SongDeps['finish'] = (tracks) => tracks;

describe('loadRecommendedSongs', () => {
    test('returns a non-empty first attempt after one fetch', async () => {
        const result = track('x:result');
        const seeds = [track('x:seed')];
        const fetchTracks = vi.fn<SongDeps['fetchTracks']>(async () => [result]);
        const wait = vi.fn<NonNullable<SongDeps['wait']>>(async () => undefined);

        const songs = await loadRecommendedSongs(library(), seeds, false, {
            fetchTracks,
            finish,
            wait,
            random: () => 0.5,
        });

        expect(songs).toEqual([result]);
        expect(fetchTracks).toHaveBeenCalledTimes(1);
        expect(fetchTracks).toHaveBeenCalledWith(seeds, { limit: 20, skipCache: false });
        expect(wait).not.toHaveBeenCalled();
    });

    test('retries with fresh new-format seeds and skipCache when the first attempt is empty', async () => {
        const used = track('x:used', 'Used');
        const result = track('x:result', 'Result');
        const firstSeeds = [used, track('tracks:track:999', 'Legacy')];
        const lib = library({
            favoriteTracks: [used, track('tracks:track:111', 'Fav Legacy'), track('x:fav', 'Fav')],
            playlistTracks: [track('x:play', 'Play')],
            history: [track('x:hist', 'Hist'), track('tracks:track:222', 'Hist Legacy')],
        });
        const fetchTracks = vi.fn<SongDeps['fetchTracks']>(async () => []);
        fetchTracks.mockResolvedValueOnce([]).mockResolvedValueOnce([result]);
        const wait = vi.fn<NonNullable<SongDeps['wait']>>(async () => undefined);

        const songs = await loadRecommendedSongs(lib, firstSeeds, false, {
            fetchTracks,
            finish,
            wait,
            random: () => 0.5,
        });

        expect(songs).toEqual([result]);
        expect(fetchTracks).toHaveBeenCalledTimes(2);
        expect(fetchTracks.mock.calls[0]).toEqual([firstSeeds, { limit: 20, skipCache: false }]);
        const retrySeeds = fetchTracks.mock.calls[1]?.[0] ?? [];
        expect(retrySeeds.length).toBeGreaterThan(0);
        expect(retrySeeds.every((seed) => seed.id.startsWith('x:'))).toBe(true);
        expect(retrySeeds.some((seed) => seed.id === used.id || seed.id === firstSeeds[1]?.id)).toBe(false);
        expect(fetchTracks.mock.calls[1]?.[1]).toEqual({ limit: 20, skipCache: true });
        expect(wait).toHaveBeenCalledTimes(1);
        expect(wait.mock.calls[0]?.[0]).toBe(SONG_RETRY_GAP_MS);
    });

    test('stops after exactly three fetches when every attempt is empty', async () => {
        const fresh = Array.from({ length: 101 }, (_, index) => track(`x:fresh-${index}`));
        const fetchTracks = vi.fn<SongDeps['fetchTracks']>(async () => []);
        const wait = vi.fn<NonNullable<SongDeps['wait']>>(async () => undefined);

        const songs = await loadRecommendedSongs(library({ favoriteTracks: fresh }), [track('x:seed')], false, {
            fetchTracks,
            finish,
            wait,
            random: () => 0.5,
        });

        expect(SONG_RETRIES).toBe(2);
        expect(songs).toEqual([]);
        expect(fetchTracks).toHaveBeenCalledTimes(3);
        expect(wait).toHaveBeenCalledTimes(2);
    });

    test('stops retrying when no fresh new-format seeds remain', async () => {
        const lib = library({
            favoriteTracks: [track('tracks:track:123', 'Legacy'), track('x:used', 'Used')],
        });
        const fetchTracks = vi.fn<SongDeps['fetchTracks']>(async () => []);
        const wait = vi.fn<NonNullable<SongDeps['wait']>>(async () => undefined);

        const songs = await loadRecommendedSongs(lib, [track('x:used', 'Used')], false, {
            fetchTracks,
            finish,
            wait,
            random: () => 0.5,
        });

        expect(songs).toEqual([]);
        expect(fetchTracks).toHaveBeenCalledTimes(1);
        expect(wait).toHaveBeenCalledTimes(1);
    });

    test('does not retry while busy', async () => {
        const fetchTracks = vi.fn<SongDeps['fetchTracks']>(async () => []);
        const wait = vi.fn<NonNullable<SongDeps['wait']>>(async () => undefined);
        const busy = vi.fn(() => true);

        const songs = await loadRecommendedSongs(
            library({ favoriteTracks: [track('x:fresh')] }),
            [track('x:seed')],
            false,
            {
                fetchTracks,
                finish,
                wait,
                busy,
                random: () => 0.5,
            }
        );

        expect(songs).toEqual([]);
        expect(fetchTracks).toHaveBeenCalledTimes(1);
        expect(wait).not.toHaveBeenCalled();
        expect(busy).toHaveBeenCalledTimes(1);
    });

    test('stops without selecting seeds or fetching when busy becomes true during the retry wait', async () => {
        const fetchTracks = vi.fn<SongDeps['fetchTracks']>(async () => []);
        const wait = vi.fn<NonNullable<SongDeps['wait']>>(async () => undefined);
        const busy = vi.fn<() => boolean>().mockReturnValueOnce(false).mockReturnValueOnce(true);
        const random = vi.fn(() => 0.5);

        const songs = await loadRecommendedSongs(
            library({ favoriteTracks: [track('x:fresh-1'), track('x:fresh-2')] }),
            [track('x:seed')],
            false,
            {
                fetchTracks,
                finish,
                wait,
                busy,
                random,
            }
        );

        expect(songs).toEqual([]);
        expect(fetchTracks).toHaveBeenCalledTimes(1);
        expect(wait).toHaveBeenCalledTimes(1);
        expect(busy).toHaveBeenCalledTimes(2);
        expect(random).not.toHaveBeenCalled();
    });

    test('retries normally when busy stays clear through the retry wait', async () => {
        const result = track('x:result');
        const fetchTracks = vi.fn<SongDeps['fetchTracks']>(async () => []);
        fetchTracks.mockResolvedValueOnce([]).mockResolvedValueOnce([result]);
        const wait = vi.fn<NonNullable<SongDeps['wait']>>(async () => undefined);
        const busy = vi.fn(() => false);

        const songs = await loadRecommendedSongs(
            library({ favoriteTracks: [track('x:fresh')] }),
            [track('x:seed')],
            false,
            {
                fetchTracks,
                finish,
                wait,
                busy,
                random: () => 0.5,
            }
        );

        expect(songs).toEqual([result]);
        expect(fetchTracks).toHaveBeenCalledTimes(2);
        expect(wait).toHaveBeenCalledTimes(1);
        expect(busy).toHaveBeenCalledTimes(2);
    });

    test('stops and returns empty when a retry gets a 429 ApiError', async () => {
        const fetchTracks = vi.fn<SongDeps['fetchTracks']>(async () => []);
        fetchTracks
            .mockResolvedValueOnce([])
            .mockRejectedValueOnce(new ApiError('Too Many Requests', 429, 'https://api.jukebox.work/v2/discover/radio'))
            .mockResolvedValueOnce([track('x:later')]);
        const wait = vi.fn<NonNullable<SongDeps['wait']>>(async () => undefined);

        const songs = await loadRecommendedSongs(
            library({ favoriteTracks: [track('x:fresh')] }),
            [track('x:seed')],
            false,
            {
                fetchTracks,
                finish,
                wait,
                random: () => 0.5,
            }
        );

        expect(songs).toEqual([]);
        expect(fetchTracks).toHaveBeenCalledTimes(2);
        expect(wait).toHaveBeenCalledTimes(1);
    });

    test('propagates an error from the first attempt', async () => {
        const failure = new Error('boom');
        const fetchTracks = vi.fn<SongDeps['fetchTracks']>(async () => {
            throw failure;
        });
        const wait = vi.fn<NonNullable<SongDeps['wait']>>(async () => undefined);

        await expect(
            loadRecommendedSongs(library(), [track('x:seed')], false, {
                fetchTracks,
                finish,
                wait,
                random: () => 0.5,
            })
        ).rejects.toBe(failure);

        expect(fetchTracks).toHaveBeenCalledTimes(1);
        expect(wait).not.toHaveBeenCalled();
    });

    test('rejects with AbortError when aborted during the injected wait', async () => {
        const controller = new AbortController();
        const aborted = new DOMException('Aborted', 'AbortError');
        const fetchTracks = vi.fn<SongDeps['fetchTracks']>(async () => []);
        const wait = vi.fn<NonNullable<SongDeps['wait']>>(async (ms, signal) => {
            expect(ms).toBe(SONG_RETRY_GAP_MS);
            expect(signal).toBe(controller.signal);
            controller.abort(aborted);
            throw signal?.reason ?? new DOMException('Aborted', 'AbortError');
        });

        await expect(
            loadRecommendedSongs(library({ favoriteTracks: [track('x:fresh')] }), [track('x:seed')], false, {
                fetchTracks,
                finish,
                wait,
                random: () => 0.5,
                signal: controller.signal,
            })
        ).rejects.toBe(aborted);

        expect(fetchTracks).toHaveBeenCalledTimes(1);
        expect(wait).toHaveBeenCalledTimes(1);
        expect(wait.mock.calls[0]?.[0]).toBe(SONG_RETRY_GAP_MS);
    });

    test('leaves initial seeds beyond the submitted six eligible for the retry', async () => {
        const initial = Array.from({ length: 8 }, (_, index) => track(`x:first-${index}`, `Artist first-${index}`));
        const result = track('x:result', 'Result');
        const fetchTracks = vi.fn<SongDeps['fetchTracks']>(async () => []);
        fetchTracks.mockResolvedValueOnce([]).mockResolvedValueOnce([result]);
        const wait = vi.fn<NonNullable<SongDeps['wait']>>(async () => undefined);

        const songs = await loadRecommendedSongs(library({ favoriteTracks: initial }), initial, false, {
            fetchTracks,
            finish,
            wait,
            random: () => 0.999,
        });

        expect(songs).toEqual([result]);
        expect(fetchTracks).toHaveBeenCalledTimes(2);
        const retrySeeds = fetchTracks.mock.calls[1]?.[0] ?? [];
        expect(retrySeeds.map((seed) => seed.id)).toEqual(['x:first-6', 'x:first-7']);
    });

    test('leaves retry seeds beyond the submitted six for the next retry', async () => {
        const fresh = Array.from({ length: 8 }, (_, index) => track(`x:fresh-${index}`, `Artist fresh-${index}`));
        const fetchTracks = vi.fn<SongDeps['fetchTracks']>(async () => []);
        const wait = vi.fn<NonNullable<SongDeps['wait']>>(async () => undefined);

        const songs = await loadRecommendedSongs(library({ favoriteTracks: fresh }), [track('x:seed')], false, {
            fetchTracks,
            finish,
            wait,
            random: () => 0.999,
        });

        expect(songs).toEqual([]);
        expect(fetchTracks).toHaveBeenCalledTimes(3);
        const firstRetry = fetchTracks.mock.calls[1]?.[0] ?? [];
        const secondRetry = fetchTracks.mock.calls[2]?.[0] ?? [];
        expect(firstRetry.map((seed) => seed.id)).toEqual(fresh.map((seed) => seed.id));
        expect(secondRetry.map((seed) => seed.id)).toEqual(['x:fresh-6', 'x:fresh-7']);
        expect(wait).toHaveBeenCalledTimes(2);
    });
});
