'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const Logger = require('../web/logger');

function source(file) {
    return fs.readFileSync(path.join(__dirname, '../../mods', file), 'utf8')
        .replace(/^import[^\n]*\n/gm, '').replace(/^export (default )?/gm, '');
}

function setup(t, settings = {}) {
    t.mock.timers.enable({ apis: ['setTimeout'] });
    const calls = [], loads = [], log = Logger.create(30);
    const video = Object.assign(new EventTarget(), {
        currentTime: 77.9, readyState: 2, paused: false, duration: 300, playbackRate: 1
    });
    const data = { video_id: 'sample', isLive: false };
    const player = {
        getVideoData: () => data, getCurrentTime: () => video.currentTime,
        getPlayerState: () => video.paused ? 2 : video.readyState < 3 ? 3 : 1
    };
    const service = {
        loadedPlaybackConfig: { watchEndpoint: { videoId: data.video_id, playlistId: 'list' } },
        loadVideo(config) { loads.push(config.watchEndpoint); }
    };
    const tls = {
        inFlight: 0,
        forceRefresh: false,
        switchServer(mode) {
            calls.push(mode);
            const refresh = mode === 'refresh' || this.forceRefresh;
            return { action: refresh ? 'refresh' : 'backup', switchedInFlight: refresh ? 0 : this.inFlight };
        }
    };
    const window = Object.assign(new EventTarget(), {
        __legacyDirect: true, __legacyLog: log, localStorage: { 'ytaf-configuration': JSON.stringify(settings) },
        _yttv: { app: { instance: { resolveCommand() {} }, mappings: new Map([['PlayerService', service]]) } }
    });
    const document = Object.assign(new EventTarget(), {
        baseURI: 'https://www.youtube.com/tv', video,
        querySelector(selector) { return selector === 'video' ? this.video : player; }
    });
    const location = { hash: '#/watch?v=sample' };
    const context = { window, document, location, navigator: { onLine: true }, parent: { __legacyTLS: tls },
        setTimeout, clearTimeout, URL, CustomEvent, showToast() {}, t: key => key, console: { info() {}, warn() {} } };
    vm.runInNewContext([source('config.js'), source('utils/playerLifecycle.js'), source('features/playbackRecovery.js'),
        source('resolveCommand.js'), 'patchResolveCommand();'].join('\n'), context);
    const fire = type => document.video.dispatchEvent(new Event(type));
    const stall = () => {
        document.video.readyState = 4;
        fire('playing');
        document.video.readyState = 2;
        fire('waiting');
    };
    return { calls, loads, log, video, data, service, tls, window, document, location, fire, stall,
        tick: ms => t.mock.timers.tick(ms), toggle: enabled => context.configWrite('autoPlaybackRecovery', enabled) };
}

test('A stalled stream switches at 8 s, waits 18 s on reload before refreshing, and stops after two attempts', t => {
    const env = setup(t);
    env.stall();
    env.tick(7999);
    env.fire('stalled');
    assert.deepEqual(env.calls, []);
    env.tick(1);
    assert.deepEqual(env.calls, ['recovery']);
    assert.equal(env.loads[0].startTimeSeconds, 77);
    // Simulate reload landing on a nearby GOP keyframe (76.84 s instead of exact 77.0 s).
    env.video.currentTime = 0;
    for (const type of ['pause', 'emptied', 'loadstart', 'seeking', 'waiting']) env.fire(type);
    env.video.currentTime = 76.84;
    env.fire('seeked');
    env.tick(17999);
    assert.equal(env.calls.length, 1);
    env.tick(1);
    assert.deepEqual(env.calls, ['recovery', 'refresh']);
    assert.equal(env.loads[1].startTimeSeconds, 77);
    assert.equal(env.loads[1].playlistId, 'list');
    assert.equal(env.service.loadedPlaybackConfig.watchEndpoint.startTimeSeconds, undefined);
    env.video.currentTime = 77;
    env.stall();
    env.tick(60000);
    assert.equal(env.calls.length, 2);
    const logs = env.log.read();
    assert.equal(logs.filter(entry => entry.code === 'video.recovery').length, 2);
    assert.doesNotMatch(JSON.stringify(logs), /sample|list|https?:/);
    env.video.currentTime = 92;
    env.stall();
    env.tick(8000);
    assert.equal(env.calls.length, 3);
});

