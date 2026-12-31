import { afterEach, describe, expect, test, vi } from 'vitest';
import type { Track } from '@/engine/types';
import { NoSourceError } from '@/engine/api/errors';
import { blockTrack, clearAllBlocked } from '@/engine/storage/content-blocking';
import {
    cosine,
    describeTrack,
    findRematch,
    LOCAL_AI_MODEL,
    LOCAL_AI_TIMEOUT_MS,
    LOCAL_AI_URL,
    localSimilarity,
    pickRematch,
    REMATCH_SEARCH_LIMIT,
    shouldRematch,
} from './rematch';

const track = (id: string, overrides: Partial<Track> = {}): Track => ({
    kind: 'track',
    id,
    title: `Track ${id}`,
    version: null,
    duration: 120,
    explicit: false,
    isrc: null,
    artist: { id: 'a', name: 'Artist' },
    artists: [{ id: 'a', name: 'Artist' }],
    album: { id: 'al', title: 'Album', cover: null, releaseDate: null, label: null, copyright: null },
    trackNumber: 1,
    discNumber: 1,
    unavailable: false,
    audioQuality: 'LOSSLESS',
    recordingId: null,
    copyrights: [],
    source: { type: 'catalog' },
    ...overrides,
});

const artist = (id: string, name: string) => ({ id, name });

const make = (id: string, overrides: Partial<Track> = {}): Track =>
    track(id, {
        title: 'Song A',
        artist: artist('artist-a', 'Artist A'),
        artists: [artist('artist-a', 'Artist A')],
        duration: 180,
        ...overrides,
    });

const response = (data: unknown, ok = true): Response => ({ ok, json: async () => data }) as unknown as Response;

afterEach(() => {
    vi.unstubAllGlobals();
    clearAllBlocked();
});

describe('describeTrack', () => {
    test('includes version when present', () => {
        expect(describeTrack(track('t', { title: 'Song', version: 'Live', artist: artist('a', 'Artist') }))).toBe(
            'Song (Live) - Artist'
        );
    });

    test('omits version when absent', () => {
        expect(describeTrack(track('t', { title: 'Song', version: null, artist: artist('a', 'Artist') }))).toBe(
            'Song - Artist'
        );
    });
});

describe('cosine', () => {
    test('returns 1 for identical vectors and -1 for opposite vectors', () => {
        expect(cosine([1, 0], [1, 0])).toBe(1);
        expect(cosine([1, 0], [-1, 0])).toBe(-1);
    });

    test('returns 0 for orthogonal, mismatched-length, or zero vectors', () => {
        expect(cosine([1, 0], [0, 1])).toBe(0);
        expect(cosine([1, 0], [1, 0, 0])).toBe(0);
        expect(cosine([0, 0], [1, 0])).toBe(0);
        expect(cosine([], [])).toBe(0);
    });
});

describe('pickRematch', () => {
    test('picks an exact title and artist match over a different song', () => {
        const target = make('target');
        const exact = make('c1');
        const different = make('c2', { title: 'Wrong Song' });

        expect(pickRematch(target, [different, exact])).toBe(exact);
    });

    test('ignores candidates with the same id or unavailable candidates', () => {
        const target = make('target');
        const sameId = make('target');
        const unavailable = make('u1', { unavailable: true });
        const valid = make('c1');

        expect(pickRematch(target, [sameId, unavailable, valid])).toBe(valid);
        expect(pickRematch(target, [sameId, unavailable])).toBeNull();
    });

    test('rejects candidates below the threshold', () => {
        const target = make('target');
        const differentArtist = make('c1', {
            artist: artist('artist-b', 'Artist B'),
            artists: [artist('artist-b', 'Artist B')],
        });
        const wrongTitle = make('c2', { title: 'Wrong Song' });

        expect(pickRematch(target, [differentArtist])).toBeNull();
        expect(pickRematch(target, [wrongTitle])).toBeNull();
    });

    test('prefers an ISRC match over other candidates', () => {
        const target = make('target', { isrc: 'US-ABC-123' });
        const isrcMatch = make('c1', { title: 'Different Song', isrc: 'us-abc-123' });
        const exact = make('c2');

        expect(pickRematch(target, [exact, isrcMatch])).toBe(isrcMatch);
    });

    test('breaks score ties by similarity', () => {
        const target = make('target');
        const first = make('c1');
        const second = make('c2');

        expect(pickRematch(target, [first, second], [0.2, 0.9])).toBe(second);
        expect(pickRematch(target, [first, second], [0.9, 0.2])).toBe(first);
    });

    test('keeps original order for score ties when similarity is null', () => {
        const target = make('target');
        const first = make('c1');
        const second = make('c2');

        expect(pickRematch(target, [first, second], null)).toBe(first);
    });
});

