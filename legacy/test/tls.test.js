'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const Logger = require('../web/logger');

function setup(mode = 'auto', options = { extendedDiagnostics: true }) {
    const listeners = {}, sent = [], timers = new Set();
    const diagnosticSetting = Object.prototype.hasOwnProperty.call(options, 'extendedDiagnostics') ? options.extendedDiagnostics : true;
    const storage = { value: JSON.stringify({ tlsMode: mode, quicMode: options.quicMode, extendedDiagnostics: diagnosticSetting, collectProblemCDNs: options.collectProblemCDNs, autoCdnFallback: options.autoCdnFallback }),
        getItem(key) { return key === 'ytaf-configuration' ? this.value : this.cdnValue || null; },
        setItem(key, value) { if (key === 'ytaf-configuration') this.value = value; else this.cdnValue = value; } };
    let module;
    const container = {
        addEventListener(type, callback) { listeners[type] = callback; },
        appendChild(embed) { module = embed; },
        removeChild() {},
        getAttribute(name) { return name === 'data-native-youtube-assets' && options.nativeYouTubeAssets ? 'true' : null; }
    };
    const win = { LegacyCDNJournal: require('../web/cdn-journal'), ArrayBuffer, Uint8Array: options.Uint8Array || Uint8Array, navigator: { userAgent: 'Synthetic test' },
        localStorage: storage, addEventListener(type, fn) { if (options.windowListeners) options.windowListeners[type] = fn; },
        document: { createElement(type) {
            if (type === 'embed') return { postMessage: value => sent.push(value) };
            let url;
            return { set href(value) { url = new URL(value, 'https://www.youtube.com/tv'); },
                get href() { return url.href; }, get protocol() { return url.protocol; }, get host() { return url.host; },
                get hostname() { return url.hostname; }, get port() { return url.port; }, get pathname() { return url.pathname; },
                get search() { return url.search; }, get username() { return url.username; }, get password() { return url.password; } };
        } }, XMLHttpRequest: function () { throw new Error('Unexpected system fallback'); } };
    const log = Logger.create(100);
    vm.runInNewContext(fs.readFileSync(path.join(__dirname, '../web/tls-transport.js'), 'utf8'), { window: win, Date: options.Date || Date, setTimeout(callback, ms) {
        if (options.timerSchedules) options.timerSchedules.push(ms);
        if (ms === 30000 && options.startupDeadline) options.startupDeadline(callback);
        if (ms === 8000 && options.probeDeadline) options.probeDeadline(callback);
        if (ms === 7000 && options.cdnStallDeadline) options.cdnStallDeadline(callback);
        const t = setTimeout(() => { timers.delete(t); callback(); }, ms); timers.add(t); return t;
    }, clearTimeout(t) { clearTimeout(t); timers.delete(t); } });
    const transport = win.LegacyTLS.create(container, log);
    transport.install(win);
    function message(value) { listeners.message({ data: value }); }
    if (!options.startupDeadline) message({ type: 'ready', ok: true });
    return { win, transport, sent, log, message, get module() { return module; }, emit(type, event) { listeners[type](event); },
        close() { for (const t of timers) clearTimeout(t); } };
}

test('Late NaCl readiness recovers startup and Restart recreates a crashed module', () => {
    let deadline;
    const env = setup('auto', { startupDeadline: fn => { deadline = fn; } });
    try {
        const original = env.module;
        const ready = { type: 'ready', ok: true };
        deadline();
        assert.equal(env.transport.summary().failed, true);
        env.emit('message', { target: original, data: ready });
        assert.equal(env.transport.summary().failed, false);
        env.emit('crash', { target: original });
        env.emit('message', { target: original, data: ready });
        assert.equal(env.transport.summary().failed, true);
        env.transport.restartFailedModule();
        assert.notEqual(env.module, original);
        const xhr = new env.win.XMLHttpRequest();
        xhr.open('GET', 'https://www.youtube.com/tv'); xhr.send();
        env.emit('message', { target: original, data: ready });
        assert.equal(env.sent.length, 0);
        env.emit('message', { target: env.module, data: ready });
        assert.equal(env.sent[0].type, 'request');
    } finally { env.close(); }
});

test('Upload preparation failure clears the request and a timed-out Blob response stays null', () => {
    const env = setup();
    try {
        const xhr = new env.win.XMLHttpRequest(), events = [];
        for (const type of ['loadstart', 'error', 'timeout', 'loadend']) xhr.addEventListener(type, () => events.push(type));
        xhr.open('POST', 'https://www.youtube.com/test');
        const data = new Uint8Array([1]);
        data.buffer.slice = () => { throw new RangeError('Synthetic allocation failure'); };
        xhr.send(data);
        assert.deepEqual(events, ['loadstart', 'error', 'loadend']);
        assert.equal(xhr.readyState, 4);
        assert.equal(env.win.__legacyXHRMemory().pendingRequests, 0);
        assert.equal(env.sent.length, 0);
        xhr.open('GET', 'https://www.youtube.com/test'); xhr.responseType = 'blob'; xhr.send();
        env.win.Blob = Blob;
        env.message({ type: 'error', id: env.sent[0].id, error: 'timeout' });
        assert.equal(xhr.response, null);
        xhr.open('GET', 'https://www.youtube.com/test'); xhr.send();
        const id = env.sent.at(-1).id;
        env.message({ type: 'headers', id, status: 204, headers: '' });
        env.message({ type: 'done', id });
        assert.equal(xhr.response.size, 0);
    } finally { env.close(); }
});
test('Binary assembly failure releases buffers and reports an XHR error', () => {
    function LimitedBytes(value) {
        if (typeof value === 'number') throw new RangeError('Synthetic allocation failure');
        return new Uint8Array(value);
    }
    LimitedBytes.prototype = Uint8Array.prototype;
    const env = setup('auto', { Uint8Array: LimitedBytes });
    try {
        const xhr = new env.win.XMLHttpRequest(), events = [];
        for (const type of ['error', 'load', 'loadend']) xhr.addEventListener(type, () => events.push(type));
        xhr.open('GET', 'https://media.googlevideo.com/videoplayback'); xhr.responseType = 'arraybuffer'; xhr.send();
        const id = env.sent.at(-1).id;
        env.message({ type: 'headers', id, status: 200, headers: 'Transfer-Encoding: chunked\r\n' });
        for (let i = 0; i < 2; i++) env.message({ type: 'data', id, body: new Uint8Array([1, 2]).buffer });
        assert.doesNotThrow(() => env.message({ type: 'done', id }));
        assert.deepEqual(events, ['error', 'loadend']);
        assert.equal(xhr.readyState, 4); assert.equal(xhr.status, 0); assert.equal(xhr.response, null);
        assert.equal(env.win.__legacyXHRMemory().pendingBytes, 0);
        assert.equal(env.win.__legacyXHRMemory().pendingRequests, 0);
        assert.equal(env.transport.summary().active, 0);
    } finally { env.close(); }
});

test('Bulk cancellation schedules one pump and releases every media slot', () => {
    const timerSchedules=[],env=setup('1.3',{timerSchedules});
    try {
        const requests=Array.from({length:40},()=>env.transport.request('GET','https://media.googlevideo.com/videoplayback',{},new ArrayBuffer(0),()=>{}));
        assert.equal(env.transport.summary().active,4);assert.equal(env.transport.summary().queued,36);
        const before=timerSchedules.length;
        requests.forEach(r=>env.transport.abort(r));
        assert.equal(timerSchedules.length-before,1);
        assert.equal(env.transport.summary().active,0);assert.equal(env.transport.summary().queued,0);
        for(let i=0;i<4;i++)env.transport.request('GET','https://media.googlevideo.com/videoplayback',{},new ArrayBuffer(0),()=>{});
        for(let i=0;i<2;i++)env.transport.request('GET','https://www.youtube.com/api/stats/watchtime',{},new ArrayBuffer(0),()=>{});
        assert.equal(env.transport.summary().active,6);assert.equal(env.transport.summary().queued,0);
    }finally{env.close();}
});

test('Completed XHR abort clears binary and JSON data without firing abort events', () => {
    for(const type of ['arraybuffer','json']) {
        const env=setup();try {
            const xhr=new env.win.XMLHttpRequest();xhr.open('GET','https://example.test/data');xhr.responseType=type;xhr.send();const r=env.sent[0];
            env.message({type:'headers',id:r.id,status:200,headers:'Content-Type: application/json\r\n'});
            env.message({type:'data',id:r.id,body:new TextEncoder().encode('{"ok":true}').buffer});env.message({type:'done',id:r.id});
            assert.ok(xhr.response);let events=0;xhr.onabort=xhr.onloadend=()=>events++;xhr.abort();
            assert.equal(xhr.readyState,0);assert.equal(xhr.status,0);assert.equal(xhr.statusText,'');assert.equal(xhr.responseURL,'');assert.equal(xhr.response,null);
            assert.equal(xhr._body,null);assert.equal(xhr._text,'');assert.equal(xhr._json,null);assert.equal(xhr._chunks.length,0);assert.equal(events,0);
        }finally{env.close();}
    }
});

test('Known-length binary responses fill one buffer and handle missing, encoded and mismatched lengths', () => {
    for(const headers of ['Content-Length: 4\r\n','Content-Length: 2\r\n','Content-Length: 8\r\n',
        'Content-Length: 2\r\nContent-Encoding: gzip\r\n','Content-Length: 2\r\nTransfer-Encoding: chunked\r\n','']) {
        const env=setup();try {
            const xhr=new env.win.XMLHttpRequest();xhr.open('GET','https://example.test/data');xhr.responseType='arraybuffer';xhr.send();const r=env.sent[0];
            env.message({type:'headers',id:r.id,status:200,headers});env.message({type:'data',id:r.id,body:Uint8Array.from([1,2]).buffer});
            const allocated=xhr._body;assert.equal(xhr.response,null);env.message({type:'data',id:r.id,body:Uint8Array.from([3,4]).buffer});assert.equal(xhr.response,null);
            env.message({type:'done',id:r.id});assert.deepEqual(Array.from(new Uint8Array(xhr.response)),[1,2,3,4]);
            assert.match(env.log.read().find(entry=>entry.code==='net.xhr-done').detail,/chunks=2;/);
            if(headers==='Content-Length: 4\r\n'){assert.equal(xhr.response,allocated);assert.equal(xhr._chunks.length,0);}
            assert.equal(env.win.__legacyXHRMemory().pendingBytes,0);
        }finally{env.close();}
    }
});

