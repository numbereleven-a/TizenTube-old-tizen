'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

test('SponsorBlock bounds availability checking without additional requests', async () => {
    const source = fs.readFileSync(path.join(__dirname, '../../mods/features/sponsorblock.js'), 'utf8');
    const handlerSource = source.slice(source.indexOf('class SponsorBlockHandler'), source.indexOf('// When this global'));
    for (const scenario of [
        { reply: 404, availability: 'available' },
        { reply: 'timeout', availability: 'unavailable' },
        { reply: 'error', availability: 'unavailable' }
    ]) {
        const requests = [];
        class XHR {
            open() {}
            send() {
                const reply = scenario.reply;
                requests.push(this);
                queueMicrotask(() => {
                    if (reply === 'timeout') this.ontimeout();
                    else if (reply === 'error') this.onerror();
                    else { this.status = reply; this.onload(); }
                });
            }
        }
        const Handler = vm.runInNewContext(handlerSource + '\nSponsorBlockHandler;', {
            XMLHttpRequest: XHR, sha256: () => 'abcd', sponsorblockAPI: 'https://example.test/api',
            window: { __legacyDirect: true },
            console: { info() {} }
        });
        const handler = new Handler('synthetic');
        await handler.init().catch(() => {});
        assert.equal(handler.availability, scenario.availability);
        assert.equal(requests.length, 1);
        assert.equal(requests[0].timeout, 10000);
    }
});

test('SponsorBlock moves existing markers onto a replaced progress bar', () => {
    const source = fs.readFileSync(path.join(__dirname, '../../mods/features/sponsorblock.js'), 'utf8');
    const makeNode = () => ({
        style: { setProperty() {} }, classList: { add() {}, contains: () => true },
        getBoundingClientRect: () => ({ top: 5 }),
        appendChild(child) { child.parentNode = this; }
    });
    let progressBar = makeNode(), changed;
    const body = { contains: node => node === progressBar };
    const Handler = vm.runInNewContext(source.slice(source.indexOf('class SponsorBlockHandler'), source.indexOf('// When this global')) + '\nSponsorBlockHandler;', {
        document: { body, createElement: makeNode, querySelector: selector =>
            selector === 'ytlr-redux-connect-ytlr-progress-bar' || selector.includes('"slider"') ? progressBar : null },
        MutationObserver: class { constructor(fn) { changed = fn; } observe() {} },
        console: { info() {} }, barTypes: {}
    });
    const handler = new Handler('synthetic');
    handler.video = { duration: 100 };
    handler.segments = [{ category: 'sponsor', segment: [10, 20] }];
    handler.buildOverlay();
    const overlay = handler.segmentsoverlay;
    assert.equal(overlay.parentNode, progressBar);
    progressBar = null;
    changed([{ target: body }]);
    progressBar = makeNode();
    changed([{ target: body }]);
    assert.equal(handler.segmentsoverlay, overlay);
    assert.equal(overlay.parentNode, progressBar);
});

test('SponsorBlock cancels an unfinished segment request when leaving the video', async () => {
    const source = fs.readFileSync(path.join(__dirname, '../../mods/features/sponsorblock.js'), 'utf8');
    let request, aborted = 0;
    class XHR {
        open() {}
        send() { request = this; }
        abort() { aborted++; this.onabort(); this.onloadend(); }
    }
    const Handler = vm.runInNewContext(source.slice(source.indexOf('class SponsorBlockHandler'), source.indexOf('// When this global')) + '\nSponsorBlockHandler;', {
        XMLHttpRequest: XHR, sha256: () => 'abcd', sponsorblockAPI: 'https://example.test/api',
        window: {}, console: { info() {} }, clearTimeout() {}
    });
    const handler = new Handler('synthetic');
    const pending = handler.init();
    assert.equal(handler.segmentRequest, request);
    handler.destroy();
    await pending;
    assert.equal(aborted, 1);
    assert.equal(handler.segmentRequest, null);
    assert.equal(handler.active, false);
    assert.equal(handler.segments, null);
});

