'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const http = require('node:http');
const { spawn } = require('node:child_process');
const { WebSocketServer } = require('ws');
const { sanitize, Writer, cleanProfile, parseArguments } = require('../record-diagnostics');

test('recorder accepts the verified launch port and rejects invalid port arguments', () => {
    assert.deepEqual(parseArguments(['tv.example', 'logs', '--port', '7017']), { host: 'tv.example', dir: 'logs', port: 7017 });
    assert.deepEqual(parseArguments(['tv.example', 'logs']), { host: 'tv.example', dir: 'logs' });
    for (const args of [['tv.example','logs','--port','0'], ['tv.example','logs','--port','65536'], ['tv.example','logs','--port','text'], ['tv.example','logs','--unknown','7017']]) assert.equal(parseArguments(args), null);
});

test('CPU profile retains stacks and timings without source text, URL queries or local paths', () => {
    const result = cleanProfile({ head: { functionName: 'handleMedia', url: 'https://example.test/player.js?token=private',
        selfTime: 12, totalTime: 20, children: [{ functionName: 'copyBytes', url: 'file:///private/source.js', selfTime: 8 }] },
        samples: [1, 2], timestamps: [10, 20], source: 'private script source' });
    assert.equal(result.nodes[0].source, 'player.js');
    assert.deepEqual(result.nodes[0].children, [2]);
    assert.equal(result.nodes[1].selfTime, 8);
    assert.deepEqual(result.samples, [1, 2]);
    assert.doesNotMatch(JSON.stringify(result), /private|example\.test|file:/);
    const local = cleanProfile({ head: { functionName: 'copy', url: 'file:///private/widget/compat.js', numberOfCalls: 3 } });
    assert.equal(local.nodes[0].source, 'compat.js');
    assert.equal(local.nodes[0].numberOfCalls, 3);
    assert.doesNotMatch(JSON.stringify(local), /private|file:/);
});

test('recorder exports only bounded public CDN journal metadata', () => {
    const cdns=Array.from({length:60},(_,i)=>({host:'rr'+i+'---sn-example.googlevideo.com',mode:'1.3',reason:'tls',count:2,firstAt:100,lastAt:200,handledAt:0,
        token:'private-synthetic',url:'https://example.test/private-synthetic'}));
    const result=sanitize({logs:[],cdns});
    assert.equal(result.cdns.length,50);
    assert.equal(result.cdns[0].host,cdns[0].host);
    assert.equal(JSON.stringify(result).includes('private-synthetic'),false);
    assert.deepEqual(sanitize({logs:[],cdns:[{host:'evil.test',mode:'1.3',reason:'tls'}]}).cdns,[]);
});

test('recorder keeps playback diagnostics without arbitrary player or account fields', () => {
    const result = sanitize({ app: true, video: { time: 12, rate: 1, buffered: [[0, 20]], cookie: 'private' },
        logs: [{ n: 1, code: 'tls.request-error', detail: 'https://example.test/v?token=secret' },
            { n: 2, code: 'page.error', detail: 'private account message' }],
        stats: { lvb: '0.0-20.0', fmt: '299', docid: 'private', lab: 'https://example.test/private' },
        native: [{ id: 9, rid: 7, itag: 140, kind: 'audio', host: 'rr1---synthetic.googlevideo.com', endpoint: 'videoplayback',
            protocol: 'QUIC/H3', phase: 'headers', phaseMs: 1234, wireReceived: 1024, readCompletions: 2, cookie: 'private', url: 'https://example.test/private' },
            {id: 10, protocol: 'TCP/TLS'}, {id: 11, protocol: 'private'}],
        tls: { mode: 'auto', quicMode: 'prefer', quicAvailable: true, api: 'QUIC/H3', video: 'TLS 1.3', proxyTls: 'QUIC/H3', bytes: 4096, cookie: 'private' }, account: 'private',
        cdns: [{host: 'media.googlevideo.com', mode: 'auto', reason: 'quic', count: 2}],
        memory:{pendingBytes:4096,pendingRequests:2,assemblyPeakBytes:8192,cookie:'private'} });
    assert.equal(result.video.time, 12);
    assert.deepEqual(result.memory,{pendingBytes:4096,pendingRequests:2,assemblyPeakBytes:8192});
    assert.deepEqual(result.video.buffered, [[0, 20]]);
    assert.equal(result.stats.lvb, '0.0-20.0');
    assert.equal(result.tls.quicMode, 'prefer');
    assert.equal(result.tls.quicAvailable, true);
    assert.equal(result.cdns[0].reason, 'quic');
    assert.equal(result.native[0].protocol, 'QUIC/H3');
    assert.equal(result.native[1].protocol, 'TCP/TLS');
    assert.equal(result.tls.api, 'QUIC/H3');
    assert.equal(result.tls.video, 'TLS 1.3');
    assert.equal(result.tls.proxyTls, 'QUIC/H3');
    assert.equal(result.native[0].rid, 7);
    assert.equal(result.native[0].kind, 'audio');
    assert.equal(result.native[0].phase, 'headers');
    assert.equal(result.native[0].phaseMs, 1234);
    assert.equal(result.native[0].host, 'rr1---synthetic.googlevideo.com');
    assert.doesNotMatch(JSON.stringify(result), /private|example\.test|secret/);
});