describe('pickRematch identity eligibility', () => {
    const other = (id: string, overrides: Partial<Track> = {}): Track =>
        make(id, {
            artist: artist('artist-b', 'Artist B'),
            artists: [artist('artist-b', 'Artist B')],
            ...overrides,
        });

    test('rejects an explicit same-title same-duration candidate from another artist', () => {
        const target = make('target', { explicit: true });
        const impostor = other('c1', { explicit: true });

        expect(pickRematch(target, [impostor])).toBeNull();
    });

    test('accepts an explicit same-title candidate from the same artist', () => {
        const target = make('target', { explicit: true });
        const match = make('c1', { explicit: true });

        expect(pickRematch(target, [match])).toBe(match);
    });

    test('accepts a normalized identical ISRC from another artist', () => {
        const target = make('target', { explicit: true, isrc: ' US-ABC-123 ' });
        const match = other('c1', { explicit: true, isrc: 'us-abc-123' });

        expect(pickRematch(target, [match])).toBe(match);
    });

    test('accepts a candidate crediting the target artist alongside another artist', () => {
        const target = make('target', { explicit: true });
        const featured = other('c1', {
            explicit: true,
            artists: [artist('artist-b', 'Artist B'), artist('artist-a', 'Artist A')],
        });

        expect(pickRematch(target, [featured])).toBe(featured);
    });

    test('ignores empty cleaned artist names when the ISRC differs', () => {
        const target = make('target', {
            artist: artist('artist-a', '!!!'),
            artists: [artist('artist-a', '!!!')],
            isrc: 'US-ABC-123',
        });
        const sameEmpty = make('c1', {
            artist: artist('artist-b', '???'),
            artists: [artist('artist-b', '???')],
            isrc: 'US-ABC-999',
        });
        const isrcMatch = make('c2', {
            artist: artist('artist-c', 'Other'),
            artists: [artist('artist-c', 'Other')],
            isrc: 'us-abc-123',
        });

        expect(pickRematch(target, [sameEmpty])).toBeNull();
        expect(pickRematch(target, [sameEmpty, isrcMatch])).toBe(isrcMatch);
    });

    test('rejects another artist even when the title matches but the edition differs', () => {
        const target = make('target', { explicit: true });
        const instrumental = other('c1', { explicit: true, version: 'Instrumental' });

        expect(pickRematch(target, [instrumental])).toBeNull();
    });

    test('rejects a blocked explicit candidate from another artist', () => {
        const target = make('target', { explicit: true });
        const impostor = other('c1', { explicit: true });
        blockTrack(impostor);

        expect(pickRematch(target, [impostor])).toBeNull();
    });

    test('rejects a longer artist name that contains the target artist when the ISRC differs or is absent', () => {
        const target = make('target', {
            artist: artist('artist-abba', 'ABBA'),
            artists: [artist('artist-abba', 'ABBA')],
            isrc: 'US-ABC-123',
        });
        const withoutIsrc = make('c1', {
            artist: artist('artist-tribute', 'ABBA Tribute'),
            artists: [artist('artist-tribute', 'ABBA Tribute')],
        });
        const differentIsrc = make('c2', {
            artist: artist('artist-tribute', 'ABBA Tribute'),
            artists: [artist('artist-tribute', 'ABBA Tribute')],
            isrc: 'US-ABC-999',
        });

        expect(pickRematch(target, [withoutIsrc])).toBeNull();
        expect(pickRematch(target, [differentIsrc])).toBeNull();
    });

    test('rejects a shorter artist name contained in the target artist when the ISRC differs or is absent', () => {
        const target = make('target', {
            artist: artist('artist-adeleroberts', 'Adele Roberts'),
            artists: [artist('artist-adeleroberts', 'Adele Roberts')],
            isrc: 'US-ABC-123',
        });
        const withoutIsrc = make('c1', {
            artist: artist('artist-adele', 'Adele'),
            artists: [artist('artist-adele', 'Adele')],
        });
        const differentIsrc = make('c2', {
            artist: artist('artist-adele', 'Adele'),
            artists: [artist('artist-adele', 'Adele')],
            isrc: 'US-ABC-999',
        });

        expect(pickRematch(target, [withoutIsrc])).toBeNull();
        expect(pickRematch(target, [differentIsrc])).toBeNull();
    });

    test('accepts an exact normalized artist name', () => {
        const target = make('target', {
            artist: artist('artist-beyonce', 'Beyoncé'),
            artists: [artist('artist-beyonce', 'Beyoncé')],
        });
        const match = make('c1', {
            artist: artist('artist-beyonce', 'BEYONCE!'),
            artists: [artist('artist-beyonce', 'BEYONCE!')],
        });

        expect(pickRematch(target, [match])).toBe(match);
    });

    test('accepts a longer-named candidate when the normalized ISRC matches', () => {
        const target = make('target', {
            artist: artist('artist-abba', 'ABBA'),
            artists: [artist('artist-abba', 'ABBA')],
            isrc: 'US-ABC-123',
        });
        const match = make('c1', {
            artist: artist('artist-tribute', 'ABBA Tribute'),
            artists: [artist('artist-tribute', 'ABBA Tribute')],
            isrc: ' us-abc-123 ',
        });

        expect(pickRematch(target, [match])).toBe(match);
    });
});