test('SponsorBlock schedules only one overlay retry and cancels it when the video changes', () => {
    const source = fs.readFileSync(path.join(__dirname, '../../mods/features/sponsorblock.js'), 'utf8');
    const timers = new Map(); let id = 0, queries = 0;
    const Handler = vm.runInNewContext(source.slice(source.indexOf('class SponsorBlockHandler'), source.indexOf('// When this global')) + '\nSponsorBlockHandler;', {
        document: {querySelector() { queries++; return null; }}, console: {info(){}}, window: {removeEventListener(){}},
        setTimeout(fn) { timers.set(++id,fn); return id; }, clearTimeout(id) { timers.delete(id); }
    });
    const handler = new Handler('synthetic');
    handler.video = {duration:100, removeEventListener(){}};
    handler.buildOverlay(); handler.buildOverlay();
    assert.equal(timers.size,1); assert.equal(queries,1);
    const delayed = timers.values().next().value;
    handler.destroy(); assert.equal(timers.size,0);
    delayed(); assert.equal(timers.size,0,'A callback from a previous video must not restart polling');
});

test('SponsorBlock waits for playback to reach the segment and reschedules for playback state and speed', () => {
    const source = fs.readFileSync(path.join(__dirname, '../../mods/features/sponsorblock.js'), 'utf8');
    const timers = new Map(), listeners = new Map(), seeks = []; let id = 0;
    const video = { currentTime: 100, duration: 600, paused: false, seeking: false, readyState: 4, playbackRate: 1,
        addEventListener(type, fn) { listeners.set(type, fn); }, removeEventListener(type) { listeners.delete(type); } };
    const Handler = vm.runInNewContext(source.slice(source.indexOf('class SponsorBlockHandler'), source.indexOf('// When this global')) + '\nSponsorBlockHandler;', {
        window: { __legacyDirect: true }, console: { info() {} }, configRead: key => key === 'enableSponsorBlock', barTypes: { sponsor: { name: 'sponsor' } },
        document: { querySelector: selector => selector === 'video' ? video : { seekTo: target => seeks.push(target) } },
        setTimeout(fn, delay) { timers.set(++id, { fn, delay }); return id; }, clearTimeout(key) { timers.delete(key); }
    });
    const handler = new Handler('synthetic');
    handler.segments = [{ segment: [105, 120], category: 'sponsor', UUID: 'synthetic' }];
    handler.matchesPlayback = () => true;
    handler.skippableCategories = ['sponsor'];
    handler.scheduleSkipHandler = () => handler.scheduleSkip();
    handler.attachVideo();
    function fireTimer() {
        const [key, timer] = timers.entries().next().value;
        timers.delete(key); timer.fn();
    }
    handler.scheduleSkip();
    assert.equal(timers.values().next().value.delay, 5000);
    fireTimer(); // The media clock did not advance while the timer elapsed.
    assert.deepEqual(seeks, [], 'An elapsed wall-clock timer must not skip unwatched content');
    video.readyState = 2; listeners.get('waiting')();
    assert.equal(timers.size, 0, 'Buffering must cancel the scheduled skip');
    video.readyState = 4; listeners.get('playing')();
    video.playbackRate = 0.5; listeners.get('ratechange')();
    assert.equal(timers.values().next().value.delay, 10000);
    video.currentTime = 102.5; fireTimer();
    assert.deepEqual(seeks, []);
    assert.equal(timers.values().next().value.delay, 5000);
    video.currentTime = 130; fireTimer();
    assert.deepEqual(seeks, [], 'A delayed callback must not seek back into an already passed segment');
    video.currentTime = 104; video.seeking = true; listeners.get('seeking')();
    assert.equal(timers.size, 0);
    video.seeking = false; listeners.get('seeked')();
    video.currentTime = 105; fireTimer();
    assert.deepEqual(seeks, [120], 'Skip only after reaching the segment');
    video.currentTime = 110;
    handler.segments[0].UUID = 'late-synthetic';
    handler.scheduleSkip();
    assert.equal(timers.values().next().value.delay, 0);
    fireTimer();
    assert.deepEqual(seeks, [120, 120], 'Late data or resume inside a segment must still skip');
    handler.destroy();
    assert.equal(timers.size, 0); assert.equal(listeners.size, 0);
});