test('Relative redirects retain the resource path for query and fragment references', async () => {
    for(const [location,expected] of [['?token=new','/dir/videoplayback?token=new'],['#part','/dir/videoplayback?token=old'],['../next','/next']]) {
        const env=setup();try {
            const r=env.transport.request('GET','https://example.test/dir/videoplayback?token=old',{},new ArrayBuffer(0),()=>{});
            env.message({type:'headers',id:r.id,status:302,headers:'Location: '+location+'\r\n'});
            await new Promise(resolve=>setTimeout(resolve,10));const requests=env.sent.filter(r=>r.type==='request');
            assert.equal(requests.at(-1).path,expected);
        }finally{env.close();}
    }
});

test('TLS startup defaults to Auto and preserves all three explicit modes', () => {
    for (const saved of [null, undefined, 'invalid', 'auto', '1.2', '1.3']) {
        const env = setup(saved);
        try {
            const expected = saved === '1.2' || saved === '1.3' ? saved : 'auto';
            assert.equal(env.transport.summary().mode, expected);
            assert.equal(JSON.parse(env.win.localStorage.value).tlsMode, expected);
            const xhr = new env.win.XMLHttpRequest(); xhr.open('GET', 'https://www.youtube.com/tv'); xhr.send();
            assert.equal(env.sent[0].mode, expected);
            env.transport.setMode('auto');
            assert.equal(env.transport.summary().mode, 'auto');
        } finally { env.close(); }
    }
});

test('CDN collection defaults to off, preserves its saved choice and toggles live without losing entries', () => {
    for (const saved of [undefined,false,true]) {
        const env=setup('1.3',{extendedDiagnostics:false,collectProblemCDNs:saved});
        try {
            assert.equal(env.transport.summary().cdnCollecting,saved===true);
            function fail(){const r=env.transport.request('GET','https://media.googlevideo.com/videoplayback',{},new ArrayBuffer(0),()=>{});env.message({type:'error',id:r.id,error:'timeout'});}
            fail();fail();assert.equal(env.transport.summary().cdnProblems,saved===true?1:0);
            env.transport.setCDNCollection(true);fail();
            env.transport.setCDNCollection(false);fail();fail();
            env.transport.setCDNCollection(true);fail();
            assert.equal(env.transport.summary().cdnProblems,saved===true?1:0,'Disabled intervals reset incomplete candidates');
            fail();assert.equal(env.transport.summary().cdnProblems,1);
            env.transport.setCDNCollection(false);fail();
            assert.equal(env.transport.problemCDNs.read().length,1,'Disabling preserves the saved journal');
        } finally {env.close();}
    }
});

test('CDN journal works with extended diagnostics off and excludes HTTP and non-media requests', () => {
    let now=100000;
    const env=setup('1.3',{extendedDiagnostics:false,collectProblemCDNs:true,Date:{now:()=>now}});
    try {
        function fail(url,error){const r=env.transport.request('GET',url,{},new ArrayBuffer(0),()=>{});env.message({type:'error',id:r.id,error});now++;}
        fail('https://www.youtube.com/tv','timeout');fail('https://www.youtube.com/tv','timeout');
        fail('https://media.googlevideo.com/generate_204','timeout');fail('https://media.googlevideo.com/generate_204','timeout');
        assert.equal(env.transport.problemCDNs.read().length,0);
        for(let i=0;i<2;i++){
            const r=env.transport.request('GET','https://media.googlevideo.com/videoplayback',{},new ArrayBuffer(0),()=>{});
            env.message({type:'headers',id:r.id,status:404,headers:''});env.message({type:'done',id:r.id});
        }
        assert.equal(env.transport.problemCDNs.read().length,0);
        fail('https://media.googlevideo.com/videoplayback','SSL - The connection indicated an EOF');
        assert.equal(env.transport.summary().cdnProblems,0);
        fail('https://media.googlevideo.com/videoplayback','SSL - The connection indicated an EOF');
        assert.equal(env.transport.summary().cdnProblems,1);
        assert.equal(env.transport.problemCDNs.read()[0].reason,'tls');
        const media = 'https://other.googlevideo.com/videoplayback';
        fail(media, 'QUIC stream reset');
        assert.equal(env.transport.summary().cdnProblems, 1);
        fail(media, 'QUIC stream reset');
        assert.equal(env.transport.problemCDNs.read()[0].reason, 'quic');
        assert.equal(env.transport.diagnosticsEnabled(),false);
        assert.ok(env.win.localStorage.cdnValue);
    }finally{env.close();}
});

test('CDN journal excludes seek, navigation and short aborts but captures repeated quiet handshake stalls', () => {
    let now=100000;const windowListeners={};
    const env=setup('1.3',{extendedDiagnostics:false,collectProblemCDNs:true,Date:{now:()=>now},windowListeners});
    const video={paused:false,seeking:false};env.win.document.querySelector=()=>video;env.win.location={hash:'#/watch?synthetic'};
    try{
        function start(){const xhr=new env.win.XMLHttpRequest();xhr.open('GET','https://media.googlevideo.com/videoplayback');xhr.responseType='arraybuffer';xhr.send();return xhr;}
        let xhr=start();now+=500;xhr.abort();
        xhr=start();now+=16000;video.seeking=true;xhr.abort();video.seeking=false;
        xhr=start();now+=16000;windowListeners.keydown();xhr.abort();
        now+=4000;xhr=start();now+=16000;env.win.location.hash='#/watch?other';xhr.abort();
        assert.equal(env.transport.problemCDNs.read().length,0);
        for(let i=0;i<2;i++){now+=4000;xhr=start();now+=16000;xhr.abort();}
        assert.equal(env.transport.summary().cdnProblems,1);
        assert.equal(env.transport.problemCDNs.read()[0].reason,'tls-wait');
        env.transport.problemCDNs.clear();
        xhr=start();now+=16000;windowListeners.beforeunload();xhr.abort();
        assert.equal(env.transport.problemCDNs.read().length,0);
    }finally{env.close();}
});

test('Extended diagnostics default to off and preserve an explicit saved choice', () => {
    for (const saved of [undefined, false, true]) {
        const env = setup('1.2', { extendedDiagnostics: saved });
        try {
            assert.equal(env.transport.diagnosticsEnabled(), saved === true);
            const xhr = new env.win.XMLHttpRequest(); xhr.open('GET', 'https://www.youtube.com/tv'); xhr.send();
            assert.equal(env.sent[0].diagnostics, saved === true);
        } finally { env.close(); }
    }
});

test('Extended diagnostics honor the saved setting and can be toggled without interrupting playback', () => {
    const env = setup('1.2', { extendedDiagnostics: false });
    try {
        assert.equal(env.transport.diagnosticsEnabled(), false);
        const xhr = new env.win.XMLHttpRequest(); xhr.open('GET', 'https://media.googlevideo.com/videoplayback'); xhr.send();
        const request = env.sent.at(-1);
        assert.equal(request.diagnostics, false);
        env.transport.inspect(true);
        assert.equal(env.sent.some(m => m.type === 'inspect'), false);
        env.message({ type: 'headers', id: request.id, status: 200, headers: '' });
        env.message({ type: 'data', id: request.id, body: Uint8Array.from([1]).buffer });
        env.message({ type: 'done', id: request.id });
        assert.equal(xhr.readyState, 4); assert.equal(xhr.responseText.length, 1);
        assert.equal(env.log.read().some(e => /^net\./.test(e.code)), false);
        env.transport.setDiagnostics(true);
        xhr.open('GET', 'https://www.youtube.com/tv'); xhr.send();
        assert.equal(env.sent.at(-1).diagnostics, true);
        assert.ok(env.log.read().some(e => e.code === 'net.start'));
        env.transport.setDiagnostics(false);
        assert.equal(env.sent.at(-1).type, 'diagnostic-setting'); assert.equal(env.sent.at(-1).enabled, false);
        const before = env.log.read().length;
        xhr.abort();
        assert.equal(env.log.read().length, before);
        assert.equal(env.transport.summary().active, 0);
    } finally { env.close(); }
});

test('XHR completion diagnostics separate assembly from slow event callbacks and preserve request identity on reentry', () => {
    let now = 1000;
    function MeasuredArray(value) { if (typeof value === 'number') now += 120; return new Uint8Array(value); }
    MeasuredArray.prototype = Uint8Array.prototype;
    const env = setup('1.3', { Date: { now: () => now }, Uint8Array: MeasuredArray });
    try {
        const xhr = new env.win.XMLHttpRequest(); xhr.responseType = 'arraybuffer';
        xhr.open('GET', 'https://media.googlevideo.com/videoplayback'); xhr.send();
        const request = env.sent[0];
        env.message({ type: 'headers', id: request.id, status: 200, headers: '' });
        for (let i = 0; i < 2; i++) env.message({ type: 'data', id: request.id, body: Uint8Array.from([65]).buffer });
        xhr.onprogress = () => { now += 250; };
        xhr.onreadystatechange = () => { if (xhr.readyState === 4) now += 500; };
        xhr.onload = () => { now += 700; };
        xhr.onloadend = () => { now += 110; xhr.open('GET', 'https://www.youtube.com/next'); };
        env.message({ type: 'done', id: request.id });
        const records = env.log.read();
        assert.match(records.find(e => e.code === 'net.xhr-done').detail, /rid=1; id=1; bytes=2; chunks=2; assembleMs=120; elapsedMs=1680/);
        const events = records.filter(e => e.code === 'net.xhr-event');
        assert.equal(events.length, 4);
        assert.ok(events.every(e => e.detail.startsWith('rid=1; id=1;')));
        assert.match(events.find(e => /event=load;/.test(e.detail)).detail, /elapsedMs=700/);
        assert.match(records.find(e => e.code === 'net.xhr-callback' && /event=load;/.test(e.detail)).detail,
            /rid=1; id=1; event=load; index=0; elapsedMs=700/);
        assert.equal(xhr.readyState, 1, 'Logging must preserve reopening from loadend');
    } finally { env.close(); }
});

