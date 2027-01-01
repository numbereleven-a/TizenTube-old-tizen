import { configRead, configChangeEmitter } from '../config.js';
import { watchPlayer } from '../utils/playerLifecycle.js';

const STALL_MS = 8000;
const RETRY_MS = 10000;
const REARM_SECONDS = 5;

function isBuffering(player, video) {
    if (document.hidden || navigator.onLine === false || video.paused || video.seeking ||
        video.ended || video.error || video.readyState >= 3 || video.playbackRate === 0) return false;
    const state = player.getPlayerState?.();
    return state !== 0 && state !== 2 && state !== 5;
}

function isCurrentVideo(player, video, videoId) {
    if (!videoId || !player || !video || document.querySelector('video') !== video ||
        document.querySelector('.html5-video-player') !== player ||
        player.getVideoData?.()?.video_id !== videoId) return false;
    // Avoid reloading a preview or the previous item during playlist navigation.
    const route = new URL(location.hash.slice(1), document.baseURI);
    return route.pathname === '/watch' && route.searchParams.get('v') === videoId;
}

function atSavedPosition(stall, time, allowSourceReset) {
    if (time === stall.position) return true;
    if (!stall.reloading) return false;
    // The player restores whole seconds and may temporarily report zero before metadata arrives.
    return time === Math.floor(stall.position) || (time === 0 && allowSourceReset);
}

export function installPlaybackRecovery(switchServer) {
    let player, video, playedId, pending, lastAttempt, timer;

    function cancel() {
        clearTimeout(timer);
        pending = null;
    }

    function reset() {
        playedId = null;
        cancel();
    }

    function onPlaying() {
        playedId = player.getVideoData?.()?.video_id;
        if (playedId && lastAttempt && lastAttempt.videoId !== playedId) lastAttempt = null;
        if (pending && (!pending.attempt || pending.videoId !== playedId)) cancel();
    }

    function onInterrupted(event) {
        // Loading our saved position can emit pause, emptied and seeking in sequence.
        // A completed seek to zero is a new position, unlike a temporary source reset.
        if (pending?.reloading && atSavedPosition(pending, video.currentTime, event.type !== 'seeked')) return;
        reset();
    }

    function recover(stall) {
        if (pending !== stall) return;
        if (!configRead('autoPlaybackRecovery') || !isCurrentVideo(player, video, stall.videoId) ||
            !isBuffering(player, video) || !atSavedPosition(stall, video.currentTime, true)) {
            cancel();
            return;
        }

        stall.attempt++;
        lastAttempt = stall;
        stall.reloading = true;
        try {
            const result = switchServer(stall);
            if (!result) return cancel();
            stall.reloading = result.reloaded;
            window.__legacyLog?.record('video.recovery', 'attempt=' + stall.attempt +
                '; action=' + result.action + '; reload=' + result.reloaded);
        } catch (error) {
            cancel();
            window.__legacyLog?.record('video.recovery-error', 'attempt=' + stall.attempt);
            throw error;
        }
        if (pending !== stall) return;
        if (stall.attempt === 2) return cancel();
        timer = setTimeout(() => recover(stall), RETRY_MS);
    }

    function onWaiting() {
        const position = video.currentTime;
        if (pending?.attempt && position - pending.position >= REARM_SECONDS) cancel();
        if (pending || !playedId || !configRead('autoPlaybackRecovery') ||
            !isBuffering(player, video) || !isCurrentVideo(player, video, playedId)) return;
        if (!Number.isFinite(position) || position <= 0) return;
        // Repeated waiting/playing notifications at the same frame must not start a loop.
        if (lastAttempt?.videoId === playedId && Math.abs(position - lastAttempt.position) < REARM_SECONDS) return;
        const stall = { videoId: playedId, position, attempt: 0, reloading: false };
        pending = stall;
        timer = setTimeout(() => recover(stall), STALL_MS);
    }

    const events = {
        playing: onPlaying, waiting: onWaiting, stalled: onWaiting,
        seeking: onInterrupted, seeked: onInterrupted, pause: onInterrupted,
        emptied: onInterrupted, loadstart: onInterrupted,
        ended: reset, error: reset
    };
    watchPlayer((nextPlayer, nextVideo) => {
        // A reload can replace the media element. Only its guarded retry may survive rebinding.
        if (!pending?.reloading) reset();
        for (const type of Object.keys(events)) video?.removeEventListener(type, events[type]);
        player = nextPlayer;
        video = nextVideo;
        if (!player || !video) return;
        for (const type of Object.keys(events)) video.addEventListener(type, events[type]);
        if (!video.paused && video.readyState >= 3 && video.currentTime > 0) onPlaying();
    });
    configChangeEmitter.addEventListener('configChange', event => {
        if (event.detail.key === 'autoPlaybackRecovery') cancel();
    });
    document.addEventListener('visibilitychange', cancel);
    window.addEventListener('hashchange', reset);
    window.addEventListener('beforeunload', reset);
    return reset;
}