describe('pickRematch editions and blocking', () => {
    test('rejects a candidate whose separate version marks another edition', () => {
        const target = make('target');
        const instrumental = make('c1', { version: 'Instrumental' });

        expect(pickRematch(target, [instrumental])).toBeNull();
    });

    test('keeps a candidate with the matching separate version', () => {
        const target = make('target', { version: 'Live' });
        const live = make('c1', { version: 'Live' });

        expect(pickRematch(target, [live])).toBe(live);
    });

    test('rejects a studio candidate for a versioned target', () => {
        const target = make('target', { version: 'Live' });
        const studio = make('c1');
        const live = make('c2', { version: 'Live' });

        expect(pickRematch(target, [studio])).toBeNull();
        expect(pickRematch(target, [studio, live])).toBe(live);
    });

    test('accepts a matching edition expressed in the title instead of version', () => {
        const target = make('target', { version: 'Live' });
        const titled = make('c1', { title: 'Song A (Live)' });

        expect(pickRematch(target, [titled])).toBe(titled);
    });

    test('rejects an incompatible edition even when the ISRC matches', () => {
        const target = make('target', { isrc: 'US-ABC-123' });
        const instrumental = make('c1', { version: 'Instrumental', isrc: 'us-abc-123' });

        expect(pickRematch(target, [instrumental])).toBeNull();
    });

    test('skips blocked tracks and blocked album metadata before ranking', () => {
        const target = make('target');
        const blockedTrack = make('c1');
        const blockedAlbum = make('c2', {
            album: {
                id: 'blocked-album',
                title: 'Album',
                cover: null,
                releaseDate: null,
                label: 'Global Records',
                copyright: null,
            },
        });
        const allowed = make('c3');
        blockTrack(blockedTrack);

        expect(pickRematch(target, [blockedTrack, blockedAlbum, allowed])).toBe(allowed);
        expect(pickRematch(target, [blockedTrack, blockedAlbum])).toBeNull();
    });
});

describe('localSimilarity', () => {
    test('posts the local embedding request and returns cosine scores', async () => {
        const fetchMock = vi.fn().mockResolvedValue(
            response({
                embeddings: [
                    [1, 0],
                    [1, 0],
                    [0, 1],
                ],
            })
        );
        vi.stubGlobal('fetch', fetchMock);

        const scores = await localSimilarity('query', ['first', 'second']);

        expect(scores).toEqual([1, 0]);
        expect(fetchMock).toHaveBeenCalledTimes(1);
        const call = fetchMock.mock.calls[0];
        expect(call?.[0]).toBe(LOCAL_AI_URL);
        const init = call?.[1] as RequestInit | undefined;
        expect(init?.method).toBe('POST');
        expect(init?.headers).toEqual({ 'Content-Type': 'application/json' });
        expect(JSON.parse(String(init?.body))).toEqual({
            model: LOCAL_AI_MODEL,
            input: ['query', 'first', 'second'],
        });
    });

    test('returns null for a non-ok response', async () => {
        vi.stubGlobal('fetch', vi.fn().mockResolvedValue(response({ embeddings: [] }, false)));

        await expect(localSimilarity('query', ['first'])).resolves.toBeNull();
    });

    test('returns null for a wrong response shape', async () => {
        vi.stubGlobal('fetch', vi.fn().mockResolvedValue(response({ embeddings: [[1, 0]] })));

        await expect(localSimilarity('query', ['first'])).resolves.toBeNull();
    });

    test('returns null when fetch rejects', async () => {
        vi.stubGlobal('fetch', vi.fn().mockRejectedValue(new Error('network down')));

        await expect(localSimilarity('query', ['first'])).resolves.toBeNull();
    });

    test('returns null on timeout', async () => {
        vi.useFakeTimers();
        try {
            const fetchMock = vi.fn(
                (_url: string, init?: RequestInit) =>
                    new Promise<Response>((_, reject) => {
                        init?.signal?.addEventListener('abort', () => reject(new Error('aborted')));
                    })
            );
            vi.stubGlobal('fetch', fetchMock);

            const pending = localSimilarity('query', ['first']);
            await vi.advanceTimersByTimeAsync(LOCAL_AI_TIMEOUT_MS);
            await expect(pending).resolves.toBeNull();
        } finally {
            vi.useRealTimers();
        }
    });
});