test('Network diagnostics correlate track, request stages and completion without saving URLs or credentials', () => {
    let now = 1000;
    const env = setup('1.2', { Date: { now: () => now } });
    try {
        const xhr = new env.win.XMLHttpRequest();
        xhr.open('GET', 'https://media.googlevideo.com/videoplayback?itag=140&mime=audio%2Fmp4&token=synthetic-private');
        xhr.setRequestHeader('Authorization', 'Bearer synthetic-private'); xhr.responseType = 'arraybuffer'; xhr.send();
        const request = env.sent[0];
        assert.equal(request.rid, request.id); assert.equal(request.kind, 'audio'); assert.equal(request.itag, 140);
        assert.equal(request.endpoint, 'videoplayback');
        const diagnostic = { id: request.id, rid: request.rid, kind: request.kind, host: request.host, endpoint: request.endpoint,
            phase: 'body', dnsMs: 2, tcpMs: 5, tlsMs: 12, sendMs: 1, headersMs: 50, wireReceived: 100, readCompletions: 3 };
        env.message({ type: 'headers', id: request.id, status: 206, headers: 'Content-Type: audio/mp4\r\n', diagnostic });
        const chunk = Uint8Array.from([1]).buffer;
        for (let i = 0; i < 10; i++) env.message({ type: 'data', id: request.id, body: chunk });
        assert.equal(env.log.read().filter(e => e.code === 'net.first-data').length, 1);
        assert.equal(env.log.read().filter(e => e.code === 'net.progress').length, 0);
        now += 1000; env.message({ type: 'data', id: request.id, body: chunk });
        assert.equal(env.log.read().filter(e => e.code === 'net.progress').length, 1);
        env.message({ type: 'done', id: request.id, diagnostic });
        assert.match(env.log.read().find(e => e.code === 'net.end').detail, /reason=done; bytes=11; status=206/);
        assert.match(env.log.read().find(e => e.code === 'net.timing').detail, /dnsMs=2; tcpMs=5; tlsMs=12/);
        const before = env.log.read().length;
        env.message({ type: 'diagnostics', requests: [diagnostic] }); env.transport.inspect();
        assert.equal(env.log.read().length, before, 'Inspection must not create duplicate lifecycle events');
        env.transport.inspect(true); env.message({ type: 'diagnostics', requests: [diagnostic] });
        assert.match(env.log.read().find(e => e.code === 'net.pending').detail, /kind=audio.*phase=body/);
        const text = JSON.stringify(env.log.read());
        assert.doesNotMatch(text, /synthetic-private|Bearer|https?:|mime=|token=/);

        const api = new env.win.XMLHttpRequest(); api.open('GET', 'https://api/stats/example_ping?private=synthetic-private'); api.send();
        const apiRequest = env.sent.at(-1);
        assert.equal(apiRequest.kind, 'api'); assert.equal(apiRequest.endpoint, 'example_ping');
        api.abort();
        assert.match(env.log.read().filter(e => e.code === 'net.end').at(-1).detail, /host=api; endpoint=example_ping.*reason=abort/);
    } finally { env.close(); }
});

test('Network diagnostics preserve a logical ID across redirects and distinguish XHR timeout from native abort', async () => {
    const env = setup();
    try {
        const xhr = new env.win.XMLHttpRequest(); xhr.open('GET', 'https://www.youtube.com/start'); xhr.send();
        const first = env.sent[0];
        env.message({ type: 'headers', id: first.id, status: 302, headers: 'Location: https://www.youtube.com/next\r\n' });
        await new Promise(resolve => setTimeout(resolve, 10));
        const next = env.sent.filter(m => m.type === 'request').at(-1);
        assert.notEqual(next.id, first.id); assert.equal(next.rid, first.rid);
        xhr.abort();
        const timeout = new env.win.XMLHttpRequest(); timeout.open('GET', 'https://media.googlevideo.com/videoplayback?mime=video%2Fmp4&itag=137');
        timeout.timeout = 5; timeout.send();
        const request = env.sent.filter(m => m.type === 'request').at(-1);
        await new Promise(resolve => setTimeout(resolve, 20));
        assert.match(env.log.read().filter(e => e.code === 'net.end').at(-1).detail, /kind=video.*reason=timeout/);
        env.message({ type: 'error', id: request.id, error: 'abort', diagnostic: {
            id: request.id, rid: request.rid, kind: request.kind, host: request.host, endpoint: request.endpoint, phase: 'tls', tlsMs: 25
        } });
        assert.match(env.log.read().find(e => e.code === 'net.native-end').detail, /kind=video.*phase=tls; reason=abort/);
        assert.equal(env.transport.summary().active, 0);
    } finally { env.close(); }
});

test('Player transport follows successful data for the current media and ignores stale and failed streams', () => {
    const env = setup('1.3');
    try {
        function start(id, mime) {
            const xhr = new env.win.XMLHttpRequest();
            xhr.open('GET', 'https://media.googlevideo.com/videoplayback?id=' + id + '&mime=' + mime);
            xhr.send(); return env.sent[env.sent.length - 1];
        }
        function response(request, tls, status, cipher = 'TLS1-3-CHACHA20-POLY1305-SHA256') {
            env.message({ type: 'tls', id: request.id, tls, cipher, verified: true });
            env.message({ type: 'headers', id: request.id, status, headers: 'Content-Length: 1\r\n' });
            env.message({ type: 'data', id: request.id, body: Uint8Array.from([1]).buffer });
        }
        const old = start('synthetic-old', 'video%2Fmp4');
        assert.equal(old.mode, '1.3');
        response(old, 'TLS 1.3', 200);
        assert.equal(env.transport.summary().video, 'TLS 1.3');
        assert.equal(env.transport.summary().videoCipher, 'TLS1-3-CHACHA20-POLY1305-SHA256');
        env.transport.setMode('1.2');
        const current = start('synthetic-current', 'video%2Fmp4');
        assert.equal(current.mode, '1.2');
        assert.equal(env.transport.summary().video, 'unknown');
        assert.equal(env.transport.summary().videoCipher, 'unknown');
        response(old, 'TLSv1.2', 200);
        assert.equal(env.transport.summary().video, 'unknown');
        response(current, 'TLSv1.3', 206);
        assert.equal(env.transport.summary().video, 'TLS 1.3');
        const audio = start('synthetic-current', 'audio%2Fmp4');
        response(audio, 'TLSv1.2', 200, 'TLS-ECDHE-ECDSA-WITH-AES-128-GCM-SHA256');
        assert.equal(env.transport.summary().audio, 'TLS 1.2');
        assert.equal(env.transport.summary().audioCipher, 'TLS-ECDHE-ECDSA-WITH-AES-128-GCM-SHA256');
        assert.equal(env.transport.summary().videoCipher, 'TLS1-3-CHACHA20-POLY1305-SHA256');
        assert.equal(env.transport.summary().video, 'TLS 1.3');
        const failed = start('synthetic-current', 'video%2Fmp4');
        response(failed, 'TLSv1.2', 403);
        assert.equal(env.transport.summary().video, 'TLS 1.3');
    } finally { env.close(); }
});

test('NaCl XHR carries POST authorization and binary media, reports negotiated TLS separately, and never falls back on a TLS error', () => {
    const env = setup('1.3');
    try {
        const xhr = new env.win.XMLHttpRequest();
        xhr.open('POST', 'https://www.youtube.com/youtubei/v1/player');
        xhr.setRequestHeader('Authorization', 'Bearer synthetic-only');
        xhr.setRequestHeader('Content-Type', 'application/json');
        xhr.send('{"synthetic":true}');
        const request = env.sent[0];
        assert.equal(request.mode, '1.3');
        assert.match(request.headers, /authorization: Bearer synthetic-only/);
        assert.equal(Buffer.from(request.body).toString(), '{"synthetic":true}');
        env.message({ type: 'tls', id: request.id, tls: 'TLSv1.3', verified: true });
        env.message({ type: 'headers', id: request.id, status: 200, statusText: 'OK', headers: 'Content-Type: application/json\r\nSet-Cookie: synthetic-private\r\n' });
        const json = Buffer.from('{"message":"Привет"}');
        env.message({ type: 'data', id: request.id, body: json.buffer.slice(json.byteOffset, json.byteOffset + json.length) });
        env.message({ type: 'done', id: request.id });
        assert.equal(xhr.readyState, 4);
        assert.equal(JSON.parse(xhr.responseText).message, 'Привет');
        assert.equal(xhr.getResponseHeader('set-cookie'), null);

        env.transport.setMode('1.2');
        const video = new env.win.XMLHttpRequest();
        video.open('GET', 'https://media.googlevideo.com/videoplayback?synthetic=1');
        video.responseType = 'arraybuffer'; video.setRequestHeader('Range', 'bytes=0-3'); video.send();
        const media = env.sent[1];
        assert.equal(media.mode, '1.2'); assert.match(media.headers, /range: bytes=0-3/);
        env.message({ type: 'tls', id: media.id, tls: 'TLSv1.2', verified: true });
        env.message({ type: 'headers', id: media.id, status: 206, statusText: 'Partial Content', headers: 'Content-Length: 4\r\n' });
        env.message({ type: 'data', id: media.id, body: Uint8Array.from([0, 255, 128, 3]).buffer });
        env.message({ type: 'done', id: media.id });
        assert.deepEqual(Array.from(new Uint8Array(video.response)), [0, 255, 128, 3]);
        assert.equal(env.transport.summary().api, 'TLS 1.3'); assert.equal(env.transport.summary().video, 'TLS 1.2');
        assert.equal(env.transport.summary().system, 'unknown');

        let errored = false;
        const bad = new env.win.XMLHttpRequest(); bad.open('GET', 'https://invalid.example/'); bad.onerror = () => { errored = true; }; bad.send();
        env.message({ type: 'error', id: env.sent[2].id, error: 'certificate mismatch' });
        assert.equal(errored, true); assert.equal(bad.status, 0);
        assert.doesNotMatch(JSON.stringify(env.log.read()), /synthetic-only|synthetic-private/);
    } finally { env.close(); }
});

