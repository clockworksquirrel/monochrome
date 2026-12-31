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
        vi.mocked(waitForCanPlay)
            .mockImplementationOnce(() => waiting)
            .mockResolvedValue(true);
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

describe('gesture start from a cached stream', () => {
    let core: PlayerCore;

    const settle = async (): Promise<void> => {
        for (let i = 0; i < 10; i++) await Promise.resolve();
    };

    const deferredPlay = () => {
        let resolve!: (played: boolean) => void;
        let reject!: (error: unknown) => void;
        const promise = new Promise<boolean>((done, fail) => {
            resolve = done;
            reject = fail;
        });
        return { promise, resolve, reject };
    };

    beforeEach(() => {
        vi.useFakeTimers();
        vi.spyOn(Math, 'random').mockReturnValue(0);
        vi.mocked(resolveStream).mockReset();
        vi.mocked(findRematch).mockReset();
        vi.mocked(waitForCanPlay).mockReset();
        core = new PlayerCore();
        prepareCore(core);
        core.queue.set([track('a')], 0);
        core.preloader.store('a', stream('a'));
    });

    afterEach(() => {
        vi.useRealTimers();
        vi.restoreAllMocks();
        setSetting(SETTINGS.localAiRematch, false);
        localStorage.clear();
    });

    test('does not restart after Player.pause when the gesture safePlay rejects', async () => {
        const play = deferredPlay();
        vi.mocked(resolveStream).mockResolvedValue(stream('a'));
        const player = new Player();
        const playerCore = player.core;
        prepareCore(playerCore);
        playerCore.queue.set([track('a')], 0);
        playerCore.preloader.store('a', stream('a'));
        const playSpy = vi.fn(() => play.promise);
        playerCore.safePlay = playSpy;

        await playerCore.playFromQueue(0, { gesture: true });
        expect(playSpy).toHaveBeenCalledTimes(1);
        expect(playerCore.sequence).toBe(1);

        player.pause();
        play.reject(new Error('play failed'));
        await settle();

        expect(resolveStream).not.toHaveBeenCalled();
        expect(playerCore.sequence).toBe(1);
        expect(playerCore.loading).toBe(false);
    });

    test('does not restart after the sleep timer expires when the gesture safePlay rejects', async () => {
        const play = deferredPlay();
        vi.mocked(resolveStream).mockResolvedValue(stream('a'));
        core.safePlay = () => play.promise;

        await core.playFromQueue(0, { gesture: true });
        core.sleep.set(0.01);
        await vi.advanceTimersByTimeAsync(1000);
        expect(core.sleep.state.mode).toBe('off');

        play.reject(new Error('play failed'));
        await settle();

        expect(resolveStream).not.toHaveBeenCalled();
        expect(core.sequence).toBe(1);
        expect(core.loading).toBe(false);
    });

    test('restarts through playFromQueue when the gesture safePlay rejects without cancellation', async () => {
        const play = deferredPlay();
        vi.mocked(resolveStream).mockResolvedValue(stream('a'));
        const safePlay = vi.fn<PlayerCore['safePlay']>().mockReturnValueOnce(play.promise).mockResolvedValue(true);
        core.safePlay = safePlay;

        await core.playFromQueue(12, { gesture: true });
        play.reject(new Error('play failed'));
        await settle();

        expect(safePlay).toHaveBeenCalledTimes(2);
        expect(resolveStream).toHaveBeenCalledTimes(1);
        expect(core.sequence).toBe(2);
        expect(core.error).toBeNull();
        expect(core.loading).toBe(false);
    });

    test('does not request preloading when the gesture safePlay resolves after pause', async () => {
        const play = deferredPlay();
        core.safePlay = () => play.promise;
        const request = vi.spyOn(core.preloader, 'request');

        await core.playFromQueue(0, { gesture: true });
        core.invalidateRecovery();
        core.active.pause();
        play.resolve(true);
        await settle();

        expect(request).not.toHaveBeenCalled();
    });

    test('requests preloading when the gesture safePlay resolves while still valid', async () => {
        const play = deferredPlay();
        core.safePlay = () => play.promise;
        const request = vi.spyOn(core.preloader, 'request');

        await core.playFromQueue(0, { gesture: true });
        play.resolve(true);
        await settle();

        expect(request).toHaveBeenCalledTimes(1);
    });
});