test('An in-flight switch avoids reload and retries in 10 s unless playback progresses', t => {
    const env = setup(t);
    env.tls.inFlight = 1;
    env.stall();
    env.tick(8000);
    assert.deepEqual(env.calls, ['recovery']);
    assert.equal(env.loads.length, 0);
    env.tick(9999);
    assert.equal(env.calls.length, 1);
    env.tick(1);
    assert.deepEqual(env.calls, ['recovery', 'refresh']);
    assert.equal(env.loads.length, 1);

    // Real progress suppresses the 10 s follow-up refresh.
    env.video.currentTime = 120;
    env.stall();
    env.tick(8000);
    assert.equal(env.calls.length, 3);
    env.video.currentTime += 2;
    env.tick(10000);
    assert.equal(env.calls.length, 3);
});

test('If attempt 1 already refreshed (no backup left), no duplicate refresh runs', t => {
    const env = setup(t);
    env.tls.forceRefresh = true;
    env.stall();
    env.tick(8000);
    assert.deepEqual(env.calls, ['recovery']);
    assert.equal(env.loads.length, 1);
    env.tick(30000);
    assert.deepEqual(env.calls, ['recovery']);
    assert.equal(env.loads.length, 1);
});

test('A distinct stall after playback resumes gets its own deadline, even during the retry window', t => {
    const env = setup(t);
    env.stall();
    env.tick(8000);
    env.video.readyState = 4;
    env.fire('playing');
    env.tick(6000);
    env.video.currentTime += 6;
    env.fire('timeupdate');
    env.video.readyState = 2;
    env.fire('waiting');
    env.tick(7999);
    assert.deepEqual(env.calls, ['recovery']);
    env.tick(1);
    assert.deepEqual(env.calls, ['recovery', 'recovery']);
    assert.equal(env.loads[1].startTimeSeconds, 83);
});

test('A seek to the beginning after the first attempt must not jump back to the saved position', t => {
    const env = setup(t);
    env.stall();
    env.tick(8000);
    env.video.currentTime = 0;
    env.fire('seeking');
    env.fire('seeked');
    env.tick(20000);
    assert.deepEqual(env.calls, ['recovery']);
});

test('Startup, seeking, pause, hidden playback, malformed hash and previews never trigger automatic recovery', t => {
    const env = setup(t);
    env.fire('waiting');
    env.tick(9000);
    for (const type of ['pause', 'seeking', 'ended', 'error', 'emptied', 'loadstart']) {
        env.stall();
        env.fire(type);
        env.fire('waiting');
        env.tick(8000);
    }
    for (const change of [{ paused: true }, { seeking: true }, { readyState: 4 }, { currentTime: 79 }]) {
        env.stall();
        Object.assign(env.video, change);
        env.tick(8000);
        Object.assign(env.video, { paused: false, seeking: false, currentTime: 77.9 });
    }
    env.stall();
    env.document.hidden = true;
    env.tick(8000);
    env.document.hidden = false;
    env.location.hash = '#http://[';
    env.stall();
    env.tick(8000);
    env.location.hash = '#/home';
    env.stall();
    env.tick(8000);
    assert.deepEqual(env.calls, []);
});

test('Navigation, a changed playlist item and replaced video elements invalidate old timers', t => {
    const env = setup(t);
    env.stall();
    env.window.dispatchEvent(new Event('hashchange'));
    env.tick(8000);
    env.stall();
    env.data.video_id = 'next';
    env.tick(8000);
    env.data.video_id = 'sample';
    env.stall();
    env.service.loadedPlaybackConfig.watchEndpoint.videoId = 'next';
    env.tick(8000);
    env.service.loadedPlaybackConfig.watchEndpoint.videoId = 'sample';
    env.stall();
    env.document.video = Object.assign(new EventTarget(), { currentTime: 32, paused: false });
    env.document.dispatchEvent(new Event('loadedmetadata'));
    env.video.dispatchEvent(new Event('waiting'));
    env.tick(8000);
    assert.deepEqual(env.calls, []);
    env.stall();
    env.tick(8000);
    assert.equal(env.loads[0].startTimeSeconds, 32);
});