test('NaCl redirects keep forced mode, strip cross-host authorization, and an aborted/reopened XHR ignores old results', async () => {
    const env = setup();
    try {
        env.transport.setMode('1.3');
        const xhr = new env.win.XMLHttpRequest(); xhr.open('POST', 'https://www.youtube.com/redirect');
        xhr.setRequestHeader('Authorization', 'Bearer synthetic-only'); xhr.send('synthetic');
        const original = env.sent[0];
        env.message({ type: 'headers', id: original.id, status: 302, headers: 'Location: https://other.example/next\r\n' });
        env.transport.setMode('1.2');
        await new Promise(resolve => setImmediate(resolve));
        await new Promise(resolve => setTimeout(resolve, 10));
        const redirected = env.sent.find(item => item.type === 'request' && item.id !== original.id);
        assert.equal(redirected.mode, '1.3'); assert.equal(redirected.method, 'GET'); assert.equal(redirected.body.byteLength, 0);
        assert.doesNotMatch(redirected.headers, /authorization/i);
        xhr.abort(); assert.ok(env.sent.some(item => item.type === 'abort' && item.id === redirected.id));
        xhr.open('GET', 'https://www.youtube.com/new'); xhr.send();
        env.message({ type: 'done', id: redirected.id });
        assert.equal(xhr.readyState, 1);
        assert.equal(env.sent[env.sent.length - 1].mode, '1.2');

        let reader;
        env.win.Blob = class Blob {};
        env.win.FileReader = class FileReader { constructor() { reader = this; } readAsArrayBuffer() {} };
        const delayed = new env.win.XMLHttpRequest(); delayed.open('POST', 'https://www.youtube.com/old'); delayed.send(new env.win.Blob());
        delayed.abort(); delayed.open('GET', 'https://www.youtube.com/reopened'); delayed.send();
        const count = env.sent.length;
        reader.result = Uint8Array.from([1]).buffer; reader.onload();
        assert.equal(env.sent.length, count, 'An old FileReader must not submit a body into the reopened request');

        // Only a native-confirmed reset before HTTP may replay the body, with its original forced mode.
        env.transport.setMode('1.3');
        const reset = new env.win.XMLHttpRequest(); reset.open('POST', 'https://www.youtube.com/token'); reset.send('synthetic');
        let failed = 0; reset.onerror = () => { failed++; };
        const first = env.sent[env.sent.length - 1];
        env.transport.setMode('1.2');
        env.message({ type: 'error', id: first.id, error: 'TCP read: -2', retryable: true });
        await new Promise(resolve => setTimeout(resolve, 10));
        const retry = env.sent[env.sent.length - 1];
        assert.notEqual(retry.id, first.id); assert.equal(retry.mode, '1.3');
        assert.equal(Buffer.from(retry.body).toString(), 'synthetic'); assert.equal(failed, 0);
        env.message({ type: 'error', id: retry.id, error: 'TCP read: -2', retryable: true });
        assert.equal(failed, 1, 'A second reset must finish with an error');
    } finally { env.close(); }
});

test('Media and API keep reserved slots, API precedes telemetry, and abort releases its slot', async () => {
    const historyEnv = setup();
    try {
        for (const endpoint of ['qoe', 'qoe', 'playback', 'watchtime']) {
            const xhr = new historyEnv.win.XMLHttpRequest();
            xhr.open('GET', 'https://www.youtube.com/api/stats/' + endpoint); xhr.send();
        }
        assert.deepEqual(historyEnv.sent.map(r => r.path), ['/api/stats/qoe', '/api/stats/playback', '/api/stats/watchtime'],
            'A pending telemetry request must not block history; extra telemetry stays queued');
        assert.equal(historyEnv.transport.summary().active, 3);
        assert.equal(historyEnv.transport.summary().queued, 1);
    } finally { historyEnv.close(); }

    const env = setup();
    try {
        const xhrs = [];
        function start(url) { const xhr = new env.win.XMLHttpRequest(); xhr.open('GET', url); xhr.send(); xhrs.push(xhr); }
        for (let i = 0; i < 5; i++) start('https://www.youtube.com/youtubei/v1/browse?synthetic=' + i);
        assert.equal(env.sent.length, 4);
        start('https://www.youtube.com/api/stats/watchtime');
        start('https://media.googlevideo.com/videoplayback?id=synthetic');
        assert.equal(env.sent.length, 5, 'Media must start despite waiting API and telemetry');
        xhrs[0].abort();
        await new Promise(resolve => setTimeout(resolve, 10));
        const dispatched = env.sent.filter(r => r.type === 'request');
        assert.equal(dispatched[5].path, '/youtubei/v1/browse?synthetic=4');
        env.message({type:'done', id:dispatched[1].id});
        await new Promise(resolve => setTimeout(resolve, 10));
        assert.equal(env.sent.filter(r => r.type === 'request')[6].path, '/api/stats/watchtime', 'History traffic must still run');
    } finally { env.close(); }

    const mediaEnv = setup();
    try {
        function start(url) { const xhr = new mediaEnv.win.XMLHttpRequest(); xhr.open('GET', url); xhr.send(); }
        for (let i = 0; i < 6; i++) start('https://media.googlevideo.com/videoplayback?id=synthetic&part=' + i);
        assert.equal(mediaEnv.sent.length, 4, 'Media must leave two slots available for API/history');
        start('https://www.youtube.com/youtubei/v1/player');
        start('https://www.youtube.com/api/stats/watchtime');
        assert.equal(mediaEnv.sent[4].path, '/youtubei/v1/player');
        assert.equal(mediaEnv.sent[5].path, '/api/stats/watchtime');
        assert.equal(mediaEnv.transport.summary().active, 6);
        mediaEnv.message({ type: 'done', id: mediaEnv.sent[0].id });
        await new Promise(resolve => setTimeout(resolve, 10));
        assert.equal(mediaEnv.sent[6].path, '/videoplayback?id=synthetic&part=4', 'Queued media must resume when a media slot is released');
        assert.equal(mediaEnv.transport.summary().active, 6);
        assert.equal(mediaEnv.transport.summary().queued, 1);
    } finally { mediaEnv.close(); }
});

test('Cached JSON response keeps identity and reopening discards the old response', () => {
    const env = setup();
    try {
        const xhr = new env.win.XMLHttpRequest();
        function reply(value) {
            const id = env.sent.filter(r => r.type === 'request').at(-1).id;
            const data = Buffer.from(JSON.stringify(value));
            env.message({type:'headers',id,status:200,headers:'Content-Type: application/json\r\n'});
            env.message({type:'data',id,body:data.buffer.slice(data.byteOffset,data.byteOffset+data.length)});
            env.message({type:'done',id});
        }
        xhr.open('GET','https://www.youtube.com/synthetic'); xhr.responseType = 'json'; xhr.send(); reply({message:'Привет'});
        const first = xhr.response;
        assert.equal(first.message,'Привет'); assert.equal(xhr.response,first);
        xhr.open('GET','https://www.youtube.com/synthetic2'); xhr.send(); reply({message:'second'});
        assert.equal(xhr.response.message,'second'); assert.notEqual(xhr.response,first);
    } finally { env.close(); }
});

test('XHR decodes growing UTF-8 once without prefix copies and reuses a single binary chunk', () => {
    let allocated = 0, now = 1000;
    function TrackedArray(value) { if (typeof value === 'number') allocated += value; return new Uint8Array(value); }
    const env = setup('auto', { Uint8Array: TrackedArray, Date: { now: () => now } });
    try {
        const xhr = new env.win.XMLHttpRequest(); xhr.open('GET', 'https://www.youtube.com/synthetic'); xhr.send();
        const id = env.sent[0].id;
        env.message({ type: 'headers', id, status: 200, headers: '' });
        const decoder = new TextDecoder(); let expected = '';
        for (const chunk of [[239], [187], [191, 65, 208], [150, 240, 159], [152, 128, 255, 226, 66, 226, 130]]) {
            const body = Uint8Array.from(chunk);
            expected += decoder.decode(body, { stream: true }); now += 100;
            env.message({ type: 'data', id, body: body.buffer });
            assert.equal(xhr.responseText, expected, 'Only complete UTF-8 scalars should be visible during loading');
            assert.equal(xhr.responseText, expected);
        }
        env.message({ type: 'done', id }); expected += decoder.decode();
        assert.equal(xhr.responseText, expected, 'Truncated final UTF-8 becomes a replacement character');
        xhr.open('GET', 'https://www.youtube.com/large-text'); xhr.send();
        const next = env.sent.at(-1).id; env.message({ type: 'headers', id: next, status: 200, headers: '' });
        const block = new Uint8Array(256 * 1024).fill(65).buffer;
        for (let i = 0; i < 8; i++) {
            now += 100; env.message({ type: 'data', id: next, body: block });
            assert.equal(xhr.responseText.length, (i + 1) * block.byteLength);
        }
        env.message({ type: 'done', id: next });
        assert.equal(allocated, 0, 'Growing text must not allocate combined byte prefixes, including at DONE');
        xhr.open('GET', 'https://media.googlevideo.com/videoplayback'); xhr.responseType = 'arraybuffer'; xhr.send();
        const binary = env.sent.at(-1).id;
        env.message({ type: 'headers', id: binary, status: 200, headers: '' });
        env.message({ type: 'data', id: binary, body: block });
        assert.equal(xhr.response, null, 'Binary response remains unavailable before DONE');
        env.message({ type: 'done', id: binary });
        assert.equal(xhr.response, block, 'A single complete chunk must not be copied');
    } finally { env.close(); }
});