describe('pausing during a pending stream lookup', () => {
    let player: Player;
    let core: PlayerCore;

    const deferredStream = () => {
        let resolve!: (value: StreamInfo) => void;
        let reject!: (error: unknown) => void;
        const promise = new Promise<StreamInfo>((done, fail) => {
            resolve = done;
            reject = fail;
        });
        return { promise, resolve, reject };
    };

    beforeEach(() => {
        vi.useFakeTimers();
        vi.spyOn(Math, 'random').mockReturnValue(0);
        vi.mocked(resolveStream).mockReset();
        vi.mocked(findRematch).mockReset();
        vi.mocked(waitForCanPlay).mockReset();
        player = new Player();
        core = player.core;
        prepareCore(core);
        core.queue.set([track('a')], 0);
    });

    afterEach(() => {
        vi.useRealTimers();
        vi.restoreAllMocks();
        setSetting(SETTINGS.localAiRematch, false);
        localStorage.clear();
    });

    test('resumes from the requested start after pause and the old lookup completes', async () => {
        const lookup = deferredStream();
        vi.mocked(resolveStream).mockReturnValueOnce(lookup.promise);

        const playing = core.playFromQueue(30);
        expect(resolveStream).toHaveBeenCalledTimes(1);
        player.pause();
        lookup.resolve(stream('a'));
        await playing;

        expect(core.loading).toBe(false);
        expect(core.resumePosition).toBe(30);

        vi.mocked(resolveStream).mockResolvedValueOnce(stream('a'));
        await player.togglePlay();

        expect(resolveStream).toHaveBeenCalledTimes(2);
        expect(core.startPosition).toBe(30);
        expect(core.active.currentTime).toBe(30);
    });

    test('resumes from the requested start when resumed before the old lookup completes', async () => {
        const oldLookup = deferredStream();
        const resumedLookup = deferredStream();
        vi.mocked(resolveStream).mockReturnValueOnce(oldLookup.promise).mockReturnValueOnce(resumedLookup.promise);

        const playing = core.playFromQueue(30);
        player.pause();
        const resuming = player.togglePlay();
        expect(resolveStream).toHaveBeenCalledTimes(2);

        resumedLookup.resolve(stream('a'));
        await resuming;
        oldLookup.resolve(stream('a'));
        await playing;

        expect(core.startPosition).toBe(30);
        expect(core.active.currentTime).toBe(30);
    });

    test('does not set a stale resume position when invalidated after the element is loaded', async () => {
        let finishWait!: (ready: boolean) => void;
        const waiting = new Promise<boolean>((done) => {
            finishWait = done;
        });
        vi.mocked(resolveStream).mockResolvedValue({ ...stream('a'), listenId: null });
        vi.mocked(waitForCanPlay).mockReturnValue(waiting);

        const playing = core.playFromQueue(30);
        await Promise.resolve();
        await Promise.resolve();
        core.active.src = 'https://example.com/a';
        expect(core.loading).toBe(true);
        core.invalidateRecovery();
        finishWait(true);
        await playing;

        expect(core.active.currentTime).toBe(30);
        expect(core.resumePosition).toBe(0);
    });

    test('does not leak a cancelled lookup start position to the next track', async () => {
        core.queue.set([track('a'), track('b')], 0);
        const lookupA = deferredStream();
        vi.mocked(resolveStream).mockReturnValueOnce(lookupA.promise).mockResolvedValueOnce(stream('b'));

        const playingA = core.playFromQueue(30);
        player.pause();
        core.queue.index = 1;
        await core.playFromQueue(0);
        lookupA.resolve(stream('a'));
        await playingA;

        expect(core.startPosition).toBe(0);
        expect(core.resumePosition).toBe(0);
        expect(core.active.currentTime).toBe(0);
    });
});

describe('pausing during a pending recovery', () => {
    let player: Player;
    let core: PlayerCore;

    beforeEach(() => {
        vi.useFakeTimers();
        vi.spyOn(Math, 'random').mockReturnValue(0);
        vi.mocked(resolveStream).mockReset();
        vi.mocked(findRematch).mockReset();
        vi.mocked(waitForCanPlay).mockReset();
        player = new Player();
        core = player.core;
        prepareCore(core);
        core.queue.set([track('a')], 0);
    });

    afterEach(() => {
        vi.useRealTimers();
        vi.restoreAllMocks();
        setSetting(SETTINGS.localAiRematch, false);
        localStorage.clear();
    });

    test('resumes at the start position after pause cancels a pending busy retry', async () => {
        vi.mocked(resolveStream).mockRejectedValueOnce(busy()).mockResolvedValueOnce(stream('a'));

        await core.playFromQueue(30);
        expect(core.loading).toBe(false);
        expect(core.busyRetry).toEqual({ id: 'a', count: 1, at: expect.any(Number) });

        player.pause();
        expect(core.busyRetry).toBeNull();
        await vi.advanceTimersByTimeAsync(8000);
        expect(resolveStream).toHaveBeenCalledTimes(1);

        await player.togglePlay();
        expect(resolveStream).toHaveBeenCalledTimes(2);
        expect(core.startPosition).toBe(30);
        expect(core.active.currentTime).toBe(30);
    });

    test('resumes at the start position after pause cancels a pending rematch', async () => {
        setSetting(SETTINGS.localAiRematch, true);
        let resolve!: (value: Track | null) => void;
        const pending = new Promise<Track | null>((done) => {
            resolve = done;
        });
        vi.mocked(resolveStream).mockRejectedValueOnce(new NoSourceError()).mockResolvedValueOnce(stream('a'));
        vi.mocked(findRematch).mockReturnValue(pending);

        await core.playFromQueue(30);
        expect(core.loading).toBe(false);
        expect(findRematch).toHaveBeenCalledTimes(1);
        expect(core.rematchTried.has('a')).toBe(true);

        player.pause();
        expect(core.rematchTried.has('a')).toBe(false);
        resolve(track('b'));
        await pending;
        await Promise.resolve();
        await Promise.resolve();
        expect(core.queue.current?.track.id).toBe('a');
        expect(resolveStream).toHaveBeenCalledTimes(1);

        await player.togglePlay();
        expect(resolveStream).toHaveBeenCalledTimes(2);
        expect(core.startPosition).toBe(30);
        expect(core.active.currentTime).toBe(30);
    });

    test('keeps an existing resume position when pause cancels a pending busy retry', async () => {
        vi.mocked(resolveStream).mockRejectedValueOnce(busy()).mockResolvedValueOnce(stream('a'));

        await core.playFromQueue(30);
        expect(core.loading).toBe(false);
        core.resumePosition = 12;

        player.pause();
        expect(core.resumePosition).toBe(12);

        await player.togglePlay();
        expect(core.startPosition).toBe(12);
        expect(core.active.currentTime).toBe(12);
    });

    test('does not save the start position when the element already has a source', async () => {
        vi.mocked(resolveStream).mockResolvedValueOnce(stream('a'));

        await core.playFromQueue(30);
        expect(core.loading).toBe(false);
        core.active.src = 'https://example.com/a';

        player.pause();
        expect(core.resumePosition).toBe(0);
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
