import { RECOMMENDED_SEED_LIMIT, submittedSeeds } from '@/engine/api/discover';
import type { Track } from '@/engine/types';
import { delay, isAbortError } from '@/lib/async';

const isNewFormatId = (id: string): boolean => id.startsWith('x:');
import { shuffle, type UserLibrary } from './personalize';

export const SONG_RETRIES = 2;
export const SONG_RETRY_GAP_MS = 1500;

export interface SongDeps {
    fetchTracks: (seeds: readonly Track[], options: { limit: number; skipCache: boolean }) => Promise<Track[]>;
    finish: (tracks: Track[]) => Track[];
    wait?: (ms: number, signal?: AbortSignal) => Promise<void>;
    busy?: () => boolean;
    random?: () => number;
    signal?: AbortSignal;
}

const abortReason = (signal: AbortSignal): unknown => signal.reason ?? new DOMException('Aborted', 'AbortError');

const throwIfAborted = (signal?: AbortSignal): void => {
    if (signal?.aborted) throw abortReason(signal);
};

export const freshNewFormatSeeds = (library: UserLibrary, used: ReadonlySet<string>, random = Math.random): Track[] => {
    const seen = new Set<string>();
    const pool = [...library.favoriteTracks, ...library.playlistTracks, ...library.history].filter((track) => {
        if (!isNewFormatId(track.id) || used.has(track.id) || seen.has(track.id)) return false;
        seen.add(track.id);
        return true;
    });
    return shuffle(pool, random).slice(0, 50);
};

const markSubmitted = (seeds: readonly Track[], used: Set<string>): void => {
    for (const seed of submittedSeeds(seeds, RECOMMENDED_SEED_LIMIT)) used.add(seed.id);
};

export const loadRecommendedSongs = async (
    library: UserLibrary,
    firstSeeds: readonly Track[],
    skipCache: boolean,
    deps: SongDeps
): Promise<Track[]> => {
    const { fetchTracks, finish, busy, random, signal } = deps;
    const wait = deps.wait ?? delay;

    const first = finish(await fetchTracks(firstSeeds, { limit: 20, skipCache }));
    if (first.length) return first;

    const used = new Set<string>();
    markSubmitted(firstSeeds, used);
    for (let attempt = 0; attempt < SONG_RETRIES; attempt++) {
        throwIfAborted(signal);
        if (busy?.()) return [];
        await wait(SONG_RETRY_GAP_MS, signal);
        throwIfAborted(signal);
        if (busy?.()) return [];

        const seeds = freshNewFormatSeeds(library, used, random);
        if (!seeds.length) return [];
        markSubmitted(seeds, used);

        try {
            const result = finish(await fetchTracks(seeds, { limit: 20, skipCache: true }));
            if (result.length) return result;
        } catch (error) {
            if (isAbortError(error) || signal?.aborted) throw error;
            return [];
        }
    }

    return [];
};