test('Binary XHR responses belong to the requesting frame, including single-chunk responses', () => {
    const env = setup();
    try {
        const constructors = vm.runInNewContext('({ArrayBuffer, Uint8Array})');
        const frame = Object.assign({}, env.win, constructors);
        env.transport.install(frame);
        constructors.Uint8Array.prototype.set=function(){throw Error('A later compatibility shim must not replace the captured native media copy');};
        for (const pieces of [[new Uint8Array([1, 2]).buffer], [new Uint8Array([1]).buffer, new Uint8Array([2]).buffer]]) {
            const xhr = new frame.XMLHttpRequest();
            xhr.open('GET', 'https://media.googlevideo.com/videoplayback'); xhr.responseType = 'arraybuffer'; xhr.send();
            const id = env.sent.at(-1).id;
            env.message({type:'headers', id, status:200, headers:''});
            pieces.forEach(body => env.message({type:'data', id, body}));
            env.message({type:'done', id});
            assert.ok(xhr.response instanceof constructors.ArrayBuffer);
            assert.deepEqual(Array.from(new constructors.Uint8Array(xhr.response)), [1, 2]);
            assert.equal(xhr.response, xhr.response, 'Repeated reads keep response identity');
        }
    } finally { env.close(); }
});

test('XHR repeats LOADING notifications at bounded frequency and stops old events after reentry', () => {
    let now = 1000;
    const env = setup('auto', { Date: { now: () => now } });
    try {
        const xhr = new env.win.XMLHttpRequest(), events = [];
        xhr.onreadystatechange = () => events.push('state:' + xhr.readyState);
        xhr.onprogress = e => events.push('progress:' + e.loaded);
        xhr.onload = () => events.push('load'); xhr.onloadend = () => events.push('loadend');
        xhr.open('GET', 'https://www.youtube.com/synthetic'); xhr.send();
        const id = env.sent[0].id;
        env.message({ type: 'headers', id, status: 200, headers: 'Content-Length: 33\r\n' });
        for (let i = 0; i < 32; i++) env.message({ type: 'data', id, body: Uint8Array.from([65]).buffer });
        assert.equal(events.filter(e => e.startsWith('progress')).length, 1);
        now += 100; env.message({ type: 'data', id, body: Uint8Array.from([66]).buffer });
        assert.equal(events.filter(e => e === 'state:3').length, 2);
        env.message({ type: 'done', id });
        assert.deepEqual(events.slice(-4), ['progress:33', 'state:4', 'load', 'loadend']);
        assert.equal(xhr.responseText.length, 33);

        // Reopening from LOADING must suppress the old progress and completion.
        xhr.open('GET', 'https://www.youtube.com/old'); xhr.send();
        const old = env.sent.at(-1).id;
        env.message({ type: 'headers', id: old, status: 200, headers: '' });
        xhr.onreadystatechange = () => { if (xhr.readyState === 3) { xhr.open('GET', 'https://www.youtube.com/new'); xhr.send(); } };
        events.length = 0;
        env.message({ type: 'data', id: old, body: Uint8Array.from([67]).buffer });
        env.message({ type: 'done', id: old });
        assert.equal(xhr.readyState, 1); assert.deepEqual(events, ['loadend'], 'Only the aborted request may emit loadend');

        // Reopening from the final progress must also suppress DONE/load/loadend.
        const current = env.sent.at(-1).id;
        events.length = 0;
        xhr.onreadystatechange = null;
        xhr.onprogress = () => { xhr.open('GET', 'https://www.youtube.com/final-new'); xhr.send(); };
        env.message({ type: 'headers', id: current, status: 200, headers: '' });
        env.message({ type: 'done', id: current });
        assert.equal(xhr.readyState, 1); assert.deepEqual(events, ['loadend']);
    } finally { env.close(); }
});

test('Branding stays below history and SponsorBlock and uses one background slot', () => {
    const env = setup();
    try {
        function start(url) { const xhr = new env.win.XMLHttpRequest(); xhr.open('GET', url); xhr.send(); }
        for (let i = 0; i < 10; i++) start('https://sponsor.ajay.app/api/branding?videoID=synthetic-' + i);
        assert.equal(env.sent.length, 1);
        start('https://media.googlevideo.com/videoplayback?id=synthetic');
        start('https://media.googlevideo.com/videoplayback?id=synthetic&mime=audio%2Fmp4');
        start('https://www.youtube.com/api/stats/watchtime');
        start('https://sponsor.ajay.app/api/skipSegments/abcd');
        assert.deepEqual(env.sent.slice(-2).map(r => r.path), ['/api/stats/watchtime', '/api/skipSegments/abcd']);
        assert.equal(env.transport.summary().active, 5); assert.equal(env.transport.summary().queued, 9);
    } finally { env.close(); }
});

test('setDiagnostics and inspect ignore unavailable NaCl module without throwing', () => {
    const env = setup();
    try {
        env.message({ type: 'ready', ok: false, code: -1 });
        env.module.postMessage = undefined;
        assert.doesNotThrow(() => env.transport.setDiagnostics(true));
        assert.deepEqual(Array.from(env.transport.inspect(true)), []);
    } finally { env.close(); }
});

test('NaCl postMessage failure during send releases slot and reports XHR error cleanly', async () => {
    const env = setup();
    try {
        env.module.postMessage = () => { throw new TypeError('module gone'); };
        const xhr = new env.win.XMLHttpRequest(), events = [];
        xhr.onerror = () => events.push('error');
        xhr.onloadend = () => events.push('loadend');
        xhr.open('GET', 'https://www.youtube.com/synthetic');
        assert.doesNotThrow(() => xhr.send());
        assert.equal(env.transport.summary().active, 0);
        assert.equal(env.transport.summary().failed, true);
        await new Promise(resolve => setTimeout(resolve, 10));
        assert.deepEqual(events, ['error', 'loadend']);
        assert.equal(xhr.readyState, 4);
    } finally { env.close(); }
});

test('A lost module cannot strand cancelled, timed out or redirected requests', async () => {
    const env = setup();
    try {
        const events = [];
        const requests = ['abort', 'timeout', 'error'].map(type => {
            const xhr = new env.win.XMLHttpRequest();
            xhr.open('GET', 'https://www.youtube.com/synthetic');
            xhr['on' + type] = () => events.push(type);
            if (type === 'timeout') xhr.timeout = 1;
            xhr.send();
            return xhr;
        });
        const id = env.sent.at(-1).id;
        env.module.postMessage = () => { throw new TypeError('module gone'); };
        requests[0].abort();
        await new Promise(resolve => setTimeout(resolve, 10));
        assert.equal(env.transport.summary().active, 1);
        env.message({ type: 'headers', id, status: 302, headers: 'Location: /new\r\n' });
        await new Promise(resolve => setTimeout(resolve, 10));
        assert.equal(env.transport.summary().active, 0);
        assert.deepEqual(events, ['abort', 'timeout', 'error']);
    } finally { env.close(); }
});

test('Auto probes skip non-images and retry when the image body stalls after headers', () => {
    let deadline;
    const env = setup('auto', { probeDeadline: fn => { deadline = fn; } });
    try {
        const images = [];
        env.win.Image = class { constructor() { images.push(this); } };
        env.message({ type: 'proxy-ready', ok: true, port: 45123, secret: 'deadbeef01234567' });
        const html = '<link href="https://www.gstatic.com/a.css?v=1"><img src="https://www.gstatic.com/b.jpg">';
        env.transport.rewriteAssetUrls(html);
        assert.equal(images[0].src, 'https://www.gstatic.com/b.jpg');
        images[0].onerror();
        const id = env.sent.at(-1).id;
        env.message({ type: 'headers', id, status: 200, headers: 'content-type: image/jpeg\r\n' });
        deadline();
        assert.equal(env.transport.summary().active, 0);
        env.transport.rewriteAssetUrls(html);
        assert.equal(images.length, 2);
        env.transport.setAssetProxy('off');
        env.transport.setAssetProxy('auto');
        env.message({ type: 'proxy-ready', ok: true, port: 45124, secret: 'abcdef0123456789' });
        images[1].onerror();
        assert.equal(env.transport.summary().active, 0);
    } finally { env.close(); }
});

test('Native YouTube startup loads scripts and thumbnails immediately and respects Off', () => {
    const env = setup('auto', { nativeYouTubeAssets: true });
    try {
        const ready = { type: 'proxy-ready', ok: true, port: 45123, secret: '0123456789abcdef' };
        const base = 'http://127.0.0.1:45123/0123456789abcdef/https/';
        const html = '<script src="/s/_/kabuki/base.js"></script>';
        const image = 'https://i.ytimg.com/vi/test/default.jpg?size=120';
        const proxiedImage = base + 'i.ytimg.com/vi/test/default.jpg?size=120';
        assert.equal(env.transport.rewriteHtml(html), html);
        env.message(ready);
        assert.equal(env.transport.rewriteHtml(html), '<script src="' + base + 'www.youtube.com/s/_/kabuki/base.js"></script>');
        assert.equal(env.transport.proxyUrl(image), proxiedImage);
        assert.equal(env.transport.proxyUrl('https://www.gstatic.com/icon.png'), 'https://www.gstatic.com/icon.png');
        env.transport.setAssetProxy('on');
        env.transport.setAssetProxy('auto');
        assert.equal(env.transport.proxyUrl(image), proxiedImage);
        assert.equal(env.transport.proxyUrl('/s/player/test/base.js'), base + 'www.youtube.com/s/player/test/base.js');
        env.transport.setAssetProxy('off');
        env.message(ready);
        assert.equal(env.transport.rewriteHtml(html), html);
        assert.equal(env.transport.proxyUrl(image), image);
        env.transport.setAssetProxy('auto');
        assert.equal(env.transport.proxyUrl(image), image);
        env.message(ready);
        assert.equal(env.transport.proxyUrl(image), proxiedImage);
    } finally { env.close(); }
});

