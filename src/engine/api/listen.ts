import type { ListenDescriptor, Quality, Track } from '../types';
import { findRematch } from '../playback/rematch';
import { shouldHideTrack } from '../storage/content-blocking';
import { getSetting } from '../storage/settings';
import { SETTINGS } from '../storage/settings-schema';
import { matchCatalogTrack, withLabels } from './catalog';
import { ContentBlockedError, NoSourceError } from './errors';
import type { RequestOptions } from './http';
import { requestPlay, type ListenOptions } from './listen-source';
import { findOtherCopies } from './rematch';
import { activeSource, isRateLimit, suspendSource } from './source-choice';

export { fetchListen, requestPlay, reportPlay } from './listen-source';

const SNOWFLAKE = /^\d{17,20}$/;
const PREFIXED = /^(?:newapi|fallback2?|default|pooh|senl|x):[\w-]+$/;

const catalogId = (id: string, track?: Pick<Track, 'recordingId'> | null): string | null => {
    if (SNOWFLAKE.test(id)) return id;
    const linked = track?.recordingId;
    if (linked && SNOWFLAKE.test(linked)) return linked;
    const stripped = id.replace(/^(?:tracks|mono):(?:track:)?/, '');
    if (SNOWFLAKE.test(stripped)) return stripped;
    return PREFIXED.test(id) ? id : null;
};

export const resolveListenId = async (track: Track, options: RequestOptions = {}): Promise<string> => {
    const [checked = track] = await withLabels([track], options);
    if (shouldHideTrack(checked)) throw new ContentBlockedError();
    if (checked.source.type !== 'catalog') throw new NoSourceError();
    const direct = catalogId(checked.id, checked);
    if (direct) return direct;
    const match = await matchCatalogTrack(
        {
            title: checked.title,
            artist: checked.artist.name,
            isrc: checked.isrc,
            duration: checked.duration,
            explicit: checked.explicit,
        },
        options
    );
    if (!match) throw new NoSourceError();
    return catalogId(match.id, match) ?? match.id;
};

const otherCopies = new Map<string, string>();

const isMissing = (error: unknown): boolean => error instanceof NoSourceError && error.missing;

interface LocalAiCopyResult {
    descriptor: ListenDescriptor | null;
    missingId?: string;
}

const requestLocalAiCopy = async (
    track: Track,
    id: string,
    quality: Quality,
    options: ListenOptions
): Promise<LocalAiCopyResult> => {
    const candidate = await findRematch(track, options.signal ? { signal: options.signal } : {}).catch(() => null);
    options.signal?.throwIfAborted();
    if (!candidate) return { descriptor: null };
    const rematchId = catalogId(candidate.id, candidate) ?? candidate.id;
    if (rematchId === id) return { descriptor: null };
    try {
        const descriptor = await requestPlay(rematchId, quality, options);
        otherCopies.set(id, rematchId);
        return { descriptor };
    } catch (error) {
        if (!isMissing(error)) throw error;
        return { descriptor: null, missingId: rematchId };
    }
};

const requestOtherCopy = async (
    track: Track,
    id: string,
    quality: Quality,
    options: ListenOptions,
    skip?: string
): Promise<ListenDescriptor | null> => {
    const copies = await findOtherCopies(track, options.signal ? { signal: options.signal } : {}).catch(() => []);
    options.signal?.throwIfAborted();
    for (const copy of copies) {
        const otherId = catalogId(copy.id, copy) ?? copy.id;
        if (otherId === id || otherId === skip) continue;
        try {
            const descriptor = await requestPlay(otherId, quality, options);
            otherCopies.set(id, otherId);
            return descriptor;
        } catch (error) {
            if (!isMissing(error)) throw error;
        }
    }
    return null;
};

export const prepareListen = async (
    track: Track,
    quality: Quality,
    { attempt = 0, failed = null, signal }: ListenOptions = {}
): Promise<ListenDescriptor> => {
    const id = await resolveListenId(track, signal ? { signal } : {});
    const options = { attempt, ...(signal ? { signal } : {}) };
    const other = otherCopies.get(id);
    if (other) {
        try {
            return await requestPlay(other, quality, { ...options, failed });
        } catch (error) {
            if (isMissing(error)) otherCopies.delete(id);
            throw error;
        }
    }
    const only = activeSource(track.id);
    try {
        if (!only) return await requestPlay(id, quality, { ...options, failed });
        try {
            return await requestPlay(id, quality, { ...options, failed, only });
        } catch (error) {
            if (!(error instanceof NoSourceError) || isRateLimit(error)) throw error;
            suspendSource(track, only);
            return await requestPlay(id, quality, options);
        }
    } catch (error) {
        if (isMissing(error)) {
            let skip: string | undefined;
            if (getSetting(SETTINGS.localAiRematch)) {
                const local = await requestLocalAiCopy(track, id, quality, options);
                if (local.descriptor) return local.descriptor;
                skip = local.missingId;
            }
            const descriptor = await requestOtherCopy(track, id, quality, options, skip);
            if (descriptor) return descriptor;
        }
        throw error;
    }
};