test('SponsorBlock does not repeat a seek rounded to an earlier keyframe and rearms after rewinding', () => {
    const source=fs.readFileSync(path.join(__dirname,'../../mods/features/sponsorblock.js'),'utf8');
    const timers=new Map(),seeks=[];let id=0,now=10000;
    const video={currentTime:165,duration:600,paused:false,seeking:false,readyState:4,playbackRate:1};
    const Handler=vm.runInNewContext(source.slice(source.indexOf('class SponsorBlockHandler'),source.indexOf('// When this global'))+'\nSponsorBlockHandler;',{
        window:{__legacyDirect:true},console:{info(){}},Date:{now:()=>now},configRead:key=>key==='enableSponsorBlock',barTypes:{sponsor:{name:'sponsor'}},
        document:{querySelector:()=>({seekTo(target){seeks.push(target);video.seeking=true;}})},
        setTimeout(fn,delay){timers.set(++id,{fn,delay});return id;},clearTimeout(key){timers.delete(key);}
    });
    const handler=new Handler('synthetic');handler.video=video;
    handler.matchesPlayback=()=>true;
    handler.segments=[{segment:[160,224.268],category:'sponsor',UUID:'rounded'}];handler.skippableCategories=['sponsor'];
    function fire(){const [key,timer]=timers.entries().next().value;timers.delete(key);timer.fn();}
    handler.scheduleSkip();fire();assert.deepEqual(seeks,[224.268]);
    video.currentTime=220.1;video.seeking=false;handler.scheduleSkip({type:'seeked'});
    for(const time of [220.2,221,222,223]){now+=1000;video.currentTime=time;handler.scheduleSkip({type:'timeupdate'});assert.equal(timers.size,0);}
    assert.deepEqual(seeks,[224.268],'Let the rounded tail play instead of repeatedly seeking back to the same keyframe');
    video.currentTime=224.5;handler.scheduleSkip({type:'timeupdate'});assert.equal(handler.pendingAutoSkip,null);
    now+=5000;video.currentTime=170;handler.scheduleSkip({type:'seeked'});fire();assert.deepEqual(seeks,[224.268,224.268]);
});

test('SponsorBlock rebinds a replaced video without duplicate listeners or another segment request', async () => {
    const source=fs.readFileSync(path.join(__dirname,'../../mods/features/sponsorblock.js'),'utf8');
    function video(){return {currentTime:230,duration:600,paused:false,seeking:false,readyState:4,playbackRate:1,listeners:new Map(),
        addEventListener(type,fn){this.listeners.set(type,fn);},removeEventListener(type){this.listeners.delete(type);}};}
    const first=video(),second=video(),documentListeners=new Map();let current=first,requests=0;
    const Handler=vm.runInNewContext(source.slice(source.indexOf('class SponsorBlockHandler'),source.indexOf('// When this global'))+'\nSponsorBlockHandler;',{
        window:{addEventListener(){},removeEventListener(){}},console:{info(){}},sha256:()=> 'abcd',sponsorblockAPI:'https://example.test',
        URL,location:{hash:'#/watch?v=synthetic'},
        configRead:()=>[],document:{baseURI:'https://example.test/',querySelector:selector=>selector==='video'?current:null,addEventListener(type,fn){documentListeners.set(type,fn);},removeEventListener(type){documentListeners.delete(type);}},
        clearTimeout(){},setTimeout(){throw Error('No extra polling is needed');}
    });
    const handler=new Handler('synthetic');
    handler.requestSegments=async()=>{requests++;return [{videoID:'synthetic',segments:[{segment:[160,224.268],category:'sponsor',UUID:'synthetic'}]}];};
    handler.getSkippableCategories=()=>['sponsor'];handler.installManualSkip=()=>{};handler.buildOverlay=()=>{};
    await handler.init();assert.equal(first.listeners.size,9);assert.equal(documentListeners.size,2);
    current=second;documentListeners.get('loadedmetadata')({type:'loadedmetadata',target:second});
    assert.equal(handler.video,second);assert.equal(first.listeners.size,0);assert.equal(second.listeners.size,9);
    documentListeners.get('loadedmetadata')({type:'loadedmetadata',target:second});assert.equal(second.listeners.size,9);
    // A retained callback must not adopt a homepage preview from another video.
    handler.matchesPlayback=()=>false;
    current=video();documentListeners.get('playing')({type:'playing',target:current});
    assert.equal(handler.video,second);assert.equal(current.listeners.size,0);
    assert.equal(requests,1);handler.destroy();assert.equal(second.listeners.size,0);assert.equal(documentListeners.size,0);
});