test('Local TLS proxy supports Auto per-host promotion, Always, and Off modes while hiding secret', () => {
    const env = setup();
    try {
        // Before proxy-ready: passthrough fallback.
        assert.equal(env.transport.proxyUrl('https://i.ytimg.com/vi/abc/hqdefault.jpg'), 'https://i.ytimg.com/vi/abc/hqdefault.jpg');
        assert.equal(env.transport.summary().proxy, false);
        assert.equal(env.transport.summary().proxyMode, 'auto');

        env.message({ type: 'proxy-ready', ok: true, port: 45123, secret: 'deadbeef01234567' });
        assert.equal(env.transport.summary().proxy, true);
        assert.equal(JSON.stringify(env.transport.summary()).includes('deadbeef'), false);
        assert.equal(JSON.stringify(env.log.read()).includes('deadbeef'), false);

        const base = 'http://127.0.0.1:45123/deadbeef01234567/https/';

        // In Auto mode before any probe fails, URLs stay direct.
        assert.equal(env.transport.proxyUrl('https://i.ytimg.com/vi/abc/hqdefault.jpg'), 'https://i.ytimg.com/vi/abc/hqdefault.jpg');
        assert.equal(env.transport.proxyUrl('/s/player/abc/base.js'), '/s/player/abc/base.js');

        // Auto probe: gstatic succeeds directly; ytimg fails directly and passes NaCl image verification -> promotes ONLY ytimg.
        const probedImages = [];
        env.win.Image = class MockImage {
            constructor() { this.naturalWidth = 0; this.complete = false; this._src = ''; }
            get src() { return this._src; }
            set src(v) {
                this._src = v;
                if (!v) return;
                probedImages.push({ img: this, url: v });
            }
        };
        const promoted = [];
        const unsub = env.transport.onProxyPromote(g => promoted.push(g));
        const sampleJson = '{"a":"https://www.gstatic.com/icon.png","b":"https://i.ytimg.com/vi/abc/hqdefault.jpg?sqp=1\\u0026rs=2"}';
        assert.equal(env.transport.rewriteAssetUrls(sampleJson), sampleJson);
        assert.equal(probedImages.length, 2);

        const gstaticProbe = probedImages.find(p => p.url.includes('www.gstatic.com'));
        const ytimgProbe = probedImages.find(p => p.url.includes('i.ytimg.com'));
        assert.equal(ytimgProbe.url, 'https://i.ytimg.com/vi/abc/hqdefault.jpg?sqp=1&rs=2');

        gstaticProbe.img.naturalWidth = 32; gstaticProbe.img.complete = true; gstaticProbe.img.onload();
        ytimgProbe.img.onerror();
        const verifyReq = env.sent.filter(m => m.type === 'request').at(-1);
        assert.equal(verifyReq.host, 'i.ytimg.com');
        env.message({ type: 'headers', id: verifyReq.id, status: 200, headers: 'content-type: image/jpeg\r\n' });
        env.message({ type: 'done', id: verifyReq.id });

        assert.deepEqual(promoted, ['ytimg']);
        assert.deepEqual(Array.from(env.transport.summary().proxyPromoted), ['ytimg']);
        assert.equal(env.transport.proxyUrl('https://i.ytimg.com/vi/abc/hqdefault.jpg?sqp=1'), base + 'i.ytimg.com/vi/abc/hqdefault.jpg?sqp=1');
        assert.equal(env.transport.proxyUrl('https://www.gstatic.com/icon.png'), 'https://www.gstatic.com/icon.png');

        // Auto script fallback promotes youtube_s once.
        assert.equal(env.transport.promoteScriptsForAuto(), true);
        assert.equal(env.transport.promoteScriptsForAuto(), false);
        env.transport.setAssetProxy('auto');
        assert.equal(env.transport.proxyUrl('https://i.ytimg.com/icon.jpg'), base + 'i.ytimg.com/icon.jpg');
        assert.equal(env.transport.proxyUrl('/s/player/abc/base.js'), base + 'www.youtube.com/s/player/abc/base.js');
        unsub();

        // Always ('on') mode proxies all allowlisted assets and HTML scripts immediately.
        env.transport.setAssetProxy('on');
        assert.equal(env.transport.summary().proxyMode, 'on');
        assert.equal(env.transport.proxyUrl('https://www.gstatic.com/icon.png'), base + 'www.gstatic.com/icon.png');
        assert.equal(env.transport.proxyUrl('https://www.youtube.com/watch?v=123'), 'https://www.youtube.com/watch?v=123');
        assert.equal(env.transport.proxyUrl('https://rr1.googlevideo.com/videoplayback?id=1'), 'https://rr1.googlevideo.com/videoplayback?id=1');
        assert.equal(env.transport.proxyUrl('https://static.doubleclick.net/instream/ad_status.js'), 'https://static.doubleclick.net/instream/ad_status.js');

        const html = '<script src="/s/player/x/base.js"></script><script src="https://static.doubleclick.net/a.js"></script><link rel="stylesheet" href="/s/_/kabuki/a.css"><div style="background-image:url(https://i.ytimg.com/vi/x/0.jpg)"></div>';
        const rewrittenHtml = env.transport.rewriteHtml(html);
        assert.ok(rewrittenHtml.includes('src="' + base + 'www.youtube.com/s/player/x/base.js"'));
        assert.ok(rewrittenHtml.includes('src="https://static.doubleclick.net/a.js"'));
        assert.ok(rewrittenHtml.includes('href="' + base + 'www.youtube.com/s/_/kabuki/a.css"'));
        assert.ok(rewrittenHtml.includes('url(' + base + 'i.ytimg.com/vi/x/0.jpg)'));
        assert.equal(env.transport.rewriteHtml(rewrittenHtml), rewrittenHtml);

        // JSON response on /youtubei/v1/ rewrites plain + escaped asset URLs without touching googlevideo/API URLs.
        const xhr = new env.win.XMLHttpRequest();
        xhr.open('POST', 'https://www.youtube.com/youtubei/v1/browse');
        xhr.send('{}');
        const id = env.sent.filter(m => m.type === 'request').at(-1).id;
        env.message({ type: 'headers', id, status: 200, headers: 'content-type: application/json\r\n' });
        const payload = JSON.stringify({
            thumb: 'https://i.ytimg.com/vi/a/hqdefault.jpg?sqp=1',
            avatar: 'https://yt3.ggpht.com/ytc/abc=s88',
            media: 'https://rr1.googlevideo.com/videoplayback?id=1',
            spec: 'https://i.ytimg.com/sb/a/storyboard3_L$L/$N.jpg?sqp=1|48#27'
        }).replace('https://yt3.ggpht.com/ytc/', 'https:\\/\\/yt3.ggpht.com\\/ytc\\/');
        const buf = Buffer.from(payload);
        env.message({ type: 'data', id, body: buf.buffer.slice(buf.byteOffset, buf.byteOffset + buf.byteLength) });
        env.message({ type: 'done', id });
        const parsed = JSON.parse(xhr.responseText);
        assert.equal(parsed.thumb, base + 'i.ytimg.com/vi/a/hqdefault.jpg?sqp=1');
        assert.equal(parsed.avatar, base + 'yt3.ggpht.com/ytc/abc=s88');
        assert.equal(parsed.media, 'https://rr1.googlevideo.com/videoplayback?id=1');
        assert.equal(parsed.spec, base + 'i.ytimg.com/sb/a/storyboard3_L$L/$N.jpg?sqp=1|48#27');

        env.message({ type: 'proxy-stats', completed: 5, errors: 0, tls: 'TLSv1.3' });
        assert.equal(env.transport.summary().proxyTls, 'TLS 1.3');
        assert.equal(env.transport.summary().proxyCompleted, 5);

        // Off mode stops native listener and restores direct URLs; switching back to auto restarts it.
        env.transport.setAssetProxy('off');
        assert.equal(env.transport.summary().proxy, false);
        assert.equal(env.transport.summary().proxyMode, 'off');
        assert.equal(env.transport.proxyUrl(parsed.thumb), JSON.parse(payload).thumb);
        assert.deepEqual(JSON.parse(env.transport.rewriteAssetUrls(xhr.responseText)), JSON.parse(payload));
        assert.equal(env.transport.rewriteAssetUrls('url(' + parsed.spec + ')'), 'url(' + JSON.parse(payload).spec + ')');
        assert.equal(env.transport.proxyUrl('https://i.ytimg.com/vi/abc/hqdefault.jpg'), 'https://i.ytimg.com/vi/abc/hqdefault.jpg');
        assert.deepEqual({ ...env.sent.at(-1) }, { type: 'proxy-enable', enabled: false });

        env.transport.setAssetProxy('auto');
        assert.equal(env.transport.summary().proxyMode, 'auto');
        assert.deepEqual({ ...env.sent.at(-1) }, { type: 'proxy-enable', enabled: true, mode: 'auto' });
        env.message({ type: 'proxy-ready', ok: true, port: 45124, secret: 'abcdef0123456789' });
        env.transport.setAssetProxy('on');
        assert.equal(env.transport.proxyUrl(parsed.thumb), 'http://127.0.0.1:45124/abcdef0123456789/https/i.ytimg.com/vi/a/hqdefault.jpg?sqp=1');
    } finally { env.close(); }
});