describe('findRematch', () => {
    test('returns the best match and passes the query and limit', async () => {
        const target = make('target');
        const exact = make('c1');
        const alt = make('c2', { duration: 174 });
        const search = vi.fn(async (_query: string, _options?: unknown) => [exact, alt]);
        const similarity = vi.fn(async () => [0.1, 0.9]);

        const result = await findRematch(target, { search, similarity });

        expect(result).toBe(exact);
        expect(search).toHaveBeenCalledTimes(1);
        expect(search.mock.calls[0]?.[0]).toBe('Song A Artist A');
        expect(search.mock.calls[0]?.[1]).toEqual({ limit: REMATCH_SEARCH_LIMIT, signal: undefined });
        expect(similarity).toHaveBeenCalledTimes(1);
    });

    test('returns null when search throws', async () => {
        const search = vi.fn(async () => {
            throw new Error('search failed');
        });

        await expect(findRematch(make('target'), { search })).resolves.toBeNull();
    });

    test('returns null without calling similarity when no candidate is viable', async () => {
        const target = make('target');
        const wrong = make('c1', { title: 'Wrong Song' });
        const search = vi.fn(async () => [wrong]);
        const similarity = vi.fn(async () => [1]);

        await expect(findRematch(target, { search, similarity })).resolves.toBeNull();
        expect(similarity).not.toHaveBeenCalled();
    });

    test('does not call similarity for a single viable candidate', async () => {
        const target = make('target');
        const exact = make('c1');
        const wrong = make('c2', { title: 'Wrong Song' });
        const search = vi.fn(async () => [exact, wrong]);
        const similarity = vi.fn(async () => [1]);

        await expect(findRematch(target, { search, similarity })).resolves.toBe(exact);
        expect(similarity).not.toHaveBeenCalled();
    });

    test('still returns the score winner when similarity rejects', async () => {
        const target = make('target');
        const exact = make('c1');
        const alt = make('c2', { duration: 174 });
        const search = vi.fn(async () => [alt, exact]);
        const similarity = vi.fn(async () => {
            throw new Error('ollama down');
        });

        await expect(findRematch(target, { search, similarity })).resolves.toBe(exact);
        expect(similarity).toHaveBeenCalledTimes(1);
    });

    test('filters blocked candidates before viability and similarity', async () => {
        const target = make('target');
        const blocked = make('c1');
        const allowed = make('c2');
        blockTrack(blocked);
        const search = vi.fn(async () => [blocked, allowed]);
        const similarity = vi.fn(async () => [0.9, 0.1]);

        await expect(findRematch(target, { search, similarity })).resolves.toBe(allowed);
        expect(similarity).not.toHaveBeenCalled();
    });

    test('returns null when the only viable candidate is blocked', async () => {
        const target = make('target');
        const blocked = make('c1');
        blockTrack(blocked);

        await expect(findRematch(target, { search: async () => [blocked] })).resolves.toBeNull();
    });

    test('returns null without similarity when the only matching candidate is another edition', async () => {
        const target = make('target');
        const instrumental = make('c1', { version: 'Instrumental' });
        const similarity = vi.fn(async () => [1]);

        await expect(findRematch(target, { search: async () => [instrumental], similarity })).resolves.toBeNull();
        expect(similarity).not.toHaveBeenCalled();
    });

    test('returns null without similarity for an explicit candidate from another artist', async () => {
        const target = make('target', { explicit: true });
        const impostor = make('c1', {
            explicit: true,
            artist: artist('artist-b', 'Artist B'),
            artists: [artist('artist-b', 'Artist B')],
        });
        const similarity = vi.fn(async () => [1]);

        await expect(findRematch(target, { search: async () => [impostor], similarity })).resolves.toBeNull();
        expect(similarity).not.toHaveBeenCalled();
    });

    test('returns an explicit candidate from the same artist', async () => {
        const target = make('target', { explicit: true });
        const match = make('c1', { explicit: true });
        const similarity = vi.fn(async () => [1]);

        await expect(findRematch(target, { search: async () => [match], similarity })).resolves.toBe(match);
        expect(similarity).not.toHaveBeenCalled();
    });

    test('returns a candidate from another artist when the normalized ISRC matches', async () => {
        const target = make('target', { explicit: true, isrc: ' US-ABC-123 ' });
        const match = make('c1', {
            explicit: true,
            title: 'Different Song',
            isrc: 'us-abc-123',
            artist: artist('artist-b', 'Artist B'),
            artists: [artist('artist-b', 'Artist B')],
        });
        const similarity = vi.fn(async () => [1]);

        await expect(findRematch(target, { search: async () => [match], similarity })).resolves.toBe(match);
        expect(similarity).not.toHaveBeenCalled();
    });

    test('rejects a longer artist name that contains the target artist', async () => {
        const target = make('target', {
            artist: artist('artist-abba', 'ABBA'),
            artists: [artist('artist-abba', 'ABBA')],
        });
        const tribute = make('c1', {
            artist: artist('artist-tribute', 'ABBA Tribute'),
            artists: [artist('artist-tribute', 'ABBA Tribute')],
        });
        const similarity = vi.fn(async () => [1]);

        await expect(findRematch(target, { search: async () => [tribute], similarity })).resolves.toBeNull();
        expect(similarity).not.toHaveBeenCalled();
    });

    test('rejects a shorter artist name contained in the target artist', async () => {
        const target = make('target', {
            artist: artist('artist-adeleroberts', 'Adele Roberts'),
            artists: [artist('artist-adeleroberts', 'Adele Roberts')],
        });
        const adele = make('c1', {
            artist: artist('artist-adele', 'Adele'),
            artists: [artist('artist-adele', 'Adele')],
        });
        const similarity = vi.fn(async () => [1]);

        await expect(findRematch(target, { search: async () => [adele], similarity })).resolves.toBeNull();
        expect(similarity).not.toHaveBeenCalled();
    });

    test('returns an exact normalized artist name match', async () => {
        const target = make('target', {
            artist: artist('artist-beyonce', 'Beyoncé'),
            artists: [artist('artist-beyonce', 'Beyoncé')],
        });
        const match = make('c1', {
            artist: artist('artist-beyonce', 'BEYONCE!'),
            artists: [artist('artist-beyonce', 'BEYONCE!')],
        });
        const similarity = vi.fn(async () => [1]);

        await expect(findRematch(target, { search: async () => [match], similarity })).resolves.toBe(match);
        expect(similarity).not.toHaveBeenCalled();
    });

    test('returns a multi-credit candidate crediting the target artist', async () => {
        const target = make('target', { explicit: true });
        const featured = make('c1', {
            explicit: true,
            artist: artist('artist-b', 'Artist B'),
            artists: [artist('artist-b', 'Artist B'), artist('artist-a', 'Artist A')],
        });
        const similarity = vi.fn(async () => [1]);

        await expect(findRematch(target, { search: async () => [featured], similarity })).resolves.toBe(featured);
        expect(similarity).not.toHaveBeenCalled();
    });

    test('excludes a blocked explicit candidate from another artist before viability', async () => {
        const target = make('target', { explicit: true });
        const impostor = make('c1', {
            explicit: true,
            artist: artist('artist-b', 'Artist B'),
            artists: [artist('artist-b', 'Artist B')],
        });
        blockTrack(impostor);
        const similarity = vi.fn(async () => [1]);

        await expect(findRematch(target, { search: async () => [impostor], similarity })).resolves.toBeNull();
        expect(similarity).not.toHaveBeenCalled();
    });
});

describe('shouldRematch', () => {
    const trackId = 'track-1';

    test('is true for a new NoSourceError when enabled', () => {
        expect(shouldRematch(new NoSourceError(), null, true, new Set(), trackId)).toBe(true);
    });

    test('is false when disabled', () => {
        expect(shouldRematch(new NoSourceError(), null, false, new Set(), trackId)).toBe(false);
    });

    test('is false for a non-missing NoSourceError', () => {
        expect(shouldRematch(new NoSourceError('Play failed: 500'), null, true, new Set(), trackId)).toBe(false);
    });

    test('is false for a 429 NoSourceError', () => {
        expect(shouldRematch(new NoSourceError('Play failed: 429'), null, true, new Set(), trackId)).toBe(false);
    });

    test('is false when the session is rejected', () => {
        expect(shouldRematch(new NoSourceError(), 'rejected', true, new Set(), trackId)).toBe(false);
    });

    test('is false when already tried', () => {
        expect(shouldRematch(new NoSourceError(), null, true, new Set([trackId]), trackId)).toBe(false);
    });
});