test('recorder rotates its own files and preserves unrelated files', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tt-recorder-'));
    try {
        fs.writeFileSync(path.join(dir, 'existing.txt'), 'preserve');
        const writer = new Writer(dir, 120, 3);
        for (let n = 0; n < 10; n++) writer.write({ type: 'sample', n, bytes: 12345 });
        const logs = fs.readdirSync(dir).filter(n => n.endsWith('.jsonl'));
        assert.equal(logs.length, 3);
        assert.equal(fs.readFileSync(path.join(dir, 'existing.txt'), 'utf8'), 'preserve');
        const records = logs.flatMap(n => fs.readFileSync(path.join(dir, n), 'utf8').trim().split('\n').map(JSON.parse));
        assert.ok(records.some(r => r.n === 9));
    } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

test('recorder reconnects after a dropped inspector connection without launching the app', { timeout: 15000 }, async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tt-recorder-reconnect-'));
    let discoveryAttempts = 0;
    const server = http.createServer((req, res) => {
        assert.equal(req.url, '/pagelist.json');
        if (++discoveryAttempts === 2) {
            res.writeHead(200, { 'Content-Length': 32 });
            res.write('[{');
            setTimeout(() => res.destroy(), 40);
            return;
        }
        res.end(JSON.stringify([{ id: 1 }]));
    });
    const wss = new WebSocketServer({ server });
    let connections = 0, evaluations = 0;
    wss.on('connection', ws => {
        connections++;
        ws.on('message', data => {
            const request = JSON.parse(data);
            assert.equal(request.method, 'Runtime.evaluate');
            evaluations++;
            ws.send(JSON.stringify({ id: request.id, result: { result: { value: JSON.stringify({ app: connections > 1, epoch: 1, logs: [], video: { time: evaluations, rate: 1 },
                cdns: [{host:'rr1---sn-example.googlevideo.com',mode:'1.3',reason:'tls',count:evaluations<3?2:3,firstAt:100,lastAt:200,handledAt:0}] }) } } }));
            if (connections === 1) setTimeout(() => ws.terminate(), 50);
        });
    });
    let child;
    try {
        await new Promise((resolve, reject) => { server.once('error', reject); server.listen(7013, '127.0.0.1', resolve); });
        child = spawn(process.execPath, [path.join(__dirname, '..', 'record-diagnostics.js'), '127.0.0.1', dir], { stdio: 'ignore' });
        const deadline = Date.now() + 11000;
        while (Date.now() < deadline && (connections < 2 || evaluations < 4)) await new Promise(r => setTimeout(r, 100));
        assert.ok(connections >= 2);
        assert.ok(discoveryAttempts >= 3);
        const records = fs.readdirSync(dir).flatMap(n => fs.readFileSync(path.join(dir, n), 'utf8').trim().split('\n').map(JSON.parse));
        assert.ok(records.some(r => r.type === 'sample'));
        assert.ok(records.filter(r => r.type === 'sample').every(r => r.video.time >= 2), 'Unverified pages never produce successful samples');
        assert.ok(records.some(r => r.state && r.state.startsWith('disconnected;')));
        const journals=records.filter(r=>r.type==='cdn-journal');
        assert.deepEqual(journals.map(r=>r.entries[0].count),[2,3], 'Export changes once, without repeating unchanged lists on reconnect/poll');
    } finally {
        if (child) { const ended = new Promise(r => child.once('exit', r)); child.kill(); await ended; }
        for (const client of wss.clients) client.terminate();
        await new Promise(r => wss.close(r));
        await new Promise(r => server.close(r));
        fs.rmSync(dir, { recursive: true, force: true });
    }
});