test('Read-only YouTube GET/browse retries TCP read -2 before headers while mutations do not', async () => {
    const env = setup();
    try {
        const reqs = () => env.sent.filter(m => m.type === 'request');

        // Read-only POST /youtubei/v1/browse retries TCP read -2 before headers even when retryable=false.
        const browse = new env.win.XMLHttpRequest();
        let browseLoaded = false;
        browse.onload = () => { browseLoaded = true; };
        browse.open('POST', 'https://www.youtube.com/youtubei/v1/browse');
        browse.send('{}');
        assert.equal(reqs().length, 1);

        env.message({ type: 'error', id: reqs().at(-1).id, error: 'TCP read: -2', retryable: false });
        await new Promise(resolve => setTimeout(resolve, 20));
        assert.equal(reqs().length, 2);

        env.message({ type: 'error', id: reqs().at(-1).id, error: 'TCP read: -2', retryable: false });
        await new Promise(resolve => setTimeout(resolve, 320));
        assert.equal(reqs().length, 3);

        const thirdId = reqs().at(-1).id;
        env.message({ type: 'headers', id: thirdId, status: 200, headers: '' });
        env.message({ type: 'done', id: thirdId });
        assert.equal(browseLoaded, true);

        // Mutation POST must NOT retry when retryable=false.
        const mut = new env.win.XMLHttpRequest();
        let mutFailed = false;
        mut.onerror = () => { mutFailed = true; };
        mut.open('POST', 'https://www.youtube.com/youtubei/v1/browse/edit_playlist');
        mut.send('{}');
        const beforeMut = reqs().length;
        env.message({ type: 'error', id: reqs().at(-1).id, error: 'TCP read: -2', retryable: false });
        await new Promise(resolve => setTimeout(resolve, 20));
        assert.equal(mutFailed, true);
        assert.equal(reqs().length, beforeMut);

        // Read-only settings/account endpoints retry pre-header TCP write/truncated drops, while set_setting does not.
        const getSet = new env.win.XMLHttpRequest();
        let getSetLoaded = false;
        getSet.onload = () => { getSetLoaded = true; };
        getSet.open('POST', 'https://www.youtube.com/youtubei/v1/get_setting');
        getSet.send('{}');
        const beforeGetSet = reqs().length;
        env.message({ type: 'error', id: reqs().at(-1).id, error: 'TCP write: -2', retryable: false });
        await new Promise(resolve => setTimeout(resolve, 20));
        assert.equal(reqs().length, beforeGetSet + 1);
        env.message({ type: 'error', id: reqs().at(-1).id, error: 'Truncated HTTP response', retryable: false });
        await new Promise(resolve => setTimeout(resolve, 320));
        assert.equal(reqs().length, beforeGetSet + 2);
        env.message({ type: 'headers', id: reqs().at(-1).id, status: 200, headers: '' });
        env.message({ type: 'done', id: reqs().at(-1).id });
        assert.equal(getSetLoaded, true);

        const setSet = new env.win.XMLHttpRequest();
        let setSetFailed = false;
        setSet.onerror = () => { setSetFailed = true; };
        setSet.open('POST', 'https://www.youtube.com/youtubei/v1/account/set_setting');
        setSet.send('{}');
        const beforeSetSet = reqs().length;
        env.message({ type: 'error', id: reqs().at(-1).id, error: 'TCP write: -2', retryable: false });
        await new Promise(resolve => setTimeout(resolve, 20));
        assert.equal(setSetFailed, true);
        assert.equal(reqs().length, beforeSetSet);

        // Aborting during backoff cancels the pending retry timer.
        const xhr2 = new env.win.XMLHttpRequest();
        xhr2.open('GET', 'https://www.youtube.com/tv');
        xhr2.send();
        const beforeAbort = reqs().length;
        env.message({ type: 'error', id: reqs().at(-1).id, error: 'TCP read: -2', retryable: true });
        await new Promise(resolve => setTimeout(resolve, 20));
        env.message({ type: 'error', id: reqs().at(-1).id, error: 'TCP read: -2', retryable: true });
        xhr2.abort();
        await new Promise(resolve => setTimeout(resolve, 320));
        assert.equal(reqs().length, beforeAbort + 1);
    } finally { env.close(); }
});

test('CDN codes, redirect labels, automatic mn fallback, pinning and manual switchServer work cleanly', async () => {
    let stallCallback = null;
    const env = setup('auto', { extendedDiagnostics: false, cdnStallDeadline: fn => { stallCallback = fn; } });
    try {
        const reqs = () => env.sent.filter(m => m.type === 'request');
        const t = env.transport;

        // Decode all GGC sn- formats and build fallback host URLs.
        assert.equal(t.cdnCode('rr1---sn-aigzrnse.googlevideo.com'), 'LHR');
        assert.equal(t.cdnCode('rr6---sn-jvhnu5g-n8vk.googlevideo.com'), 'SVO');
        assert.equal(t.cdnCode('rr3---sn-aj4g55-51.googlevideo.com'), 'FRA');
        assert.equal(t.cdnCode('rr4---sn-2oh0j5-5w.googlevideo.com'), 'MUC');
        assert.equal(t.cdnCode('https://rr2---sn-u15hn5-c5.googlevideo.com/videoplayback?itag=248'), 'AMS');
        assert.equal(t.cdnCode('rr2---sn-invalid.googlevideo.com'), '');
        assert.equal(t.cdnTag({ host: 'rr6---sn-jvhnu5g-n8vk.googlevideo.com', baseHost: 'rr4---sn-u14g55-c8.googlevideo.com' }), 'FRA\u2192SVO');
        assert.equal(t.fallbackHostUrl('https://rr4---sn-u14g55-c8.googlevideo.com/videoplayback?fvip=5&mn=sn-u14g55-c8%2Csn-u15hn5-c5&itag=248'),
            'https://rr5---sn-u15hn5-c5.googlevideo.com/videoplayback?fvip=5&mn=sn-u14g55-c8%2Csn-u15hn5-c5&itag=248&fallback_count=1');
        assert.equal(t.fallbackHostUrl('https://rr2---sn-a.googlevideo.com/videoplayback?mn=sn-a,sn-b&fallback_count=1'),
            'https://rr2---sn-b.googlevideo.com/videoplayback?mn=sn-a,sn-b&fallback_count=2');
        assert.equal(t.fallbackHostUrl('https://example.test/videoplayback?mn=sn-a,sn-b'), '');
        assert.equal(t.summary().autoCdnFallback, true);

        // 1. Cross-host 302 redirect resets stale TLS and displays base->cur CDN label.
        const url1 = 'https://rr4---sn-u14g55-c8.googlevideo.com/videoplayback?id=vid1&fvip=2&mn=sn-u14g55-c8%2Csn-u15hn5-c5&itag=248&mime=video%2Fwebm';
        const xhr1 = new env.win.XMLHttpRequest(); xhr1.open('GET', url1); xhr1.send();
        const r1 = reqs().at(-1);
        env.message({ type: 'tls', id: r1.id, tls: 'TLSv1.3', verified: true, cipher: 'A' });
        env.message({ type: 'headers', id: r1.id, status: 302, headers: 'Location: https://rr6---sn-jvhnu5g-n8vk.googlevideo.com/videoplayback?id=vid1&itag=248\r\n' });
        await new Promise(resolve => setTimeout(resolve, 10));
        const r1b = reqs().at(-1);
        assert.equal(r1b.host, 'rr6---sn-jvhnu5g-n8vk.googlevideo.com');
        env.message({ type: 'tls', id: r1b.id, tls: 'TLSv1.2', verified: true, cipher: 'B' });
        env.message({ type: 'headers', id: r1b.id, status: 206, headers: 'Content-Type: video/webm\r\n' });
        env.message({ type: 'data', id: r1b.id, body: Uint8Array.from([1, 2]).buffer });
        env.message({ type: 'done', id: r1b.id });
        assert.equal(t.summary().video, 'TLS 1.2');
        assert.equal(t.summary().cdnLabel, 'FRA\u2192SVO');

        // 2. Auto fallback on pre-header stall (7s) switches to mn[1] and pins backup host for subsequent chunks.
        const url2 = 'https://rr4---sn-aj4g55-51.googlevideo.com/videoplayback?id=vid2&fvip=2&mn=sn-aj4g55-51%2Csn-u15hn5-c5&itag=248&mime=video%2Fwebm';
        stallCallback = null;
        const xhr2 = new env.win.XMLHttpRequest(); let loaded2 = false; xhr2.onload = () => { loaded2 = true; };
        xhr2.open('GET', url2); xhr2.send();
        assert.equal(reqs().at(-1).host, 'rr4---sn-aj4g55-51.googlevideo.com');
        assert.equal(typeof stallCallback, 'function');
        stallCallback();
        await new Promise(resolve => setTimeout(resolve, 10));
        const r2b = reqs().at(-1);
        assert.equal(r2b.host, 'rr2---sn-u15hn5-c5.googlevideo.com');
        assert.equal(r2b.freshConnection, true);
        assert.match(r2b.path, /fallback_count=1/);
        env.message({ type: 'tls', id: r2b.id, tls: 'TLSv1.3', verified: true, cipher: 'A' });
        env.message({ type: 'headers', id: r2b.id, status: 206, headers: 'Content-Type: video/webm\r\n' });
        env.message({ type: 'data', id: r2b.id, body: Uint8Array.from([3, 4]).buffer });
        env.message({ type: 'done', id: r2b.id });
        assert.equal(loaded2, true);
        assert.equal(t.summary().cdnLabel, 'AMS');
        const switchEntry = env.log.read().find(e => e.code === 'cdn.switch');
        assert.ok(switchEntry && /cdn=fra>ams/.test(switchEntry.detail));
        assert.doesNotMatch(JSON.stringify(env.log.read()), /sn-aj4g55-51|sn-u15hn5-c5/);

        // Next chunk (even with a different rrN prefix & new ei) immediately uses the sn-node pin.
        const url2Reload = 'https://rr1---sn-aj4g55-51.googlevideo.com/videoplayback?ei=new1&fvip=2&mn=sn-aj4g55-51%2Csn-u15hn5-c5&itag=248&mime=video%2Fwebm';
        const xhr2Next = new env.win.XMLHttpRequest(); xhr2Next.open('GET', url2Reload); xhr2Next.send();
        assert.equal(reqs().at(-1).host, 'rr2---sn-u15hn5-c5.googlevideo.com');
        assert.equal(reqs().at(-1).freshConnection, false, 'Later chunks can reuse the backup connection');
        assert.equal(t.summary().cdnSwitched, true);
        xhr2Next.abort();

        // 3. Auto fallback on HTTP 503 switches transparently; disabling autoCdnFallback turns it off.
        const url3 = 'https://rr4---sn-2oh0j5-5w.googlevideo.com/videoplayback?id=vid3&fvip=1&mn=sn-2oh0j5-5w%2Csn-aigzrnse&itag=248';
        const xhr3 = new env.win.XMLHttpRequest(); let loaded3 = false; xhr3.onload = () => { loaded3 = true; };
        xhr3.open('POST', url3); xhr3.send(Uint8Array.from([9]));
        const r3 = reqs().at(-1);
        env.message({ type: 'headers', id: r3.id, status: 503, headers: '' });
        await new Promise(resolve => setTimeout(resolve, 10));
        const r3b = reqs().at(-1);
        assert.equal(r3b.host, 'rr1---sn-aigzrnse.googlevideo.com');
        env.message({ type: 'headers', id: r3b.id, status: 200, headers: '' });
        env.message({ type: 'data', id: r3b.id, body: Uint8Array.from([5]).buffer });
        env.message({ type: 'done', id: r3b.id });
        assert.equal(loaded3, true);
        assert.equal(t.summary().cdnLabel, 'LHR');

        t.setAutoCdnFallback(false);
        assert.equal(t.summary().autoCdnFallback, false);
        const xhr3Off = new env.win.XMLHttpRequest(); let statusOff = 0; xhr3Off.onload = () => { statusOff = xhr3Off.status; };
        xhr3Off.open('GET', url3); xhr3Off.send();
        assert.equal(reqs().at(-1).host, 'rr4---sn-2oh0j5-5w.googlevideo.com', 'Disabling auto fallback clears auto pins');
        env.message({ type: 'headers', id: reqs().at(-1).id, status: 503, headers: '' });
        env.message({ type: 'done', id: reqs().at(-1).id });
        assert.equal(statusOff, 503);

        // 4. Manual switchServer works even when auto fallback is off: 1st switches in-flight to backup, 2nd requests refresh.
        const url4 = 'https://rr4---sn-u14g55-c8.googlevideo.com/videoplayback?id=vid4&fvip=2&mn=sn-u14g55-c8%2Csn-u15hn5-c5&itag=248';
        const xhr4 = new env.win.XMLHttpRequest(); xhr4.open('GET', url4); xhr4.send();
        assert.equal(reqs().at(-1).host, 'rr4---sn-u14g55-c8.googlevideo.com');
        const res1 = t.switchServer();
        assert.equal(res1.action, 'backup');
        assert.equal(res1.switchedInFlight, 1);
        assert.equal(res1.targetCdn, 'AMS');
        await new Promise(resolve => setTimeout(resolve, 10));
        assert.equal(reqs().at(-1).host, 'rr2---sn-u15hn5-c5.googlevideo.com');
        xhr4.abort();

        const res2 = t.switchServer();
        assert.equal(res2.action, 'refresh');
        const xhr4After = new env.win.XMLHttpRequest(); xhr4After.open('GET', url4); xhr4After.send();
        assert.equal(reqs().at(-1).host, 'rr4---sn-u14g55-c8.googlevideo.com', 'Refresh clears manual pin');
        xhr4After.abort();

        // 5. If active delivery is already in the same PoP as backupHost (e.g. SABR redirect), switchServer skips backup and refreshes.
        const url5 = 'https://rr2---sn-aigzrnse.googlevideo.com/videoplayback?id=vid5&fvip=4&mn=sn-aigzrnse%2Csn-aj4g55-51&itag=248';
        const xhr5 = new env.win.XMLHttpRequest(); xhr5.open('GET', url5); xhr5.send();
        const r5 = reqs().at(-1);
        env.message({ type: 'headers', id: r5.id, status: 302, headers: 'Location: https://rr4---sn-u14g55-c8.googlevideo.com/videoplayback?id=vid5&itag=248\r\n' });
        await new Promise(resolve => setTimeout(resolve, 10));
        const r5b = reqs().at(-1);
        env.message({ type: 'headers', id: r5b.id, status: 200, headers: 'Content-Type: video/webm\r\n' });
        env.message({ type: 'data', id: r5b.id, body: Uint8Array.from([7]).buffer });
        env.message({ type: 'done', id: r5b.id });
        assert.equal(t.summary().cdnLabel, 'LHR\u2192FRA');
        assert.equal(t.switchServer().action, 'refresh');
    } finally { env.close(); }
});

