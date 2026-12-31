import { NoSourceError } from '@/engine/api/errors';
import { scoreTrackCandidate } from '@/engine/api/normalize';
import { searchTracks } from '@/engine/api/search';
import type { SessionProblem } from '@/engine/api/session';
import { isRateLimit } from '@/engine/api/source-choice';
import { shouldHideTrack } from '@/engine/storage/content-blocking';
import type { Track } from '@/engine/types';
import { cleanString } from '@/lib/text';
import { getTrackTitle } from '@/lib/track';
import { hasUnwantedVersion } from '@/lib/track-version';

export const REMATCH_MIN_SCORE = 140;
export const REMATCH_SEARCH_LIMIT = 10;
export const LOCAL_AI_URL = 'http://127.0.0.1:11434/api/embed';
export const LOCAL_AI_MODEL = 'qwen3-embedding:0.6b';
export const LOCAL_AI_TIMEOUT_MS = 2500;

export type Similarity = (query: string, candidates: string[], signal?: AbortSignal) => Promise<number[] | null>;

export const describeTrack = (track: Track): string =>
    `${track.title}${track.version ? ` (${track.version})` : ''} - ${track.artist.name}`;

export const cosine = (a: number[], b: number[]): number => {
    if (a.length !== b.length || a.length === 0) return 0;
    let dot = 0;
    let normA = 0;
    let normB = 0;
    for (let i = 0; i < a.length; i++) {
        const av = a[i] ?? 0;
        const bv = b[i] ?? 0;
        dot += av * bv;
        normA += av * av;
        normB += bv * bv;
    }
    if (normA === 0 || normB === 0) return 0;
    return dot / (Math.sqrt(normA) * Math.sqrt(normB));
};

export const localSimilarity: Similarity = async (
    query: string,
    candidates: string[],
    signal?: AbortSignal,
    fetchImpl: typeof fetch = fetch
): Promise<number[] | null> => {
    const controller = new AbortController();
    const onAbort = () => controller.abort();
    if (signal) {
        if (signal.aborted) controller.abort();
        else signal.addEventListener('abort', onAbort, { once: true });
    }
    const timer = setTimeout(() => controller.abort(), LOCAL_AI_TIMEOUT_MS);
    try {
        const response = await fetchImpl(LOCAL_AI_URL, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ model: LOCAL_AI_MODEL, input: [query, ...candidates] }),
            signal: controller.signal,
        });
        if (!response.ok) return null;
        const data: unknown = await response.json();
        const embeddings =
            typeof data === 'object' && data !== null && 'embeddings' in data
                ? (data as { embeddings?: unknown }).embeddings
                : undefined;
        if (!Array.isArray(embeddings) || embeddings.length !== candidates.length + 1) return null;
        const vectors: number[][] = [];
        for (const embedding of embeddings) {
            if (!Array.isArray(embedding)) return null;
            const vector: number[] = [];
            for (const value of embedding) {
                if (typeof value !== 'number' || !Number.isFinite(value)) return null;
                vector.push(value);
            }
            vectors.push(vector);
        }
        const queryEmbedding = vectors[0];
        if (!queryEmbedding) return null;
        const scores: number[] = [];
        for (let i = 1; i < vectors.length; i++) {
            const candidateEmbedding = vectors[i];
            if (!candidateEmbedding) return null;
            scores.push(cosine(queryEmbedding, candidateEmbedding));
        }
        return scores;
    } catch {
        return null;
    } finally {
        clearTimeout(timer);
        signal?.removeEventListener('abort', onAbort);
    }
};

const editionTitle = (track: Track): string => getTrackTitle(track, { fallback: track.title });

const sameEdition = (track: Track, candidate: Track): boolean => {
    const targetTitle = editionTitle(track);
    const candidateTitle = editionTitle(candidate);
    if (hasUnwantedVersion(candidateTitle, targetTitle) || hasUnwantedVersion(targetTitle, candidateTitle))
        return false;
    const targetVersion = (track.version ?? '').trim().toLowerCase();
    const candidateVersion = (candidate.version ?? '').trim().toLowerCase();
    if (targetVersion && candidateVersion) return targetVersion === candidateVersion;
    if (targetVersion) return candidateTitle.toLowerCase().includes(targetVersion);
    if (candidateVersion) return targetTitle.toLowerCase().includes(candidateVersion);
    return true;
};