test('The saved preference, changing it mid-stall and a manual switch take precedence', t => {
    const env = setup(t, { autoPlaybackRecovery: false });
    env.stall();
    env.tick(8000);
    env.toggle(true);
    env.stall();
    env.toggle(false);
    env.toggle(true);
    env.tick(8000);
    assert.deepEqual(env.calls, []);
    env.stall();
    env.tick(8000);
    env.window._yttv.app.instance.resolveCommand({ customAction: { action: 'TT_SWITCH_SERVER' } });
    env.tick(20000);
    assert.deepEqual(env.calls, ['recovery', 'manual']);
});

test('A user pause during player reload suppresses the second attempt', t => {
    const env = setup(t);
    env.stall();
    env.tick(8000);
    env.video.paused = true;
    env.fire('pause');
    env.tick(20000);
    assert.deepEqual(env.calls, ['recovery']);
});

test('A replacement created by the reload is retried only for the same video', t => {
    const env = setup(t);
    env.stall();
    env.tick(8000);
    env.document.video = Object.assign(new EventTarget(), { currentTime: 0, readyState: 1, paused: false });
    env.document.dispatchEvent(new Event('loadedmetadata'));
    env.tick(18000);
    assert.deepEqual(env.calls, ['recovery', 'refresh']);
    assert.equal(env.loads[1].startTimeSeconds, 77);
    env.document.video.currentTime = 100;
    env.stall();
    env.tick(8000);
    env.data.video_id = 'next';
    env.document.video = Object.assign(new EventTarget(), { currentTime: 0, readyState: 1, paused: false });
    env.document.dispatchEvent(new Event('loadedmetadata'));
    env.tick(18000);
    assert.deepEqual(env.calls, ['recovery', 'refresh', 'recovery']);
});

test('Live playback uses the live edge instead of a recorded timestamp', t => {
    const env = setup(t);
    env.data.isLive = true;
    env.video.duration = Infinity;
    env.stall();
    env.tick(8000);
    assert.equal(env.loads.length, 1);
    assert.equal(env.loads[0].startTimeSeconds, undefined);
});

test('Tizen 2.4 MSE stall (readyState stays 3 while playerState becomes 3 after seek) triggers recovery', t => {
    const env = setup(t);
    const stateListeners = [];
    let forcedState = 1;
    const player = env.document.querySelector('.html5-video-player');
    player.getPlayerState = () => forcedState;
    player.addEventListener = (type, fn) => { if (type === 'onStateChange') stateListeners.push(fn); };
    player.removeEventListener = (type, fn) => {
        const idx = stateListeners.indexOf(fn);
        if (type === 'onStateChange' && idx >= 0) stateListeners.splice(idx, 1);
    };
    // Rebind so installPlaybackRecovery attaches onStateChange to this player mock.
    env.document.video = Object.assign(new EventTarget(), {
        currentTime: 17.5, readyState: 3, paused: false, seeking: false, duration: 300, playbackRate: 1
    });
    env.document.dispatchEvent(new Event('loadedmetadata'));
    // Simulate seeked without a subsequent playing event, followed by real playback timeupdate.
    env.document.video.dispatchEvent(new Event('seeking'));
    env.document.video.dispatchEvent(new Event('seeked'));
    env.document.video.currentTime = 24.29;
    env.document.video.dispatchEvent(new Event('timeupdate'));
    // Now MSE starves: readyState stays 3 and no waiting event fires, only playerState -> 3!
    forcedState = 3;
    stateListeners.forEach(fn => fn(3));
    env.tick(7999);
    assert.deepEqual(env.calls, []);
    env.tick(1);
    assert.deepEqual(env.calls, ['recovery']);
    assert.equal(env.loads[0].startTimeSeconds, 24);
});