test('QUIC/HTTP3 modes, status labels, proxy stats, and safe retry rules work cleanly', async () => {
    const defEnv = setup('auto');
    try {
        assert.equal(defEnv.transport.summary().quicMode, 'fallback');
        assert.equal(defEnv.sent.some(m => m.type === 'quic-mode'), false);
    } finally { defEnv.close(); }

    const env = setup('auto', { quicMode: 'prefer' });
    try {
        const reqs = () => env.sent.filter(m => m.type === 'request');
        assert.equal(env.transport.summary().quicMode, 'prefer');
        assert.deepEqual({ ...env.sent[0] }, { type: 'quic-mode', quicMode: 'prefer' });

        // QUIC/H3 labels propagate cleanly across API, video, audio, and local proxy without mangling.
        assert.equal(env.transport.summary().quicAvailable, false);
        env.message({ type: 'quic-ready', ok: true });
        assert.equal(env.transport.summary().quicAvailable, true);

        env.transport.setQuicMode('fallback');
        assert.equal(env.transport.summary().quicMode, 'fallback');
        assert.deepEqual({ ...env.sent.at(-1) }, { type: 'quic-mode', quicMode: 'fallback' });

        env.transport.setQuicMode('prefer');
        assert.equal(env.transport.summary().quicMode, 'prefer');
        assert.deepEqual({ ...env.sent.at(-1) }, { type: 'quic-mode', quicMode: 'prefer' });

        const apiXhr = new env.win.XMLHttpRequest();
        apiXhr.open('POST', 'https://www.youtube.com/youtubei/v1/player');
        apiXhr.send('{"videoId":"test"}');
        const apiReq = reqs().at(-1);
        assert.equal(apiReq.quicMode, 'prefer');
        env.message({ type: 'tls', id: apiReq.id, tls: 'QUIC/H3', cipher: 'TLS_AES_128_GCM_SHA256', verified: true, reused: false, handshakeMs: 42 });
        env.message({ type: 'headers', id: apiReq.id, status: 200, headers: 'content-type: application/json\r\n' });
        env.message({ type: 'done', id: apiReq.id });
        assert.equal(env.transport.summary().api, 'QUIC/H3');
        assert.equal(env.transport.summary().apiCipher, 'TLS_AES_128_GCM_SHA256');

        const vidXhr = new env.win.XMLHttpRequest();
        vidXhr.open('POST', 'https://rr1---sn-aigzrnse.googlevideo.com/videoplayback?id=qvid1&mime=video%2Fmp4');
        vidXhr.send(Uint8Array.from([1, 2, 3, 4]));
        const vidReq = reqs().at(-1);
        assert.equal(vidReq.quicMode, 'prefer');
        env.message({ type: 'tls', id: vidReq.id, tls: 'QUIC/H3', cipher: 'TLS_CHACHA20_POLY1305_SHA256', verified: true, reused: true, handshakeMs: 0 });
        env.message({ type: 'headers', id: vidReq.id, status: 200, headers: 'content-type: video/mp4\r\n' });
        env.message({ type: 'data', id: vidReq.id, body: Uint8Array.from([5, 6]).buffer });
        env.message({ type: 'done', id: vidReq.id });
        assert.equal(env.transport.summary().video, 'QUIC/H3');
        assert.equal(env.transport.summary().videoCipher, 'TLS_CHACHA20_POLY1305_SHA256');

        env.message({ type: 'proxy-ready', ok: true, port: 45125, secret: '0123456789abcdef' });
        env.message({ type: 'proxy-stats', completed: 3, errors: 0, tls: 'QUIC/H3' });
        assert.equal(env.transport.summary().proxyTls, 'QUIC/H3');

        // A pre-header QUIC drop on a read-only POST retries over TCP only for this request.
        const browse = new env.win.XMLHttpRequest();
        let browseOk = false;
        browse.onload = () => { browseOk = true; };
        browse.open('POST', 'https://www.youtube.com/youtubei/v1/player');
        browse.send('{}');
        const br1 = reqs().at(-1);
        assert.equal(br1.quicMode, 'prefer');
        env.message({ type: 'tls', id: br1.id, tls: 'QUIC/H3', verified: true });
        env.message({ type: 'error', id: br1.id, error: 'QUIC stream reset', retryable: false });
        await new Promise(resolve => setTimeout(resolve, 20));
        const br2 = reqs().at(-1);
        assert.notEqual(br2.id, br1.id);
        assert.equal(br2.quicMode, 'off');
        assert.equal(br2.freshConnection, true);
        assert.ok(env.log.read().some(e => e.code === 'tls.quic-fallback' && /QUIC stream reset/.test(e.detail)));
        env.message({ type: 'headers', id: br2.id, status: 200, headers: '' });
        env.message({ type: 'done', id: br2.id });
        assert.equal(browseOk, true);

        const mut = new env.win.XMLHttpRequest();
        let mutErr = false;
        mut.onerror = () => { mutErr = true; };
        mut.open('POST', 'https://www.youtube.com/youtubei/v1/browse/edit_playlist');
        mut.send('{}');
        const beforeMut = reqs().length;
        assert.equal(reqs().at(-1).quicMode, 'prefer');
        env.message({ type: 'error', id: reqs().at(-1).id, error: 'QUIC stream reset', retryable: false });
        await new Promise(resolve => setTimeout(resolve, 20));
        assert.equal(mutErr, true);
        assert.equal(reqs().length, beforeMut);
    } finally { env.close(); }
});

test('Switching QUIC off applies to media still in the queue and preserves in-flight requests', async () => {
    const env = setup('auto', { quicMode: 'prefer' });
    try {
        const reqs = () => env.sent.filter(m => m.type === 'request');
        for (let i = 0; i < 5; i++)
            env.transport.request('GET', 'https://media.googlevideo.com/videoplayback', {}, new ArrayBuffer(0), () => {});
        assert.equal(reqs().length, 4);
        const first = reqs()[0];
        env.message({ type: 'quic-fallback', id: first.id, proxy: false, reason: 'QUIC handshake timeout' });
        assert.ok(env.log.read().some(e => e.code === 'tls.quic-fallback' && /handshake timeout/.test(e.detail)));
        env.transport.setQuicMode('off');
        assert.deepEqual({ ...env.sent.at(-1) }, { type: 'quic-mode', quicMode: 'off' });
        env.message({ type: 'done', id: first.id });
        await new Promise(resolve => setTimeout(resolve, 10));
        assert.equal(reqs().length, 5);
        assert.equal(reqs()[4].quicMode, 'off');
        assert.equal(env.sent.some(m => m.type === 'abort'), false);
    } finally { env.close(); }
});
