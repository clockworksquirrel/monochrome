import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import { NoSourceError } from '@/engine/api/errors';
import { setSetting } from '@/engine/storage/settings';
import { SETTINGS } from '@/engine/storage/settings-schema';
import type { Track } from '@/engine/types';
import { i18n } from '@/i18n';
import { PlayerCore } from './core';
import { Player } from './player';
import { findRematch } from './rematch';
import { resolveStream, waitForCanPlay, type StreamInfo } from './stream';

vi.mock('./stream', async (original) => ({
    ...(await original<typeof import('./stream')>()),
    resolveStream: vi.fn(),
    loadElement: vi.fn(),
    waitForCanPlay: vi.fn(),
}));
vi.mock('./rematch', async (original) => ({
    ...(await original<typeof import('./rematch')>()),
    findRematch: vi.fn(),
}));

const track = (id: string): Track => ({
    kind: 'track',
    id,
    title: id,
    version: null,
    duration: 100,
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
});

const stream = (id: string): StreamInfo => ({
    url: `https://example.com/${id}`,
    sourceUrl: '',
    listenId: id,
    source: 'auto',
    rid: null,
    attempt: 0,
    quality: null,
    crossfadable: true,
    probe: null,
    preloader: null,
});

const busy = () => new NoSourceError('Play failed: 429');

const prepareCore = (core: PlayerCore): void => {
    core.safePlay = async () => true;
    core.refreshServedQuality = () => undefined;
    core.preloader.request = () => undefined;
};

describe('recovery invalidation and busy retry', () => {
    let core: PlayerCore;

    beforeEach(() => {
        vi.useFakeTimers();
        vi.spyOn(Math, 'random').mockReturnValue(0);
        vi.mocked(resolveStream).mockReset();
        vi.mocked(findRematch).mockReset();
        vi.mocked(waitForCanPlay).mockReset();
        core = new PlayerCore();
        prepareCore(core);
        core.queue.set([track('a')], 0);
    });

    afterEach(() => {
        vi.useRealTimers();
        vi.restoreAllMocks();
        setSetting(SETTINGS.localAiRematch, false);
        localStorage.clear();
    });

    test('fires the scheduled busy retry and clears the budget after success', async () => {
        vi.mocked(resolveStream).mockRejectedValueOnce(busy()).mockResolvedValueOnce(stream('a'));
        await core.playFromQueue(0);
        expect(core.loading).toBe(false);
        expect(core.busyRetry).toEqual({ id: 'a', count: 1, at: expect.any(Number) });
        expect(resolveStream).toHaveBeenCalledTimes(1);

        await vi.advanceTimersByTimeAsync(4000);
        expect(resolveStream).toHaveBeenCalledTimes(2);
        expect(core.error).toBeNull();
        expect(core.busyRetry).toBeNull();
    });

    test('stops after one busy retry and gives up on the second 429', async () => {
        vi.mocked(resolveStream).mockRejectedValue(busy());
        const unavailable = vi.fn();
        core.events.on('unavailable', unavailable);

        await core.playFromQueue(0);
        await vi.advanceTimersByTimeAsync(4000);
        expect(resolveStream).toHaveBeenCalledTimes(2);
        expect(unavailable).toHaveBeenCalledTimes(1);
        expect(core.error).toBe(i18n.t('engine.playback.serverBusyGiveUp'));

        await vi.advanceTimersByTimeAsync(120_000);
        expect(resolveStream).toHaveBeenCalledTimes(2);
    });

    test('gives a new playback attempt a fresh busy retry', async () => {
        vi.mocked(resolveStream).mockRejectedValue(busy());
        await core.playFromQueue(0);
        await vi.advanceTimersByTimeAsync(4000);
        expect(resolveStream).toHaveBeenCalledTimes(2);

        vi.mocked(resolveStream).mockRejectedValueOnce(busy()).mockResolvedValueOnce(stream('a'));
        await core.playFromQueue(0);
        expect(resolveStream).toHaveBeenCalledTimes(3);
        await vi.advanceTimersByTimeAsync(4000);
        expect(resolveStream).toHaveBeenCalledTimes(4);
        expect(core.error).toBeNull();
    });

    test('invalidateRecovery cancels a pending busy retry', async () => {
        vi.mocked(resolveStream).mockRejectedValueOnce(busy()).mockResolvedValue(stream('a'));
        await core.playFromQueue(0);
        core.invalidateRecovery();

        await vi.advanceTimersByTimeAsync(4000);
        expect(resolveStream).toHaveBeenCalledTimes(1);
    });

    test('keeps the start position when paused while waiting for the stream', async () => {
        let finishWait!: (ready: boolean) => void;
        const waiting = new Promise<boolean>((done) => {
            finishWait = done;
        });
        vi.mocked(resolveStream).mockResolvedValue({ ...stream('a'), listenId: null });
        vi.mocked(waitForCanPlay).mockReturnValue(waiting);

        const playing = core.playFromQueue(30);
        await Promise.resolve();
        await Promise.resolve();
        core.invalidateRecovery();
        finishWait(true);
        await playing;

        expect(core.active.currentTime).toBe(30);
        expect(core.loading).toBe(false);
    });

    test('does not seek the new track when a cancelled load finishes after a track switch', async () => {
        let finishWait!: (ready: boolean) => void;
        const waiting = new Promise<boolean>((done) => {
            finishWait = done;
        });
        vi.mocked(resolveStream).mockResolvedValue({ ...stream('a'), listenId: null });
        vi.mocked(waitForCanPlay).mockImplementationOnce(() => waiting).mockResolvedValue(true);
        core.queue.set([track('a'), track('b')], 0);

        const playingA = core.playFromQueue(30);
        await Promise.resolve();
        await Promise.resolve();
        core.queue.index = 1;
        await core.playFromQueue(0);
        finishWait(true);
        await playingA;

        expect(core.active.currentTime).toBe(0);
    });

    test('pause cancels a pending rematch and frees the track for a later attempt', async () => {
        setSetting(SETTINGS.localAiRematch, true);
        let resolve!: (value: Track | null) => void;
        const pending = new Promise<Track | null>((done) => {
            resolve = done;
        });
        vi.mocked(findRematch).mockReturnValue(pending);
        const target = track('a');
        core.track = target;
        const playSpy = vi.spyOn(core, 'playFromQueue').mockResolvedValue(undefined);

        expect(core.reportUnavailable(target, new NoSourceError(), null)).toBe(true);
        expect(core.rematchTried.has('a')).toBe(true);
        core.invalidateRecovery();
        expect(core.rematchTried.has('a')).toBe(false);

        resolve(track('b'));
        await pending;
        await Promise.resolve();
        expect(core.queue.current?.track.id).toBe('a');
        expect(playSpy).not.toHaveBeenCalled();

        core.reportUnavailable(target, new NoSourceError(), null);
        expect(findRematch).toHaveBeenCalledTimes(2);
    });
});

describe('Player.pause', () => {
    test('cancels a pending busy retry', async () => {
        vi.useFakeTimers();
        vi.spyOn(Math, 'random').mockReturnValue(0);
        vi.mocked(resolveStream).mockReset();
        const player = new Player();
        const core = player.core;
        prepareCore(core);
        core.queue.set([track('a')], 0);
        vi.mocked(resolveStream).mockRejectedValueOnce(busy()).mockResolvedValue(stream('a'));

        await core.playFromQueue(0);
        player.pause();
        await vi.advanceTimersByTimeAsync(4000);
        expect(resolveStream).toHaveBeenCalledTimes(1);

        vi.useRealTimers();
        vi.restoreAllMocks();
    });
});