test('SponsorBlock navigation destroys the handler on exit but preserves matching PiP playback', () => {
    const source=fs.readFileSync(path.join(__dirname,'../../mods/features/sponsorblock.js'),'utf8');
    let navigation,destroyed=0,playingID='synthetic';
    const context={URL,location:{hash:'#/watch?v=synthetic'},configRead:()=>true,configChangeEmitter:{addEventListener(){}},
        window:{addEventListener(type,fn){navigation=fn;},removeEventListener(){}},
        document:{baseURI:'https://example.test/',querySelector:()=>({getVideoData:()=>({video_id:playingID})})},
        console:{info(){},warn(){}},clearTimeout(){}};
    vm.createContext(context);
    const classEnd=source.indexOf('// When this global');
    vm.runInContext(source.slice(source.indexOf('class SponsorBlockHandler'),classEnd)+
        '\nSponsorBlockHandler.prototype.init=async function(){};\nconst originalDestroy=SponsorBlockHandler.prototype.destroy;\n'+
        'SponsorBlockHandler.prototype.destroy=function(){countDestroy();return originalDestroy.call(this);};',
        Object.assign(context,{countDestroy(){destroyed++;}}));
    vm.runInContext(source.slice(classEnd),context);
    const first=context.window.sponsorblock;
    context.location.hash='#/';navigation();assert.equal(destroyed,1);assert.equal(context.window.sponsorblock,null);assert.equal(first.active,false);
    navigation();assert.equal(destroyed,1);
    context.location.hash='#/watch?v=synthetic';navigation();const pip=context.window.sponsorblock;
    context.window.isPipPlaying=true;context.location.hash='#/';navigation();assert.equal(context.window.sponsorblock,pip);
    playingID='other-preview';navigation();assert.equal(context.window.sponsorblock,null);assert.equal(destroyed,2);
});

test('SponsorBlock keeps one timer while timeupdate media and wall clocks advance together', () => {
    const source=fs.readFileSync(path.join(__dirname,'../../mods/features/sponsorblock.js'),'utf8');
    let now=10000,created=0;const timers=new Map();
    const Handler=vm.runInNewContext(source.slice(source.indexOf('class SponsorBlockHandler'),source.indexOf('// When this global'))+'\nSponsorBlockHandler;',{
        window:{},console:{info(){}},Date:{now:()=>now},
        setTimeout(fn,delay){timers.set(++created,{fn,delay});return created;},clearTimeout(id){timers.delete(id);}
    });
    const handler=new Handler('synthetic');handler.video={currentTime:100,paused:false,seeking:false,readyState:4,playbackRate:1};
    handler.segments=[{segment:[200,220],category:'sponsor',UUID:'future'}];handler.skippableCategories=['sponsor'];
    handler.scheduleSkip();
    for(let i=0;i<200;i++){now+=10;handler.video.currentTime+=0.01;handler.scheduleSkip({type:'timeupdate'});}
    assert.equal(created,1);assert.equal(timers.size,1);
    handler.video.readyState=2;handler.scheduleSkip({type:'waiting'});assert.equal(timers.size,0);
    handler.video.readyState=4;handler.scheduleSkip({type:'playing'});assert.equal(created,2);
    now+=2000;handler.scheduleSkip({type:'timeupdate'});assert.equal(created,3,'A stopped media clock must move the deadline');
});

