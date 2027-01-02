import { configRead, configChangeEmitter } from '../config.js';
import { watchPlayer } from '../utils/playerLifecycle.js';

const STALL_MS = 8000;
const RETRY_INFLIGHT_MS = 10000;
const RETRY_RELOAD_MS = 18000;
const REARM_SECONDS = 5;

function isBuffering(player, video) {
    if (document.hidden || navigator.onLine === false || video.paused || video.seeking ||
        video.ended || video.error || video.playbackRate === 0) return false;
    const state = player.getPlayerState?.();
    if (state === 0 || state === 2 || state === 5) return false;
    // Tizen 2.4 WebKit MSE can starve with readyState === 3 while YouTube reports BUFFERING (state === 3).
    return video.readyState < 3 || state === 3;
}

function isCurrentVideo(player, video, videoId) {
    if (!videoId || !player || !video || document.querySelector('video') !== video ||
        document.querySelector('.html5-video-player') !== player ||
        player.getVideoData?.()?.video_id !== videoId) return false;
    // Avoid reloading a preview or the previous item during playlist navigation.
    try {
        const route = new URL(location.hash.slice(1), document.baseURI);
        return route.pathname === '/watch' && route.searchParams.get('v') === videoId;
    } catch (_) {
        return false;
    }
}

function atSavedPosition(stall, time, allowSourceReset) {
    if (!Number.isFinite(time)) return false;
    if (!stall.reloading) return Math.abs(time - stall.position) < 0.35;
    // Reloading an integer startTimeSeconds lands on the nearest GOP keyframe and may briefly report 0.
    return Math.abs(time - Math.floor(stall.position)) <= 1.5 || (time === 0 && allowSourceReset);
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

    function onTimeUpdate() {
        if (!player || !video) return;
        const pos = video.currentTime;
        if (!Number.isFinite(pos) || pos <= 0 || video.paused || video.seeking) return;
        if (!isBuffering(player, video)) {
            // Legacy WebKit can resume after seeked without firing a fresh playing event.
            if (!playedId) onPlaying();
            if (pending?.attempt && pos - pending.position >= REARM_SECONDS) cancel();
        }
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
        let result;
        try {
            result = switchServer(stall);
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
        // Stop after refresh (no backup step left) or after the second attempt.
        if (stall.attempt >= 2 || result.action === 'refresh') return cancel();
        timer = setTimeout(() => recover(stall), result.reloaded ? RETRY_RELOAD_MS : RETRY_INFLIGHT_MS);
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

    function onPlayerStateChange(arg) {
        if (!player || !video) return;
        const state = typeof arg === 'number' ? arg : player.getPlayerState?.();
        if (state === 1) onPlaying();
        else if (state === 3) onWaiting();
        else if (state === 2) onInterrupted({ type: 'pause' });
        else if (state === 0 || state === 5) reset();
    }

    const events = {
        playing: onPlaying, timeupdate: onTimeUpdate, waiting: onWaiting, stalled: onWaiting,
        seeking: onInterrupted, seeked: onInterrupted, pause: onInterrupted,
        emptied: onInterrupted, loadstart: onInterrupted,
        ended: reset, error: reset
    };
    watchPlayer((nextPlayer, nextVideo) => {
        // A reload can replace the media element. Only its guarded retry may survive rebinding.
        if (!pending?.reloading) reset();
        if (player && typeof player.removeEventListener === 'function') {
            try { player.removeEventListener('onStateChange', onPlayerStateChange); } catch (_) {}
        }
        for (const type of Object.keys(events)) video?.removeEventListener(type, events[type]);
        player = nextPlayer;
        video = nextVideo;
        if (!player || !video) return;
        if (typeof player.addEventListener === 'function') {
            try { player.addEventListener('onStateChange', onPlayerStateChange); } catch (_) {}
        }
        for (const type of Object.keys(events)) video.addEventListener(type, events[type]);
        if (!video.paused && !isBuffering(player, video) && video.currentTime > 0) onPlaying();
    });
    configChangeEmitter.addEventListener('configChange', event => {
        if (event.detail.key === 'autoPlaybackRecovery') cancel();
    });
    document.addEventListener('visibilitychange', cancel);
    window.addEventListener('hashchange', reset);
    window.addEventListener('beforeunload', reset);
    return reset;
}