test('recorder finds TizenTube on the second page and profiles it on the same connection', { timeout: 25000 }, async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tt-recorder-profile-'));
    fs.writeFileSync(path.join(dir, 'cpu-profile.request'), '');
    const server = http.createServer((req, res) => res.end(JSON.stringify([{ id: 2 }, { id: 1 }])));
    const wss = new WebSocketServer({ server });
    let connections = 0, starts = 0, stops = 0, evaluations = 0;
    wss.on('connection', (ws, request) => {
        connections++;
        const app = request.url === '/devtools/page/1';
        ws.on('message', data => {
            const req = JSON.parse(data);
            let result = {};
            if (req.method === 'Runtime.evaluate') {
                evaluations++;
                result = { result: { value: JSON.stringify({ app, epoch: 1, logs: [] }) } };
            } else if (req.method === 'Profiler.start') starts++;
            else if (req.method === 'Profiler.stop') { stops++; }
            else if (req.method === 'Profiler.getProfileHeaders') result = { headers: [{ uid: 7 }] };
            else if (req.method === 'Profiler.getCPUProfile') {
                assert.equal(req.params.uid, 7);
                result = { profile: { head: { functionName: 'mediaLoad', selfTime: 5, children: [] } } };
            } else assert.equal(req.method, 'Profiler.enable');
            ws.send(JSON.stringify({ id: req.id, result }));
        });
    });
    let child;
    try {
        await new Promise((resolve, reject) => { server.once('error', reject); server.listen(7017, '127.0.0.1', resolve); });
        child = spawn(process.execPath, [path.join(__dirname, '..', 'record-diagnostics.js'), '127.0.0.1', dir, '--port', '7017'], { stdio: 'ignore' });
        const deadline = Date.now() + 21000;
        while (Date.now() < deadline && !fs.readdirSync(dir).some(n => n.startsWith('ttcpu-'))) await new Promise(r => setTimeout(r, 100));
        const file = fs.readdirSync(dir).find(n => n.startsWith('ttcpu-'));
        assert.ok(file, 'Saved profile from legacy header/getCPUProfile protocol');
        assert.equal(JSON.parse(fs.readFileSync(path.join(dir, file), 'utf8')).nodes[0].name, 'mediaLoad');
        assert.equal(connections, 2);
        assert.equal(starts, 1);
        assert.equal(stops, 1);
        assert.ok(evaluations > 2, 'Ordinary sampling continues during profiling');
        assert.equal(fs.existsSync(path.join(dir, 'cpu-profile.request')), false);
    } finally {
        if (child) { const ended = new Promise(r => child.once('exit', r)); child.kill(); await ended; }
        for (const client of wss.clients) client.terminate();
        await new Promise(r => wss.close(r));
        await new Promise(r => server.close(r));
        fs.rmSync(dir, { recursive: true, force: true });
    }
});

test('recorder fails startup after 30 seconds without TizenTube data instead of claiming success', { timeout: 38000 }, async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tt-recorder-not-ready-'));
    const server = http.createServer((req, res) => res.end(JSON.stringify([{ id: 1 }])));
    const wss = new WebSocketServer({ server });
    wss.on('connection', ws => ws.on('message', data => {
        const request = JSON.parse(data);
        assert.equal(request.method, 'Runtime.evaluate');
        ws.send(JSON.stringify({ id: request.id, result: { result: { value: JSON.stringify({ app: false }) } } }));
    }));
    let child;
    try {
        await new Promise((resolve, reject) => { server.once('error', reject); server.listen(7018, '127.0.0.1', resolve); });
        child = spawn(process.execPath, [path.join(__dirname, '..', 'record-diagnostics.js'), '127.0.0.1', dir, '--port', '7018'], { stdio: 'ignore' });
        const code = await new Promise((resolve, reject) => { child.once('exit', resolve); child.once('error', reject); });
        assert.equal(code, 1);
        const records = fs.readdirSync(dir).flatMap(n => fs.readFileSync(path.join(dir, n), 'utf8').trim().split('\n').map(JSON.parse));
        assert.equal(records.some(r => r.type === 'sample' || r.state === 'recording'), false);
        assert.ok(records.some(r => r.state === 'different-app'));
    } finally {
        if (child && child.exitCode === null) { const ended = new Promise(r => child.once('exit', r)); child.kill(); await ended; }
        for (const client of wss.clients) client.terminate();
        await new Promise(r => wss.close(r));
        await new Promise(r => server.close(r));
        fs.rmSync(dir, { recursive: true, force: true });
    }
});