test('Manual SponsorBlock prompt uses late segments and ignores keys after leaving the video', () => {
    const source = fs.readFileSync(path.join(__dirname, '../../mods/features/sponsorblock.js'), 'utf8');
    let keyHandler, removed = false;
    const button = { style: {}, remove() { removed = true; } }, seeks = [];
    const Handler = vm.runInNewContext(source.slice(source.indexOf('class SponsorBlockHandler'), source.indexOf('// When this global')) + '\nSponsorBlockHandler;', {
        window: { __legacyDirect: true }, t: value => value, configRead:()=>true, clearTimeout() {}, console: { info() {} },
        document: { createElement: () => button, body: { appendChild() {} },
            addEventListener(type, fn) { keyHandler = fn; }, removeEventListener() {},
            querySelector: selector => selector === '.html5-video-player' ? { seekTo: target => seeks.push(target) } : null }
    });
    const handler = new Handler('synthetic');
    handler.video = { currentTime: 12, duration: 100, removeEventListener() {} };
    handler.skippableCategories = ['intro']; handler.manualSkippableCategories = ['intro'];
    handler.installManualSkip();
    assert.equal(button.style.display, 'none');
    handler.segments = [{ category: 'intro', segment: [10, 30] }];
    handler.updateManualSkip();
    assert.equal(button.style.display, 'block');
    assert.equal(button.textContent, 'settings.options.sponsorblock.manualKey: sponsorblock.toasts.skip');
    const event = { keyCode: 405, preventDefault() {}, stopImmediatePropagation() {} };
    keyHandler(event); assert.deepEqual(seeks, [30]);
    handler.destroy(); keyHandler(event);
    assert.deepEqual(seeks, [30]); assert.equal(removed, true);
});

test('Watched filtering honors its switch and handles both video card formats', () => {
    const source = fs.readFileSync(path.join(__dirname, '../../mods/features/adblock.js'), 'utf8');
    const config = { enableHideWatchedVideos: false, hideWatchedVideosPages: ['home'], hideWatchedVideosThreshold: 80 };
    const hide = vm.runInNewContext(source.slice(source.indexOf('function hideVideo(items)')) + '\nhideVideo;', {
        configRead: key => config[key], location: { hash: '#/' }
    });
    const cards = [
        { tileRenderer: { header: { tileHeaderRenderer: { thumbnailOverlays: [{ thumbnailOverlayResumePlaybackRenderer: { percentDurationWatched: 95 } }] } } } },
        { lockupViewModel: { contentImage: { thumbnailViewModel: { overlays: [{ thumbnailBottomOverlayViewModel: { progressBar: { thumbnailOverlayProgressBarViewModel: { startPercent: 95 } } } }] } } } },
        { other: true }
    ];
    assert.equal(hide(cards), cards);
    config.enableHideWatchedVideos = true;
    assert.deepEqual(Array.from(hide(cards)), [cards[2]]);
});

test('SponsorBlock rejects malformed response schemas while accepting empty and point segments', async()=>{
    const source=fs.readFileSync(path.join(__dirname,'../../mods/features/sponsorblock.js'),'utf8');
    const Handler=vm.runInNewContext(source.slice(source.indexOf('class SponsorBlockHandler'),source.indexOf('// When this global'))+'\nSponsorBlockHandler;',{
        sha256:()=> 'abcd',sponsorblockAPI:'https://example.test',window:{addEventListener(){}},document:{addEventListener(){}},configRead:()=>[],console:{info(){}}
    });
    for(const data of [{},[{videoID:'synthetic',segments:{}}],[{videoID:'synthetic',segments:[{UUID:'bad',category:'sponsor',segment:[20,10]}]}]]) {
        const h=new Handler('synthetic');h.requestSegments=async()=>data;await assert.rejects(h.init(),/Invalid SponsorBlock/);assert.equal(h.availability,'unavailable');
    }
    for(const data of [[],[{videoID:'synthetic',segments:[{UUID:'point',category:'poi_highlight',segment:[10,10]}]}]]) {
        const h=new Handler('synthetic');h.requestSegments=async()=>data;h.attachVideo=h.installManualSkip=h.buildOverlay=()=>{};
        await h.init();assert.equal(h.availability,'available');
    }
});