const normalizedIsrc = (track: Track): string => (track.isrc || '').trim().toLowerCase();

const matchesArtist = (track: Track, candidate: Track): boolean => {
    const target = cleanString(track.artist.name);
    if (!target) return false;
    return candidate.artists.some((artist) => {
        const name = cleanString(artist.name);
        return !!name && (name === target || name.includes(target) || target.includes(name));
    });
};

const sameIdentity = (track: Track, candidate: Track): boolean => {
    const targetIsrc = normalizedIsrc(track);
    return (!!targetIsrc && targetIsrc === normalizedIsrc(candidate)) || matchesArtist(track, candidate);
};

const scoreCandidate = (track: Track, candidate: Track): number =>
    scoreTrackCandidate(
        { ...candidate, title: editionTitle(candidate) },
        {
            title: editionTitle(track),
            artist: track.artist.name,
            isrc: track.isrc,
            duration: track.duration,
            explicit: track.explicit,
        }
    );

export const pickRematch = (
    track: Track,
    candidates: readonly Track[],
    similarity: readonly number[] | null = null
): Track | null => {
    let best: { track: Track; score: number; similarity: number } | null = null;
    for (let i = 0; i < candidates.length; i++) {
        const candidate = candidates[i];
        if (!candidate || candidate.id === track.id || candidate.unavailable || shouldHideTrack(candidate)) continue;
        if (!sameEdition(track, candidate)) continue;
        if (!sameIdentity(track, candidate)) continue;
        const score = scoreCandidate(track, candidate);
        if (score < REMATCH_MIN_SCORE) continue;
        const similarityScore = similarity?.[i] ?? -1;
        if (!best || score > best.score || (score === best.score && similarityScore > best.similarity)) {
            best = { track: candidate, score, similarity: similarityScore };
        }
    }
    return best?.track ?? null;
};

export interface RematchDeps {
    search?: (query: string, options: { limit: number; signal?: AbortSignal }) => Promise<Track[]>;
    similarity?: Similarity;
    signal?: AbortSignal;
}

export const findRematch = async (track: Track, deps: RematchDeps = {}): Promise<Track | null> => {
    const query = `${track.title} ${track.artist.name}`.trim();
    const search =
        deps.search ??
        ((searchQuery: string, options: { limit: number; signal?: AbortSignal }) =>
            searchTracks(searchQuery, { limit: options.limit, signal: options.signal }));
    let candidates: Track[];
    try {
        candidates = await search(query, { limit: REMATCH_SEARCH_LIMIT, signal: deps.signal });
    } catch {
        return null;
    }
    candidates = candidates.filter((candidate) => !shouldHideTrack(candidate));
    let viable = 0;
    for (const candidate of candidates) {
        if (candidate.id === track.id || candidate.unavailable) continue;
        if (!sameEdition(track, candidate)) continue;
        if (!sameIdentity(track, candidate)) continue;
        if (scoreCandidate(track, candidate) >= REMATCH_MIN_SCORE) viable++;
    }
    if (viable === 0) return null;
    let similarity: number[] | null = null;
    if (viable > 1) {
        const similarityFn = deps.similarity ?? localSimilarity;
        try {
            similarity = await similarityFn(describeTrack(track), candidates.map(describeTrack), deps.signal);
        } catch {
            similarity = null;
        }
    }
    return pickRematch(track, candidates, similarity);
};

export const shouldRematch = (
    cause: unknown,
    session: SessionProblem | null,
    enabled: boolean,
    tried: ReadonlySet<string>,
    trackId: string
): boolean =>
    enabled &&
    session === null &&
    cause instanceof NoSourceError &&
    cause.missing &&
    !isRateLimit(cause) &&
    !tried.has(trackId);