test('SponsorBlock applies live category changes and cancels disabled handlers before reenabling the same video',async()=>{
    const source=fs.readFileSync(path.join(__dirname,'../../mods/features/sponsorblock.js'),'utf8');
    const settings={enableSponsorBlock:true,enableSponsorBlockSponsor:true,sponsorBlockManualSkips:[]};const timers=new Map();let timer=0,changed;
    const video={currentTime:9,duration:100,paused:false,seeking:false,readyState:4,playbackRate:1,listeners:new Set(),
        addEventListener(type,fn){this.listeners.add(type+':'+fn);},removeEventListener(type,fn){this.listeners.delete(type+':'+fn);}};
    const context={window:{addEventListener(){},removeEventListener(){}},URL,location:{hash:'#/watch?v=synthetic'},
        document:{baseURI:'https://example.test/',addEventListener(){},removeEventListener(){},querySelector:s=>s==='video'?video:{getVideoData:()=>({video_id:'synthetic'})}},
        configRead:key=>settings[key]||false,configChangeEmitter:{addEventListener(type,fn){changed=fn;}},
        console:{info(){},warn(){}},sha256:()=> 'abcd',sponsorblockAPI:'https://example.test',
        setTimeout(fn){timers.set(++timer,fn);return timer;},clearTimeout(id){timers.delete(id);}};
    vm.createContext(context);const boundary=source.indexOf('// When this global');
    vm.runInContext(source.slice(source.indexOf('class SponsorBlockHandler'),boundary)+
        '\nSponsorBlockHandler.prototype.requestSegments=async()=>[{videoID:"synthetic",segments:[{UUID:"test",category:"sponsor",segment:[10,20]}]}];'+
        '\nSponsorBlockHandler.prototype.buildOverlay=SponsorBlockHandler.prototype.installManualSkip=function(){};',context);
    vm.runInContext(source.slice(boundary),context);await new Promise(resolve=>setImmediate(resolve));
    const old=context.window.sponsorblock;old.scheduleSkip();assert.equal(timers.size,1);
    settings.enableSponsorBlockSponsor=false;changed({detail:{key:'enableSponsorBlockSponsor'}});assert.equal(timers.size,0);
    settings.enableSponsorBlockSponsor=true;changed({detail:{key:'enableSponsorBlockSponsor'}});assert.equal(timers.size,1);
    settings.enableSponsorBlock=false;changed({detail:{key:'enableSponsorBlock'}});assert.equal(context.window.sponsorblock,null);assert.equal(timers.size,0);assert.equal(old.active,false);assert.equal(video.listeners.size,0);
    settings.enableSponsorBlock=true;changed({detail:{key:'enableSponsorBlock'}});await new Promise(resolve=>setImmediate(resolve));
    assert.ok(context.window.sponsorblock);assert.notEqual(context.window.sponsorblock,old);assert.equal(context.window.sponsorblock.videoID,'synthetic');
});

test('SponsorBlock remounts markers when ytlr-player is replaced inside ytlr-player-container', () => {
    const source = fs.readFileSync(path.join(__dirname, '../../mods/features/sponsorblock.js'), 'utf8');
    const makeNode = () => ({
        style: { setProperty() {} }, classList: { add() {}, contains: () => true },
        getBoundingClientRect: () => ({ top: 5 }),
        appendChild(child) { child.parentNode = this; }
    });
    const container = makeNode();
    let player = makeNode(), progressBar = makeNode(), observed = null, changed;
    const body = { contains: node => node === container || node === player || node === progressBar };
    const Handler = vm.runInNewContext(source.slice(source.indexOf('class SponsorBlockHandler'), source.indexOf('// When this global')) + '\nSponsorBlockHandler;', {
        document: {
            body, createElement: makeNode,
            querySelector: selector => selector === 'ytlr-player-container' ? container :
                selector === 'ytlr-player' ? player :
                selector === 'ytlr-redux-connect-ytlr-progress-bar' || selector.includes('"slider"') ? progressBar : null
        },
        MutationObserver: class { constructor(fn) { changed = fn; } observe(target) { observed = target; } disconnect() {} },
        console: { info() {} }, barTypes: {}
    });
    const handler = new Handler('synthetic');
    handler.video = { duration: 100 };
    handler.segments = [{ category: 'sponsor', segment: [10, 20] }];
    handler.buildOverlay();
    assert.equal(observed, container);
    assert.equal(handler.segmentsoverlay.parentNode, progressBar);
    // Replacing both ytlr-player and its progress bar must still remount markers.
    player = makeNode(); progressBar = makeNode();
    changed([{ target: container }]);
    assert.equal(handler.segmentsoverlay.parentNode, progressBar);
});

test('SponsorBlock observes ytlr-watch-page when progress bar is outside ytlr-player-container and avoids freezing 0px height', () => {
    const source = fs.readFileSync(path.join(__dirname, '../../mods/features/sponsorblock.js'), 'utf8');
    const makeNode = (classes = []) => {
        const props = {};
        const list = classes.slice();
        return {
            style: {
                props,
                setProperty(k, v) { props[k] = v; this[k] = v; },
                removeProperty(k) { delete props[k]; delete this[k]; }
            },
            classList: {
                get length() { return list.length; },
                add(...items) { items.forEach(item => { if (!list.includes(item)) list.push(item); }); },
                contains: item => list.includes(item),
                [Symbol.iterator]: () => list[Symbol.iterator]()
            },
            getBoundingClientRect: () => ({ left: 0, top: 0, width: 0, height: 0, bottom: 0 }),
            appendChild(child) { child.parentNode = this; }
        };
    };
    let watchPage = makeNode();
    const playerContainer = makeNode();
    const controls = makeNode();
    controls.getBoundingClientRect = () => ({ left: 0, top: 639, width: 1920, height: 240, bottom: 879 });
    let progressBar = makeNode();
    const slider = makeNode(['dySudf', 'MheVmd']);
    // Expose index access on slider.classList to match DOMTokenList.
    slider.classList[0] = 'dySudf'; slider.classList[1] = 'MheVmd';
    watchPage.contains = node => node === progressBar || node === slider || node === controls;
    playerContainer.contains = () => false;
    let observed = null, changed;
    const body = { contains: node => node === watchPage || node === playerContainer || node === progressBar || node === slider };
    watchPage.parentNode = body;
    const targets = new Set();
    const Handler = vm.runInNewContext(source.slice(source.indexOf('class SponsorBlockHandler'), source.indexOf('// When this global')) + '\nSponsorBlockHandler;', {
        document: {
            body, createElement: () => makeNode(),
            querySelector: selector => selector === 'ytlr-watch-page' ? watchPage :
                selector === 'ytlr-player-container' ? playerContainer :
                selector === 'ytlr-redux-connect-ytlr-progress-bar' ? progressBar :
                selector === 'div[idomkey="slider"]' ? slider : null
        },
        MutationObserver: class { constructor(fn) { changed = fn; } observe(target) { targets.add(target); observed = target; } disconnect() { targets.clear(); } },
        console: { info() {} }, barTypes: { intro: { color: '#00ffff', opacity: 0.7 } }
    });
    const handler = new Handler('synthetic');
    handler.video = { duration: 100 };
    handler.segments = [{ category: 'intro', segment: [0, 10] }];
    handler.buildOverlay();
    // Must observe watchPage (not playerContainer which excludes progressBar) and must not freeze 0px height.
    assert.equal(observed, watchPage);
    assert.equal(handler.segmentsoverlay.parentNode, progressBar);
    assert.equal(handler.segmentsoverlay.style.props.height, undefined);
    // When controls appear and idom detaches overlay, observer remounts and aligns it to the visible slider.
    handler.segmentsoverlay.parentNode = null;
    handler.segmentsoverlay.offsetParent = controls;
    slider.getBoundingClientRect = () => ({ left: 96, top: 708, width: 1728, height: 12, bottom: 720 });
    changed([{ target: watchPage }]);
    assert.equal(handler.segmentsoverlay.parentNode, progressBar);
    assert.equal(handler.segmentsoverlay.style.props.left, '96px');
    assert.equal(handler.segmentsoverlay.style.props.top, '69px');
    assert.equal(handler.segmentsoverlay.style.props.width, '1728px');
    assert.equal(handler.segmentsoverlay.style.props.height, '12px');
    assert.ok(targets.has(body));
    watchPage = makeNode();
    watchPage.parentNode = body;
    watchPage.contains = node => node === progressBar;
    progressBar.contains = node => node === progressBar;
    changed([{ target: body }]);
    assert.equal(observed, watchPage);
    progressBar = makeNode();
    changed([{ target: watchPage }]);
    assert.equal(handler.segmentsoverlay.parentNode, progressBar);
});
