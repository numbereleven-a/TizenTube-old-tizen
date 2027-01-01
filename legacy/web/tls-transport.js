(function (root) {
    'use strict';
    var CONFIG_KEY = 'ytaf-configuration';
    var DEFAULT_QUIC_MODE = 'fallback';
    function validMode(value) { return value === '1.2' || value === '1.3' ? value : 'auto'; }
    function validQuicMode(value) { return value === 'prefer' || value === 'fallback' || value === 'off' ? value : DEFAULT_QUIC_MODE; }
    function validProxyMode(value) {
        if (value === 'off' || value === false) return 'off';
        if (value === 'on') return 'on';
        return 'auto';
    }
    function resolve(win, value, base) {
        value = String(value);
        if (base && !/^[a-z][a-z0-9+.-]*:/i.test(value)) {
            var b = win.document.createElement('a'); b.href = base;
            value = value.indexOf('//') === 0 ? b.protocol + value : b.protocol + '//' + b.host +
                (value.charAt(0) === '/' ? value : value.charAt(0) === '?' ? b.pathname + value :
                 value.charAt(0) === '#' ? b.pathname + b.search + value : !value ? b.pathname + b.search :
                 b.pathname.replace(/[^/]*$/, '') + value);
        }
        var a = win.document.createElement('a'); a.href = value; return a;
    }
    function category(url) { return /(^|\.)googlevideo\.com$/i.test(url.hostname) ? 'video' : 'api'; }
    var ASSET_URL_PLAIN_RE = /(^|["'(\s])(?:https?:)?\/\/((?:[a-z0-9-]+\.)+(?:ytimg\.com|ggpht\.com|googleusercontent\.com|gstatic\.com)|dearrow-thumb\.ajay\.app)\//gi;
    var ASSET_URL_ESCAPED_RE = /(^|["'(\s])(?:https?:)?\\\/\\\/((?:[a-z0-9-]+\.)+(?:ytimg\.com|ggpht\.com|googleusercontent\.com|gstatic\.com)|dearrow-thumb\.ajay\.app)\\\//gi;
    var ASSET_SAMPLE_RE = /(?:^|["'(\s])https:(?:\/\/|\\\/\\\/)((?:[a-z0-9-]+\.)+(?:ytimg\.com|ggpht\.com|googleusercontent\.com|gstatic\.com)|dearrow-thumb\.ajay\.app)((?:\/|\\\/)(?:\\u0026|\\\/|[^"'\s)<>\\|])+)/gi;
    function proxyGroup(host, pathname) {
        host = String(host || '').toLowerCase();
        pathname = String(pathname || '/');
        if (host === 'dearrow-thumb.ajay.app') return 'dearrow';
        if (/\.ytimg\.com$/.test(host)) return 'ytimg';
        if (/\.(?:ggpht\.com|googleusercontent\.com)$/.test(host)) return 'ggpht';
        if (/\.gstatic\.com$/.test(host)) return 'gstatic';
        if (host === 'www.youtube.com' && pathname.indexOf('/s/') === 0) return 'youtube_s';
        return '';
    }
    function cdnCode(host) {
        if (!host || typeof host !== 'string' || host.length > 4096) return '';
        var alpha = '1023456789abcdefghijklmnopqrstuvwxyz';
        function dec(s) {
            var out = '', i, idx, v;
            for (i = 0; i < s.length; i++) {
                idx = alpha.indexOf(s.charAt(i)); if (idx < 0) return '';
                v = (5 - idx % 7) * 5 + Math.floor(idx / 7) + 10;
                if (v < 0 || v >= alpha.length) return '';
                out += alpha.charAt(v);
            }
            return out;
        }
        function digs(s) {
            if (!s) return false;
            for (var i = 0; i < s.length; i++) {
                var idx = alpha.indexOf(s.charAt(i));
                if (idx < 0) return false;
                var d = Math.floor(idx / 7) + (idx % 7) - 1;
                if (d < 0 || d > 9) return false;
            }
            return true;
        }
        var name = host.toLowerCase().replace(/^https?:\/\//, '').split('/')[0].replace(/\.$/, '');
        if (name.length >= 256 || name.slice(-16) !== '.googlevideo.com') return '';
        name = name.slice(0, -16);
        var p = name.indexOf('---sn-'), skip = 6;
        if (p < 0) { p = name.indexOf('.sn-'); skip = 4; }
        if (p < 0 || !/^rr?\d+$/.test(name.slice(0, p))) return '';
        var tok = name.slice(p + skip);
        if (tok.length === 8 && /^[a-z0-9]+$/.test(tok) && 'nmu'.indexOf(tok.charAt(5)) >= 0 && digs(tok.slice(3, 5)) && digs(tok.slice(6)))
            return dec(tok.slice(0, 3)).toUpperCase();
        var dash = tok.indexOf('-'); if (dash <= 0) return '';
        var head = tok.slice(0, dash), tail = tok.slice(dash + 1);
        if (!/^[a-z0-9]+$/.test(head) || !/^[a-z0-9]+$/.test(tail)) return '';
        if (tail.length >= 4 && digs(tail.slice(3))) return dec(tail.slice(0, 3)).toUpperCase();
        if (head.length === 6 && tail.length === 2) {
            var site = dec(head), grp = dec(tail);
            if (/^[a-z]{6}$/.test(site) && /^[a-z]{2}$/.test(grp) && /^(lc|nc|tz|pn)/.test(site)) return site.slice(2, 5).toUpperCase();
        }
        return '';
    }
    function cdnTag(info) {
        if (!info) return '';
        var cur = cdnCode(info.host), base = cdnCode(info.baseHost);
        if (base && cur && base !== cur) return base + '\u2192' + cur;
        return cur || base || '';
    }
    function bumpFallbackCount(url) {
        if (/[?&]fallback_count=\d+/.test(url)) {
            return url.replace(/([?&]fallback_count=)(\d+)/, function (_, k, n) { return k + (Number(n) + 1); });
        }
        return url + (url.indexOf('?') < 0 ? '?' : '&') + 'fallback_count=1';
    }
    function fallbackHostUrl(url) {
        var m = /^https:\/\/(rr?\d+---)([a-z0-9-]+)(\.googlevideo\.com\/.+)$/i.exec(url || '');
        if (!m) return '';
        var mn = /[?&]mn=([^&]+)/.exec(url), nodes, alt = '', i;
        if (!mn) return '';
        try { nodes = decodeURIComponent(mn[1]).split(','); } catch (_) { return ''; }
        for (i = 0; i < nodes.length; i++) {
            if (/^[a-z0-9-]+$/i.test(nodes[i]) && nodes[i].toLowerCase() !== m[2].toLowerCase()) { alt = nodes[i]; break; }
        }
        if (!alt) return '';
        var fvip = /[?&]fvip=(\d+)/.exec(url), prefix = fvip ? 'rr' + fvip[1] + '---' : m[1];
        return bumpFallbackCount('https://' + prefix + alt + m[3]);
    }
    function replaceHostUrl(url, targetHost) {
        if (!targetHost || !/^[a-z0-9-]+\.googlevideo\.com$/i.test(targetHost)) return '';
        var m = /^https:\/\/[a-z0-9-]+\.googlevideo\.com(\/.+)$/i.exec(url || '');
        if (!m) return '';
        return bumpFallbackCount('https://' + targetHost.toLowerCase() + m[1]);
    }
    function snNode(host) {
        var h = String(host || '').toLowerCase();
        var m = /^rr?\d+(?:---|\.)(sn-[a-z0-9-]+)\.googlevideo\.com$/i.exec(h);
        return m ? m[1] : h;
    }
    function bytes(win, value, callback) {
        if (value === undefined || value === null) { callback(new root.ArrayBuffer(0)); return; }
        if (Object.prototype.toString.call(value) === '[object ArrayBuffer]') { callback(value); return; }
        if (value.buffer && typeof value.byteLength === 'number') {
            callback(value.buffer.slice(value.byteOffset, value.byteOffset + value.byteLength)); return;
        }
        if (win.Blob && value instanceof win.Blob) {
            var reader = new win.FileReader(); reader.onload = function () { callback(reader.result); };
            reader.onerror = function () { callback(null); }; reader.readAsArrayBuffer(value); return;
        }
        if (value.nodeType) value = new win.XMLSerializer().serializeToString(value);
        var text = unescape(encodeURIComponent(String(value))), array = new root.Uint8Array(text.length);
        for (var i = 0; i < text.length; i++) array[i] = text.charCodeAt(i);
        callback(array.buffer);
    }
    function combine(chunks, length, Buffer, ByteArray, setBytes) {
        if (chunks.length === 1 && chunks[0] instanceof Buffer) return chunks[0];
        var all = new ByteArray(length), at = 0;
        for (var i = 0; i < chunks.length; i++) { setBytes.call(all, new ByteArray(chunks[i]), at); at += chunks[i].byteLength; }
        return all.buffer;
    }
    function text(buffer, decoder, final) {
        // Decode only new bytes, retaining an incomplete UTF-8 scalar across chunks.
        var array = new root.Uint8Array(buffer), result = [], part = '';
        for (var i = 0; i < array.length;) {
            var c = array[i], cp;
            if (!decoder.need) {
                i++;
                if (c < 128) cp = c;
                else if (c >= 194 && c <= 244) {
                    decoder.need = c <= 223 ? 1 : c <= 239 ? 2 : 3;
                    decoder.code = c & (decoder.need === 1 ? 31 : decoder.need === 2 ? 15 : 7);
                    decoder.lower = c === 224 ? 160 : c === 240 ? 144 : 128;
                    decoder.upper = c === 237 ? 159 : c === 244 ? 143 : 191;
                    continue;
                } else cp = 65533;
            } else if (c < decoder.lower || c > decoder.upper) {
                decoder.need = 0; cp = 65533; // Reconsume the invalid continuation as a new byte.
            } else {
                i++; decoder.code = decoder.code * 64 + (c & 63);
                decoder.lower = 128; decoder.upper = 191;
                if (--decoder.need) continue;
                cp = decoder.code;
            }
            if (!decoder.first || cp !== 65279) {
                if (cp < 65536) part += String.fromCharCode(cp);
                else { cp -= 65536; part += String.fromCharCode(55296 + (cp >> 10), 56320 + (cp & 1023)); }
            }
            decoder.first = false;
            if (part.length > 8192) { result.push(part); part = ''; }
        }
        if (final && decoder.need) { part += '\ufffd'; decoder.need = 0; decoder.first = false; }
        result.push(part); return result.join('');
    }
    function headers(raw) {
        var result = {}, lines = String(raw).split('\r\n');
        for (var i = 0; i < lines.length; i++) {
            var colon = lines[i].indexOf(':'); if (colon < 1) continue;
            var name = lines[i].slice(0, colon).toLowerCase(), value = lines[i].slice(colon + 1).replace(/^\s+|\s+$/g, '');
            if (name === 'set-cookie' || name === 'set-cookie2') continue;
            result[name] = result[name] ? result[name] + ', ' + value : value;
        }
        return result;
    }
    function create(container, log, changed) {
        var module, startTimer, crashed = false, ready = false, failed = false, sequence = 0, active = 0, requests = {}, queue = [], mode = 'auto', quicMode = DEFAULT_QUIC_MODE, quicAvailable = false;
        var mediaActive = 0, otherActive = 0, backgroundActive = 0, pumpTimer = null;
        var stats = { api: {}, video: {}, errors: 0, completed: 0, bytes: 0 }, extendedDiagnostics = false, collectProblemCDNs = false, autoCdnFallback = true;
        var last = { api: 'unknown', video: 'unknown' }, diagnostics = [], logDiagnosticReply = false, mediaKey = '', media = { video: 'unknown', audio: 'unknown' }, ciphers = { api: 'unknown', video: 'unknown', audio: 'unknown' }, lastNotice = '';
        var cdn = { video: { host: '', baseHost: '' }, audio: { host: '', baseHost: '' } }, hostPins = {}, currentMedia = { mediaKey: '', host: '', backupHost: '', switched: false, pinnedKeys: [] };
        var proxy = { port: 0, secret: '', base: '', tls: 'unknown', completed: 0, errors: 0 };
        var proxyMode = 'auto', promotedGroups = {}, probedGroups = {}, promoteListeners = [];
        try {
            var saved = JSON.parse(root.localStorage.getItem(CONFIG_KEY) || '{}');
            mode = validMode(saved.tlsMode);
            quicMode = validQuicMode(saved.quicMode);
            extendedDiagnostics = saved.extendedDiagnostics === true;
            collectProblemCDNs = saved.collectProblemCDNs === true;
            autoCdnFallback = saved.autoCdnFallback !== false;
            proxyMode = validProxyMode(saved.proxyDomAssets);
            if (saved.tlsMode !== mode) { saved.tlsMode = mode; root.localStorage.setItem(CONFIG_KEY, JSON.stringify(saved)); }
        } catch (_) {}
        var CDN_PIN_TTL_MS = 5 * 60 * 1000, CDN_STALL_MS = 7000;
        function currentCdnLabel() {
            var v = cdnTag(cdn.video), a = cdnTag(cdn.audio);
            return v && a && v !== a ? v + ' / ' + a : (v || a);
        }
        function getPin(host) {
            var key = snNode(host);
            var pin = hostPins[key];
            if (!pin) return null;
            if (Date.now() - pin.at > CDN_PIN_TTL_MS) { delete hostPins[key]; return null; }
            if (!pin.manual && !autoCdnFallback) return null;
            return pin;
        }
        function pinHost(fromHost, toHost, manual) {
            var fromKey = snNode(fromHost);
            toHost = String(toHost || '').toLowerCase();
            if (!fromKey || !toHost || fromKey === snNode(toHost)) return;
            var existing = getPin(fromHost);
            if (existing && existing.toHost === toHost) {
                existing.manual = existing.manual || !!manual;
                existing.at = Date.now();
                return;
            }
            var keys = Object.keys(hostPins);
            if (!hostPins[fromKey] && keys.length >= 32) {
                var oldest = keys[0];
                for (var i = 1; i < keys.length; i++) if (hostPins[keys[i]].at < hostPins[oldest].at) oldest = keys[i];
                delete hostPins[oldest];
            }
            hostPins[fromKey] = { toHost: toHost, at: Date.now(), manual: !!manual, fresh: true };
        }
        function unpinHost(fromHost) {
            if (fromHost) delete hostPins[snNode(fromHost)];
        }
        function clearAutoPins() {
            Object.keys(hostPins).forEach(function (k) { if (!hostPins[k].manual) delete hostPins[k]; });
        }
        function fallbackUrlForRequest(r) {
            if (!r || r.group !== 'video' || r.originalPathname !== '/videoplayback') return '';
            var alt = fallbackHostUrl(r.originalUrl);
            if (!alt && currentMedia.backupHost && r.mediaKey === currentMedia.mediaKey && snNode(r.originalHost) === snNode(currentMedia.host)) {
                alt = replaceHostUrl(r.originalUrl, currentMedia.backupHost);
            }
            if (!alt) return '';
            var next;
            try { next = resolve(root, alt); } catch (_) { return ''; }
            if (!next || next.protocol !== 'https:' || snNode(next.hostname) === snNode(r.parsed.hostname)) return '';
            return next.href;
        }
        function tryRequestHostFallback(r, reason, abortActive) {
            if (!r || r.hostFallbackTried || r.received || !r.callback || requests[r.id] !== r) return false;
            if (reason !== 'manual' && !autoCdnFallback) return false;
            var alt = fallbackUrlForRequest(r);
            if (!alt) return false;
            var next;
            try { next = resolve(root, alt); } catch (_) { return false; }
            var fromHost = r.originalHost || r.parsed.hostname.toLowerCase();
            var fromKey = snNode(fromHost);
            var toHost = next.hostname.toLowerCase();
            if (r.fallbackTimer) { clearTimeout(r.fallbackTimer); r.fallbackTimer = null; }
            if (r.retryTimer) { clearTimeout(r.retryTimer); r.retryTimer = null; }
            if (abortActive && r.active) {
                if (!postNative({ type: 'abort', id: r.id })) {
                    moduleFailure(true, true);
                    return true;
                }
            }
            pinHost(fromHost, toHost, reason === 'manual');
            if (snNode(currentMedia.host) === fromKey || currentMedia.mediaKey === r.mediaKey) {
                currentMedia.switched = true;
                if (currentMedia.pinnedKeys.indexOf(fromKey) < 0) currentMedia.pinnedKeys.push(fromKey);
            }
            var fromTag = cdnCode(r.parsed.hostname), toTag = cdnCode(toHost);
            log.record('cdn.switch', 'reason=' + reason + (fromTag || toTag ? '; cdn=' + (fromTag || '?').toLowerCase() + '>' + (toTag || '?').toLowerCase() : ''));
            trace(r, 'net.end', 'reason=cdn-fallback:' + reason + '; bytes=0; status=' + (r.status || 0));
            r.url = next.href; r.parsed = next; r.baseHost = toHost; r.group = category(next);
            r.hostFallbackTried = true; r.pinnedFrom = fromKey; r.redirects = 0; r.retries = 0;
            r.status = 0; r.tlsReady = false; r.transport = ''; r.cipher = ''; r.mediaSuccess = false;
            requeue(r);
            notify();
            return true;
        }
        var journalStorage;
        try { journalStorage = root.localStorage; } catch (_) { /* Playback remains available without persistent storage. */ }
        var journal = root.LegacyCDNJournal.create(journalStorage, function () { notify(); }, function () { return Date.now(); });
        function shouldProxy(host, pathname) {
            if (proxyMode === 'off' || !proxy.base) return false;
            var group = proxyGroup(host, pathname);
            if (!group) return false;
            return proxyMode === 'on' || !!promotedGroups[group];
        }
        function notifyPromote(group) {
            promoteListeners.slice().forEach(function (fn) {
                try { fn(group); } catch (_) {}
            });
        }
        function promoteGroup(group, reason) {
            if (!group || promotedGroups[group] || proxyMode === 'off') return false;
            promotedGroups[group] = true;
            probedGroups[group] = 'proxy';
            log.record('tls.proxy-promote', 'group=' + group + '; reason=' + reason);
            notify();
            notifyPromote(group);
            return true;
        }
        function promoteYouTubeAssets() {
            // The system browser cannot apply the native TLS policy on first load.
            if (proxyMode !== 'auto' || !proxy.base || container.getAttribute('data-native-youtube-assets') !== 'true') return;
            promoteGroup('youtube_s', 'native-startup');
            promoteGroup('ytimg', 'native-startup');
        }
        function createProbeImage() {
            if (root.Image && (typeof root.Image === 'function' || typeof root.Image === 'object')) {
                try { return new root.Image(); } catch (_) {}
            }
            return null;
        }
        function probeGroup(group, sampleUrl) {
            if (proxyMode !== 'auto' || !proxy.base || !group || group === 'youtube_s' || probedGroups[group] || promotedGroups[group]) return;
            if (!sampleUrl || sampleUrl.indexOf('$') >= 0) return;
            var img = createProbeImage();
            if (!img) return;
            var probes = probedGroups;
            probes[group] = 'probing';
            var settled = false, timer = null;
            function verifyWithNaCl(reason) {
                if (settled) return;
                settled = true;
                clearTimeout(timer); timer = null;
                img.onload = img.onerror = null;
                try { img.src = ''; } catch (_) {}
                if (probes !== probedGroups || proxyMode !== 'auto' || !proxy.base || promotedGroups[group]) return;
                var verified = false, req = null;
                var verifyTimer = setTimeout(function () {
                    if (req) abort(req, 'probe-timeout');
                    if (probes[group] === 'probing') delete probes[group];
                }, 8000);
                req = request('GET', sampleUrl, {}, new root.ArrayBuffer(0), function (m) {
                    if (m.type === 'headers') {
                        var ct = (m.headers && m.headers['content-type']) || '';
                        verified = m.status === 200 && /^image\//i.test(ct);
                    } else if (m.type === 'done' || m.type === 'error') {
                        clearTimeout(verifyTimer);
                        if (probes !== probedGroups) return;
                        if (m.type === 'done' && verified && proxyMode === 'auto' && proxy.base) {
                            promoteGroup(group, reason);
                        } else if (probedGroups[group] === 'probing') {
                            delete probedGroups[group];
                        }
                    }
                });
            }
            img.onload = function () {
                if (settled) return;
                if (img.naturalWidth > 0) {
                    settled = true; clearTimeout(timer); timer = null;
                    img.onload = img.onerror = null;
                    probes[group] = 'direct';
                    log.record('tls.proxy-probe', 'group=' + group + '; result=direct');
                } else {
                    verifyWithNaCl('direct-empty');
                }
            };
            img.onerror = function () { verifyWithNaCl('direct-error'); };
            timer = setTimeout(function () {
                if (!settled && img.complete && img.naturalWidth > 0) {
                    settled = true; img.onload = img.onerror = null;
                    probes[group] = 'direct';
                    log.record('tls.proxy-probe', 'group=' + group + '; result=direct');
                    return;
                }
                verifyWithNaCl('direct-timeout');
            }, 4500);
            img.src = sampleUrl;
        }
        function probeAssetSamples(input) {
            if (proxyMode !== 'auto' || !proxy.base || !root.Image || typeof input !== 'string' || !input) return;
            if (probedGroups.ytimg && probedGroups.ggpht && probedGroups.gstatic && probedGroups.dearrow) return;
            ASSET_SAMPLE_RE.lastIndex = 0;
            var match;
            while ((match = ASSET_SAMPLE_RE.exec(input)) !== null) {
                var host = match[1].toLowerCase();
                var group = proxyGroup(host, '/');
                if (!group || probedGroups[group] || promotedGroups[group]) continue;
                var path = match[2].replace(/\\\//g, '/').replace(/\\u0026/gi, '&');
                if (path.indexOf('$') >= 0 || /\.(?:css|m?js|woff2?|ttf|map)(?:[?#]|$)/i.test(path)) continue;
                probeGroup(group, 'https://' + host + path);
                if (probedGroups.ytimg && probedGroups.ggpht && probedGroups.gstatic && probedGroups.dearrow) break;
            }
        }
        function notify() {
            var promotedKey = Object.keys(promotedGroups).sort().join(',');
            var key = [mode, quicMode, quicAvailable, last.api, last.video, media.audio, ciphers.api, ciphers.video, ciphers.audio, ready, failed, collectProblemCDNs, autoCdnFallback, currentCdnLabel(), currentMedia.switched, journal.summary().revision, !!(proxyMode !== 'off' && proxy.base), proxyMode, promotedKey, proxy.tls].join('|');
            if (changed && key !== lastNotice) { lastNotice = key; changed(summary()); }
        }
        function summary() {
            var cdnSummary = journal.summary();
            return { mode: mode, quicMode: quicMode, quicAvailable: quicAvailable, api: last.api, video: last.video, system: 'unknown', active: active, queued: queue.length,
                cdnProblems: cdnSummary.count, cdnAddedAt: cdnSummary.addedAt, cdnPersistent: cdnSummary.persistent, cdnCollecting: collectProblemCDNs,
                autoCdnFallback: autoCdnFallback, cdnVideo: cdnTag(cdn.video), cdnAudio: cdnTag(cdn.audio), cdnLabel: currentCdnLabel(),
                cdnSwitched: !!currentMedia.switched, cdnHasBackup: !!(currentMedia.backupHost && currentMedia.backupHost !== currentMedia.host),
                audio: media.audio, apiCipher: ciphers.api, videoCipher: ciphers.video, audioCipher: ciphers.audio,
                proxy: !!(proxyMode !== 'off' && proxy.base), proxyMode: proxyMode, proxyPromoted: Object.keys(promotedGroups),
                proxyTls: proxy.tls, proxyCompleted: proxy.completed, proxyErrors: proxy.errors,
                completed: stats.completed, bytes: stats.bytes, errors: stats.errors, ready: ready, failed: failed };
        }
        // Cached responses can outlive the local listener and its per-session URL prefix.
        function directAssets(input) {
            if (input.indexOf('127.0.0.1:') < 0) return input;
            return input.replace(/(^|["'(\s])http:(\\?\/)\\?\/127\.0\.0\.1:\d+\2[a-f0-9]{16,32}\2https\2([a-z0-9.-]+)\2(s\2)?/gi,
                function (all, prefix, slash, host, path) {
                    if (!proxyGroup(host, path ? '/s/' : '/')) return all;
                    return prefix + 'https:' + slash + slash + host + slash + (path || '');
                });
        }
        function proxyUrl(url, base) {
            if (!url) return url;
            var value = directAssets(String(url));
            if (proxyMode === 'off' || !proxy.base) return value;
            var u;
            try { u = resolve(root, value, base || 'https://www.youtube.com/tv'); } catch (_) { return value; }
            if (u.protocol !== 'https:' || (u.port && u.port !== '443')) return value;
            var host = String(u.hostname || '').toLowerCase();
            var path = u.pathname ? (u.pathname.charAt(0) === '/' ? u.pathname : '/' + u.pathname) : '/';
            if (!shouldProxy(host, path)) return value;
            return proxy.base + host + path + (u.search || '') + (u.hash || '');
        }
        function rewriteAssetUrls(input) {
            if (typeof input !== 'string' || !input) return input;
            input = directAssets(input);
            if (proxyMode === 'off' || !proxy.base) return input;
            if (proxyMode === 'auto') {
                probeAssetSamples(input);
                if (!promotedGroups.ytimg && !promotedGroups.ggpht && !promotedGroups.gstatic && !promotedGroups.dearrow) return input;
            }
            var escapedBase = proxy.base.replace(/\//g, '\\/');
            return input
                .replace(ASSET_URL_ESCAPED_RE, function (all, prefix, host) {
                    var lower = host.toLowerCase();
                    if (!shouldProxy(lower, '/')) return all;
                    return prefix + escapedBase + lower + '\\/';
                })
                .replace(ASSET_URL_PLAIN_RE, function (all, prefix, host) {
                    var lower = host.toLowerCase();
                    if (!shouldProxy(lower, '/')) return all;
                    return prefix + proxy.base + lower + '/';
                });
        }
        function rewriteHtml(html) {
            html = rewriteAssetUrls(html);
            if (proxyMode === 'off' || !proxy.base || typeof html !== 'string' || !html) return html;
            if (proxyMode === 'on' || promotedGroups.youtube_s) {
                html = html.replace(/(<(?:script|link)\b[^>]*?\b(?:src|href)\s*=\s*)(["'])([^"']+)\2/gi, function (all, prefix, quote, value) {
                    var rewritten = proxyUrl(value, 'https://www.youtube.com/tv');
                    return rewritten !== value ? prefix + quote + rewritten + quote : all;
                });
            }
            return html;
        }
        function record(group, tls) {
            last[group] = tls;
            stats[group][tls] = (stats[group][tls] || 0) + 1; notify();
        }
        function endpoint(u) {
            if (u.pathname === '/videoplayback') return 'videoplayback';
            var known = /^\/(?:api\/)?stats\/([a-z_]{1,32})$/.exec(u.pathname) || /^\/youtubei\/v1\/([a-z_]{1,32})$/.exec(u.pathname);
            if (known) return known[1];
            if (/^\/api\/skipSegments(?:\/|$)/.test(u.pathname)) return 'skipSegments';
            if (u.pathname === '/api/branding') return 'branding';
            if (/^\/api\/lounge\//.test(u.pathname)) return 'lounge';
            return u.pathname === '/tv' ? 'document' : 'other';
        }
        function identity(r) {
            return 'rid=' + r.trace + '; id=' + r.id + '; kind=' + r.track + '; host=' + r.parsed.hostname +
                '; endpoint=' + endpoint(r.parsed) + '; method=' + r.method + '; itag=' + r.itag + '; mode=' + r.mode;
        }
        function trace(r, event, detail) {
            if (!extendedDiagnostics) return;
            log.record(event, identity(r) + '; ageMs=' + (Date.now() - r.createdAt) + '; ' + detail);
        }
        function nativeTiming(d) {
            if (!extendedDiagnostics || !d) return;
            var fields = ['elapsedMs', 'dnsMs', 'tcpMs', 'tlsMs', 'sendMs', 'headersMs', 'bodyMs', 'wireReceived', 'wireSent', 'readCompletions', 'tickets'];
            var detail = 'rid=' + d.rid + '; id=' + d.id;
            fields.forEach(function (key) { if (typeof d[key] === 'number') detail += '; ' + key + '=' + Math.round(d[key]); });
            log.record('net.timing', detail);
        }
        function pump() {
            if (!ready || failed) return;
            while (active < 6 && queue.length) {
                var index = -1;
                for (var i = 0; mediaActive < 4 && i < queue.length; i++) if (queue[i].group === 'video') { index = i; break; }
                if (index < 0 && otherActive < 4) for (i = 0; i < queue.length; i++) if (queue[i].group !== 'video' && !queue[i].background) { index = i; break; }
                if (index < 0 && otherActive < 4 && backgroundActive < 1) for (i = 0; i < queue.length; i++) if (queue[i].group !== 'video' && queue[i].background) { index = i; break; }
                if (index < 0) break;
                var r = queue.splice(index, 1)[0]; if (!requests[r.id]) continue;
                active++; r.active = true; r.startedAt = Date.now(); r.tlsReady = false;
                r.slotGroup = r.group;
                if (r.slotGroup === 'video') mediaActive++; else otherActive++;
                if (r.background) backgroundActive++;
                var u = r.parsed, lines = '', h = r.headers;
                log.record('tls.queue', r.group + '; waitMs=' + (Date.now() - r.queuedAt));
                r.received = 0; r.status = 0; r.lastProgress = Date.now();
                trace(r, 'net.start', 'waitMs=' + (Date.now() - r.queuedAt));
                for (var key in h) if (Object.prototype.hasOwnProperty.call(h, key)) lines += key + ': ' + h[key] + '\r\n';
                if (!h['user-agent']) lines += 'User-Agent: ' + root.navigator.userAgent + '\r\n';
                // Consume the fresh connection once, even when audio and video switch together.
                var pin = r.pinnedFrom && hostPins[r.pinnedFrom];
                var freshPin = !!(pin && pin.fresh && pin.toHost === u.hostname.toLowerCase());
                if (freshPin) pin.fresh = false;
                var sent = postNative({ type: 'request', id: r.id, method: r.method, host: u.hostname,
                    diagnostics: extendedDiagnostics, rid: r.trace, kind: r.track, endpoint: extendedDiagnostics ? endpoint(u) : '', itag: r.itag,
                    port: +(u.port || 443), path: (u.pathname.charAt(0) === '/' ? u.pathname : '/' + u.pathname) + u.search,
                    headers: lines, body: r.body, mode: r.mode, quicMode: r.tcpOnly ? 'off' : quicMode, freshConnection: r.retries > 0 || freshPin });
                if (!sent) {
                    moduleFailure(true, true);
                    return;
                }
                if (autoCdnFallback && !r.hostFallbackTried && fallbackUrlForRequest(r)) {
                    (function (req) {
                        req.fallbackTimer = setTimeout(function () {
                            req.fallbackTimer = null;
                            if (requests[req.id] !== req || !req.active || req.status || req.received || req.hostFallbackTried) return;
                            cdnFailure(req, req.tlsReady ? 'response-wait' : 'tls-wait');
                            tryRequestHostFallback(req, req.tlsReady ? 'stall-headers' : 'stall-tls', true);
                        }, CDN_STALL_MS);
                    }(r));
                }
            }
            notify();
        }
        function schedulePump() {
            if (pumpTimer !== null) return;
            pumpTimer = setTimeout(function () { pumpTimer = null; pump(); }, 0);
        }
        function releaseSlot(r) {
            if (!r.active) return;
            active--; r.active = false;
            if (r.slotGroup === 'video') mediaActive--; else otherActive--;
            if (r.background) backgroundActive--;
        }
        function remove(r) {
            if (r.retryTimer) { clearTimeout(r.retryTimer); r.retryTimer = null; }
            if (r.fallbackTimer) { clearTimeout(r.fallbackTimer); r.fallbackTimer = null; }
            delete requests[r.id]; releaseSlot(r);
            queue = queue.filter(function (item) { return item !== r; });
            schedulePump();
        }
        function cdnFailure(r, reason) {
            if (!collectProblemCDNs || r.group !== 'video' || r.parsed.pathname !== '/videoplayback' || !r.active || !r.startedAt ||
                (r.status && !r.mediaSuccess)) return;
            try { if (r.guard && !r.guard()) return; } catch (_) { return; }
            journal.failure(r.parsed.hostname, r.mode, reason, r.trace, r.startedAt);
        }
        function abort(r, reason) {
            if (!r || !requests[r.id]) return;
            if (reason === 'timeout') cdnFailure(r, 'timeout');
            else if ((!reason || reason === 'abort') && r.guard && !r.status && !r.received &&
                Date.now() - r.startedAt >= (r.tlsReady ? 15000 : 10000)) {
                cdnFailure(r, r.tlsReady ? 'response-wait' : 'tls-wait');
            }
            trace(r, 'net.end', 'reason=' + (reason || 'abort') + '; bytes=' + (r.received || 0) + '; status=' + (r.status || 0));
            if (r.active) postNative({ type: 'abort', id: r.id });
            remove(r); r.callback = null;
        }
        function requeue(r) {
            if (r.retryTimer) { clearTimeout(r.retryTimer); r.retryTimer = null; }
            if (r.fallbackTimer) { clearTimeout(r.fallbackTimer); r.fallbackTimer = null; }
            delete requests[r.id]; releaseSlot(r);
            r.id = ++sequence; r.queuedAt = Date.now(); r.mediaRecorded = false; requests[r.id] = r; queue.push(r); schedulePump();
            trace(r, 'net.queued', 'attempt=requeued');
        }
        function request(method, url, h, body, callback, guard) {
            var u = resolve(root, url);
            var originalUrl = url, originalHost = u.hostname.toLowerCase(), originalPathname = u.pathname;
            var hostFallbackTried = false, pinnedFrom = '';
            var group = category(u);
            var key = /(?:[?&])id=([^&]+)/.exec(u.search), ei = /(?:[?&])ei=([^&]+)/.exec(u.search), mime = /(?:[?&])mime=([^&]+)/.exec(u.search), itag = /(?:[?&])itag=(\d{1,5})(?:&|$)/.exec(u.search);
            var nextMediaKey = mediaKey;
            if (group === 'video' && u.pathname === '/videoplayback') {
                nextMediaKey = key ? key[1] : (ei ? 'ei:' + ei[1] : mediaKey);
                if (nextMediaKey !== mediaKey) {
                    mediaKey = nextMediaKey;
                    media = { video: 'unknown', audio: 'unknown' }; last.video = 'unknown'; ciphers.video = ciphers.audio = 'unknown';
                    cdn = { video: { host: '', baseHost: '' }, audio: { host: '', baseHost: '' } };
                    currentMedia = { mediaKey: mediaKey, host: '', backupHost: '', switched: false, pinnedKeys: [] };
                    notify();
                }
                var fbUrl = fallbackHostUrl(originalUrl);
                if (fbUrl) {
                    var fbParsed;
                    try { fbParsed = resolve(root, fbUrl); } catch (_) {}
                    if (fbParsed && fbParsed.hostname) {
                        var fbHost = fbParsed.hostname.toLowerCase();
                        if (snNode(fbHost) !== snNode(originalHost)) {
                            currentMedia.mediaKey = mediaKey;
                            currentMedia.host = originalHost;
                            currentMedia.backupHost = fbHost;
                        }
                    }
                }
                var pin = getPin(originalHost);
                if (pin && snNode(pin.toHost) !== snNode(originalHost)) {
                    var pinnedUrl = replaceHostUrl(originalUrl, pin.toHost);
                    if (pinnedUrl) {
                        var pinnedParsed;
                        try { pinnedParsed = resolve(root, pinnedUrl); } catch (_) {}
                        if (pinnedParsed && pinnedParsed.protocol === 'https:') {
                            var pinKey = snNode(originalHost);
                            url = pinnedParsed.href;
                            u = pinnedParsed;
                            hostFallbackTried = true;
                            pinnedFrom = pinKey;
                            currentMedia.switched = true;
                            if (currentMedia.pinnedKeys.indexOf(pinKey) < 0) currentMedia.pinnedKeys.push(pinKey);
                        }
                    }
                }
            }
            var r = { id: ++sequence, method: method, url: url, parsed: u, baseHost: u.hostname.toLowerCase(),
                originalUrl: originalUrl, originalHost: originalHost, originalPathname: originalPathname,
                hostFallbackTried: hostFallbackTried, pinnedFrom: pinnedFrom, tcpOnly: false,
                headers: h, body: body, callback: callback, mode: mode, redirects: 0, retries: 0, group: group, queuedAt: Date.now(),
                background: (/^sponsor\.ajay\.app$/i.test(u.hostname) && u.pathname === '/api/branding') ||
                    (/(^|\.)youtube\.com$/i.test(u.hostname) && /^\/(api\/stats\/|ptracking(?:\?|$)|generate_204|youtubei\/v1\/log_event)/.test(u.pathname) &&
                    !/^\/api\/stats\/(playback|watchtime)$/.test(u.pathname)) };
            r.trace = r.id; r.createdAt = r.queuedAt; r.itag = itag ? +itag[1] : 0; r.guard = guard;
            r.track = r.group === 'api' ? 'api' : mime && /^audio(?:%2f|\/)/i.test(mime[1]) ? 'audio' : mime && /^video(?:%2f|\/)/i.test(mime[1]) ? 'video' : 'unknown';
            if (r.group === 'video' && originalPathname === '/videoplayback') {
                r.mediaKey = nextMediaKey;
                r.mediaKind = mime && /^audio(?:%2f|\/)/i.test(mime[1]) ? 'audio' : 'video';
            }
            requests[r.id] = r; queue.push(r);
            trace(r, 'net.queued', 'attempt=initial');
            if (failed) setTimeout(function () { trace(r, 'net.end', 'reason=module-unavailable'); remove(r); callback({ type: 'error', error: 'NaCl transport unavailable' }); }, 0);
            else pump();
            return r;
        }
        function moduleFailure(terminal, deferCallbacks) {
            crashed = crashed || terminal;
            clearTimeout(startTimer);
            quicAvailable = false;
            proxy.port = 0; proxy.secret = ''; proxy.base = '';
            if (failed) return;
            failed = true; ready = false; log.record('tls.module-error', 'NaCl transport unavailable');
            Object.keys(requests).forEach(function (id) {
                var r = requests[id];
                if (!r) return;
                var cb = r.callback;
                trace(r, 'net.end', 'reason=module-unavailable'); remove(r); r.callback = null;
                if (!cb) return;
                if (deferCallbacks) setTimeout(function () { cb({ type: 'error', error: 'NaCl transport unavailable' }); }, 0);
                else cb({ type: 'error', error: 'NaCl transport unavailable' });
            });
            notify();
        }
        container.addEventListener('message', function (event) {
            if (event.target && event.target !== module) return;
            var m = event.data;
            if (!m || typeof m !== 'object') return;
            if (m.type === 'quic-ready') {
                if (!ready || crashed) return;
                quicAvailable = m.ok === true;
                log.record('tls.quic-ready', quicAvailable ? 'UDP ready' : 'UDP bind failed');
                notify();
                return;
            }
            if (m.type === 'quic-fallback') {
                var pending = !m.proxy && requests[m.id];
                if (pending) {
                    pending.tlsReady = false;
                    pending.transport = ''; pending.cipher = '';
                }
                log.record('tls.quic-fallback', (m.proxy ? 'proxy' : 'xhr') + '; id=' + m.id +
                    (pending ? '; rid=' + pending.trace : '') + '; reason=' + m.reason);
                return;
            }
            if (m.type === 'proxy-ready') {
                if (proxyMode === 'off') {
                    proxy.port = 0; proxy.secret = ''; proxy.base = '';
                    postNative({ type: 'proxy-enable', enabled: false });
                } else if (m.ok && m.port > 0 && typeof m.secret === 'string' && m.secret) {
                    proxy.port = m.port; proxy.secret = m.secret;
                    proxy.base = 'http://127.0.0.1:' + m.port + '/' + m.secret + '/https/';
                    postNative({ type: 'proxy-mode', mode: mode });
                    log.record('tls.proxy', 'ready; port=' + m.port + '; mode=' + proxyMode);
                    promoteYouTubeAssets();
                    if (proxyMode === 'on') notifyPromote('all');
                } else {
                    proxy.port = 0; proxy.secret = ''; proxy.base = '';
                    log.record('tls.proxy', 'unavailable; code=' + m.code);
                }
                notify();
                return;
            }
            if (m.type === 'proxy-stats') {
                if (typeof m.completed === 'number') proxy.completed = m.completed;
                if (typeof m.errors === 'number') proxy.errors = m.errors;
                if (typeof m.tls === 'string' && m.tls) proxy.tls = m.tls.replace('TLSv', 'TLS ');
                notify();
                return;
            }
            if (m.type === 'diagnostics') {
                diagnostics = m.requests;
                if (extendedDiagnostics && logDiagnosticReply) {
                    logDiagnosticReply = false;
                    diagnostics.forEach(function (d) {
                        log.record('net.pending', 'rid=' + d.rid + '; id=' + d.id + '; kind=' + d.kind + '; host=' + d.host +
                            '; endpoint=' + d.endpoint + '; itag=' + d.itag + '; protocol=' + (d.protocol || 'unknown') + '; phase=' + d.phase + '; phaseMs=' + Math.round(d.phaseMs) +
                            '; received=' + d.received + '; wireReceived=' + d.wireReceived + '; idleReadMs=' + Math.round(d.idleReadMs) +
                            '; readPending=' + !!d.readPending + '; tickets=' + d.tickets);
                    });
                }
                return;
            }
            if (m.type === 'ready') {
                if (crashed) return;
                if (!m.ok) { log.record('tls.module-init', 'code=' + m.code); moduleFailure(true); return; }
                clearTimeout(startTimer);
                failed = false; ready = true; quicAvailable = m.quic === true;
                if (quicMode !== DEFAULT_QUIC_MODE) postNative({ type: 'quic-mode', quicMode: quicMode });
                log.record('tls.ready', 'Mbed TLS 3.6.7' + (quicAvailable ? ' + QUIC/H3' : '') + '; certificate and hostname verification required'); pump(); return;
            }
            var r = requests[m.id];
            if (!r || !r.callback) {
                if (extendedDiagnostics && m.diagnostic && (m.type === 'done' || m.type === 'error')) {
                    var d = m.diagnostic;
                    log.record('net.native-end', 'rid=' + d.rid + '; id=' + m.id + '; kind=' + d.kind + '; host=' + d.host + '; endpoint=' + d.endpoint + '; phase=' + d.phase + '; reason=' + (m.error || 'done'));
                    nativeTiming(d);
                }
                return;
            }
            if (m.type === 'tls') {
                r.tlsReady = true;
                if (!m.verified) { var rejected = r.callback; abort(r, 'certificate-rejected'); rejected({ type: 'error', error: 'Certificate verification failed' }); return; }
                r.transport = m.tls.replace('TLSv', 'TLS ');
                r.cipher = m.cipher || 'unknown';
                if (r.group === 'api') ciphers.api = r.cipher;
                if (r.group !== 'video') record(r.group, r.transport);
                log.record('tls.connection', r.group + '; ' + m.tls + '; cipher=' + r.cipher + '; verified=true; mode=' + r.mode + '; reused=' + !!m.reused + '; handshakeMs=' + Math.round(m.handshakeMs || 0) + '; rid=' + r.trace + '; id=' + r.id + '; kind=' + r.track);
            } else if (m.type === 'headers') {
                if (r.fallbackTimer) { clearTimeout(r.fallbackTimer); r.fallbackTimer = null; }
                var h = headers(m.headers), redirect = h.location && [301, 302, 303, 307, 308].indexOf(m.status) >= 0;
                r.status = m.status;
                if (r.group === 'video' && /^audio\//i.test(h['content-type'] || '')) r.track = 'audio';
                else if (r.group === 'video' && /^video\//i.test(h['content-type'] || '')) r.track = 'video';
                trace(r, 'net.headers', 'status=' + m.status + '; phase=' + (m.diagnostic ? m.diagnostic.phase : 'unknown'));
                if (redirect) {
                    var next;
                    try { next = resolve(root, h.location, r.url); } catch (_) {}
                    if (!next || next.protocol !== 'https:' || ++r.redirects > 10) {
                        var cb = r.callback; abort(r, 'redirect-rejected'); cb({ type: 'error', error: 'Unsafe or excessive redirect' }); return;
                    }
                    if (!postNative({ type: 'abort', id: r.id })) {
                        moduleFailure(true, true);
                        return;
                    }
                    trace(r, 'net.end', 'reason=redirect; status=' + m.status);
                    if (next.hostname.toLowerCase() !== r.parsed.hostname.toLowerCase()) { r.transport = ''; r.cipher = ''; r.tlsReady = false; }
                    if (next.host !== r.parsed.host) { delete r.headers.authorization; delete r.headers.cookie; }
                    if ((m.status === 303 && r.method !== 'HEAD') || ((m.status === 301 || m.status === 302) && r.method === 'POST')) {
                        r.method = 'GET'; r.body = new root.ArrayBuffer(0); delete r.headers['content-type'];
                    }
                    r.url = next.href; r.parsed = next; r.group = category(next); requeue(r); return;
                }
                if (m.status === 503 && !r.received && r.group === 'video' && r.originalPathname === '/videoplayback') {
                    if (r.pinnedFrom) unpinHost(r.pinnedFrom);
                    if (autoCdnFallback && !r.hostFallbackTried && tryRequestHostFallback(r, 'http-503', true)) return;
                }
                m.headers = h; m.url = r.url;
                r.mediaSuccess = m.status === 200 || m.status === 206;
                if (/^audio\//i.test(h['content-type'] || '')) r.mediaKind = 'audio';
            } else if (m.type === 'done' || m.type === 'error') {
                if (r.fallbackTimer) { clearTimeout(r.fallbackTimer); r.fallbackTimer = null; }
                if (m.type === 'error') {
                    var readOnlyYoutube = r.parsed.hostname === 'www.youtube.com' && (
                        r.method === 'GET' ||
                        (r.method === 'POST' && /^\/youtubei\/v1\/(?:browse|next|player|search|guide|get_setting|get_watch|config|account\/account_menu|account\/accounts_list|reel\/reel_item_watch)$/.test(r.parsed.pathname))
                    );
                    var transientDrop = !r.status && !r.received &&
                        /^(?:TCP(?: connect| read| write)?: -?\d+|QUIC\b.*|Truncated HTTP response)$/.test(m.error || '');
                    var canRetry = !!m.retryable || (readOnlyYoutube && transientDrop);
                    var maxRetries = readOnlyYoutube && (transientDrop || m.retryable) ? 3 : 1;
                    if (canRetry && r.retries < maxRetries) {
                        // Only the existing read-only allowlist may replay a sent POST before headers.
                        if (readOnlyYoutube && transientDrop && !r.tcpOnly &&
                            (r.transport === 'QUIC/H3' || /^QUIC\b/.test(m.error))) {
                            r.tcpOnly = true;
                            log.record('tls.quic-fallback', 'xhr; id=' + r.id + '; rid=' + r.trace + '; reason=' + m.error);
                        }
                        var retryDelay = r.retries === 0 ? 0 : (r.retries === 1 ? 250 : 750);
                        r.retries++;
                        trace(r, 'net.end', 'reason=retry; error=' + m.error); nativeTiming(m.diagnostic);
                        log.record('tls.retry', r.group + '; safe fresh connection retry; mode=' + r.mode);
                        if (retryDelay > 0) {
                            releaseSlot(r);
                            r.retryTimer = setTimeout(function () {
                                r.retryTimer = null;
                                if (!r.callback || requests[r.id] !== r) return;
                                requeue(r);
                            }, retryDelay);
                            schedulePump();
                        } else {
                            requeue(r);
                        }
                        return;
                    }
                    var errorReason = /^DNS:/.test(m.error) ? 'dns' : /^TCP(?: read| write)?:/.test(m.error) ? 'tcp' :
                        /^QUIC\b/.test(m.error) ? 'quic' :
                        /^(TLS|SSL|X509)/.test(m.error) ? 'tls' : m.error === 'Truncated HTTP response' ? 'truncated' : m.error === 'timeout' ? 'timeout' : '';
                    if (errorReason) cdnFailure(r, errorReason);
                    var fallbackableError = !r.status && !r.received && m.error &&
                        m.error !== 'abort' && m.error !== 'Connection limit' && m.error !== 'NaCl transport unavailable' &&
                        m.error !== 'Certificate verification failed' && m.error !== 'Invalid HTTP request' && !/^X509\b/i.test(m.error);
                    if (fallbackableError && r.pinnedFrom) unpinHost(r.pinnedFrom);
                    if (fallbackableError && autoCdnFallback && !r.hostFallbackTried &&
                        tryRequestHostFallback(r, errorReason || 'error', false)) {
                        nativeTiming(m.diagnostic);
                        return;
                    }
                }
                trace(r, 'net.end', 'reason=' + (m.error || 'done') + '; bytes=' + (r.received || 0) + '; status=' + (r.status || 0) + '; phase=' + (m.diagnostic ? m.diagnostic.phase : 'unknown'));
                if (m.type === 'done' && r.group === 'video' && r.mediaSuccess && r.received > 0) {
                    if (collectProblemCDNs) journal.success(r.parsed.hostname);
                    if (r.pinnedFrom && hostPins[r.pinnedFrom]) hostPins[r.pinnedFrom].at = Date.now();
                }
                nativeTiming(m.diagnostic); remove(r);
                if (m.type === 'done') stats.completed++;
                else { stats.errors++; log.record('tls.request-error', r.group + '; ' + m.error); }
                notify();
            } else if (m.type === 'data') {
                var first = !r.received; r.received = (r.received || 0) + m.body.byteLength;
                if (extendedDiagnostics && (first || Date.now() - r.lastProgress >= 1000)) {
                    trace(r, first ? 'net.first-data' : 'net.progress', 'bytes=' + r.received); r.lastProgress = Date.now();
                }
                stats.bytes += m.body.byteLength;
                if (r.mediaKind && r.mediaSuccess && r.mediaKey === mediaKey) {
                    var prevCdn = cdn[r.mediaKind], curHost = r.parsed.hostname.toLowerCase(), curBase = r.baseHost || curHost;
                    var cdnChanged = prevCdn.host !== curHost || prevCdn.baseHost !== curBase;
                    if (cdnChanged) cdn[r.mediaKind] = { host: curHost, baseHost: curBase };
                    if (r.transport) {
                        media[r.mediaKind] = r.transport;
                        ciphers[r.mediaKind] = r.cipher;
                        if (r.mediaKind === 'video' && !r.mediaRecorded) { r.mediaRecorded = true; record('video', r.transport); }
                        else notify();
                    } else if (cdnChanged) {
                        notify();
                    }
                }
            }
            r.callback(m);
        }, true);
        function onModuleFailure(event) {
            if (event.target === module) moduleFailure(true);
        }
        container.addEventListener('error', onModuleFailure, true);
        container.addEventListener('crash', onModuleFailure, true);
        function postNative(message) {
            if (!ready || failed || !module) return false;
            try { module.postMessage(message); return true; }
            catch (_) { return false; }
        }
        function startModule() {
            var previous = module;
            clearTimeout(startTimer);
            failed = crashed = ready = false;
            proxy.port = 0; proxy.secret = ''; proxy.base = ''; proxy.tls = 'unknown'; proxy.completed = 0; proxy.errors = 0;
            diagnostics = []; logDiagnosticReply = false;
            module = root.document.createElement('embed'); module.type = 'application/x-nacl'; module.src = 'tls-client.nmf';
            module.width = 1; module.height = 1;
            if (previous) container.removeChild(previous);
            startTimer = setTimeout(function () { if (!ready) moduleFailure(false); }, 30000);
            container.appendChild(module);
            notify();
        }
        var api = { request: request, abort: abort, summary: summary, problemCDNs: journal,
            cdnCode: cdnCode, cdnTag: cdnTag, fallbackHostUrl: fallbackHostUrl,
            proxyUrl: proxyUrl, rewriteAssetUrls: rewriteAssetUrls, rewriteHtml: rewriteHtml,
            onProxyPromote: function (fn) {
                if (typeof fn !== 'function') return function () {};
                promoteListeners.push(fn);
                return function () { promoteListeners = promoteListeners.filter(function (cb) { return cb !== fn; }); };
            },
            promoteScriptsForAuto: function () {
                if (proxyMode !== 'auto' || !proxy.base || promotedGroups.youtube_s) return false;
                return promoteGroup('youtube_s', 'script-error');
            },
            restartFailedModule: function () { if (failed) startModule(); },
            setCDNCollection: function (value) {
                collectProblemCDNs = value === true;
                journal.resetCandidates(); notify();
            },
            setAutoCdnFallback: function (value) {
                autoCdnFallback = value !== false;
                if (!autoCdnFallback) clearAutoPins();
                notify(); log.record('cdn.auto-fallback', autoCdnFallback ? 'on' : 'off');
            },
            switchServer: function () {
                var activeHost = cdn.video.host || currentMedia.host;
                var backupHost = currentMedia.backupHost;
                var activeCode = cdnCode(activeHost), backupCode = cdnCode(backupHost);
                if (backupHost && !currentMedia.switched && currentMedia.host &&
                    snNode(backupHost) !== snNode(currentMedia.host) &&
                    (!activeHost || (snNode(backupHost) !== snNode(activeHost) && (!activeCode || activeCode !== backupCode)))) {
                    var fromHost = currentMedia.host, fromKey = snNode(fromHost), activeKey = snNode(activeHost), switchedInFlight = 0;
                    pinHost(fromHost, backupHost, true);
                    if (currentMedia.pinnedKeys.indexOf(fromKey) < 0) currentMedia.pinnedKeys.push(fromKey);
                    if (activeKey && activeKey !== fromKey && activeKey !== snNode(backupHost)) {
                        pinHost(activeHost, backupHost, true);
                        if (currentMedia.pinnedKeys.indexOf(activeKey) < 0) currentMedia.pinnedKeys.push(activeKey);
                    }
                    currentMedia.switched = true;
                    cdn = { video: { host: '', baseHost: '' }, audio: { host: '', baseHost: '' } };
                    Object.keys(requests).forEach(function (id) {
                        var req = requests[id];
                        if (!req || req.status || req.received || req.hostFallbackTried || req.originalPathname !== '/videoplayback') return;
                        if (snNode(req.originalHost) !== fromKey && req.mediaKey !== currentMedia.mediaKey) return;
                        if (req.active) {
                            if (tryRequestHostFallback(req, 'manual', true)) switchedInFlight++;
                        } else {
                            var nextUrl = fallbackUrlForRequest(req);
                            if (nextUrl) {
                                try {
                                    var nextParsed = resolve(root, nextUrl);
                                    if (nextParsed && nextParsed.protocol === 'https:') {
                                        req.url = nextParsed.href; req.parsed = nextParsed; req.baseHost = nextParsed.hostname.toLowerCase();
                                        req.hostFallbackTried = true; req.pinnedFrom = fromKey;
                                        switchedInFlight++;
                                    }
                                } catch (_) {}
                            }
                        }
                    });
                    if (!switchedInFlight) {
                        var fromTag = cdnCode(activeHost || fromHost), toTag = cdnCode(backupHost);
                        log.record('cdn.switch', 'reason=manual-backup' + (fromTag || toTag ? '; cdn=' + (fromTag || '?').toLowerCase() + '>' + (toTag || '?').toLowerCase() : ''));
                    }
                    notify();
                    return { action: 'backup', switchedInFlight: switchedInFlight, targetCdn: cdnCode(backupHost) };
                }
                if (currentMedia.host) unpinHost(currentMedia.host);
                if (currentMedia.pinnedKeys && currentMedia.pinnedKeys.length) {
                    currentMedia.pinnedKeys.forEach(function (k) { unpinHost(k); });
                    currentMedia.pinnedKeys = [];
                }
                currentMedia.switched = false;
                cdn = { video: { host: '', baseHost: '' }, audio: { host: '', baseHost: '' } };
                media = { video: 'unknown', audio: 'unknown' }; last.video = 'unknown'; ciphers.video = ciphers.audio = 'unknown';
                log.record('cdn.switch', 'reason=manual-refresh');
                notify();
                return { action: 'refresh', switchedInFlight: 0, targetCdn: '' };
            },
            diagnosticsEnabled: function () { return extendedDiagnostics; },
            recordWork: function (rid, id, event, detail) {
                if (extendedDiagnostics) log.record(event, 'rid=' + rid + '; id=' + id + '; ' + detail);
            },
            setDiagnostics: function (value) {
                extendedDiagnostics = value !== false;
                logDiagnosticReply = false; diagnostics = [];
                postNative({ type: 'diagnostic-setting', enabled: extendedDiagnostics });
                log.record('diagnostics.mode', extendedDiagnostics ? 'extended' : 'basic');
            },
            setAssetProxy: function (value) {
                var next = validProxyMode(value);
                if (next === proxyMode && (proxy.port || next === 'off')) return;
                proxyMode = next;
                promotedGroups = {};
                probedGroups = {};
                if (proxyMode === 'off') {
                    proxy.port = 0; proxy.secret = ''; proxy.base = '';
                    postNative({ type: 'proxy-enable', enabled: false });
                } else {
                    if (!proxy.port) postNative({ type: 'proxy-enable', enabled: true, mode: mode });
                    else postNative({ type: 'proxy-mode', mode: mode });
                    promoteYouTubeAssets();
                }
                notifyPromote('all');
                notify(); log.record('tls.proxy-setting', proxyMode);
            },
            setMode: function (value) {
                mode = validMode(value);
                if (proxy.port) postNative({ type: 'proxy-mode', mode: mode });
                // Already-open connections retain their negotiated version until playback/reload creates new ones.
                notify(); log.record('tls.mode', mode);
            },
            setQuicMode: function (value) {
                quicMode = validQuicMode(value);
                postNative({ type: 'quic-mode', quicMode: quicMode });
                notify(); log.record('tls.quic-mode', quicMode);
            },
            system: function (group) { if (group === 'video' && (last.video !== 'unknown' || currentCdnLabel())) { last.video = 'unknown'; media = { video: 'unknown', audio: 'unknown' }; ciphers.video = ciphers.audio = 'unknown'; cdn = { video: { host: '', baseHost: '' }, audio: { host: '', baseHost: '' } }; currentMedia = { mediaKey: '', host: '', backupHost: '', switched: false, pinnedKeys: [] }; notify(); } },
            inspect: function (recordReply) { if (!extendedDiagnostics) return []; if (recordReply) logDiagnosticReply = true; postNative({ type: 'inspect' }); return diagnostics; },
            install: function (win) { install(win, api); }
        };
        startModule();
        return api;
    }
    function install(win, transport) {
        var NativeXHR = win.XMLHttpRequest, NativeBuffer = win.ArrayBuffer, NativeBytes = win.Uint8Array;
        var nativeSetBytes = NativeBytes.prototype.set, live = [], assemblyPeakBytes = 0;
        win.__legacyXHRMemory = function () {
            if (!transport.diagnosticsEnabled()) return null;
            var pending = 0;
            live.forEach(function (xhr) { pending += xhr._binaryView ? xhr._binaryView.byteLength : xhr._length; });
            return { pendingBytes: pending, pendingRequests: live.length, assemblyPeakBytes: assemblyPeakBytes };
        };
        var interactionAt = -Infinity, leaving = false;
        function interacted() { interactionAt = Date.now(); }
        function unloading() { leaving = true; }
        win.addEventListener('keydown', interacted, true);
        win.addEventListener('pointerdown', interacted, true);
        win.addEventListener('seeking', interacted, true);
        win.addEventListener('hashchange', interacted, true);
        win.addEventListener('beforeunload', unloading);
        function playbackGuard() {
            var hash = win.location && win.location.hash;
            var video = win.document.querySelector && win.document.querySelector('video');
            return function () {
                return !leaving && win.navigator.onLine !== false && video && win.document.querySelector('video') === video &&
                    (!win.location || win.location.hash === hash) && Date.now() - interactionAt > 3000 && !video.paused && !video.seeking;
            };
        }
        function events(object) {
            var listeners = {};
            object.addEventListener = function (type, cb) { (listeners[type] || (listeners[type] = [])).push(cb); };
            object.removeEventListener = function (type, cb) { var list = listeners[type] || []; listeners[type] = list.filter(function (fn) { return fn !== cb; }); };
            object._event = function (type, loaded, total) {
                var event = { type: type, target: object, currentTarget: object, loaded: loaded || 0, total: total || 0, lengthComputable: total > 0 };
                var callbacks = (listeners[type] || []).slice(); if (typeof object['on' + type] === 'function') callbacks.unshift(object['on' + type]);
                var measured = transport.diagnosticsEnabled() && object._nativeId, started = measured ? Date.now() : 0;
                var rid = object._traceId, id = object._nativeId, ready = object._state;
                callbacks.forEach(function (cb, index) {
                    var callbackStart = measured ? Date.now() : 0;
                    try { if (typeof cb === 'function') cb.call(object, event); else if (cb && cb.handleEvent) cb.handleEvent(event); }
                    catch (e) { setTimeout(function () { throw e; }, 0); }
                    if (measured && Date.now() - callbackStart >= 100) transport.recordWork(rid, id, 'net.xhr-callback',
                        'event=' + type + '; index=' + index + '; elapsedMs=' + (Date.now() - callbackStart));
                });
                if (measured && Date.now() - started >= 100) transport.recordWork(rid, id, 'net.xhr-event',
                    'event=' + type + '; state=' + ready + '; callbacks=' + callbacks.length + '; elapsedMs=' + (Date.now() - started));
            };
        }
        function XHR() {
            this.upload = {}; events(this.upload); events(this);
            this._native = null; this._request = null; this._state = 0; this._status = 0; this._statusText = ''; this._url = '';
            this._headers = {}; this._responseHeaders = {}; this._chunks = []; this._chunkCount = 0; this._length = 0; this._body = null; this._binaryView = null;
            this.timeout = 0; this.withCredentials = false; this.responseType = ''; this._sent = false;
            this._generation = 0; resetText(this);
        }
        function resetText(xhr) {
            xhr._text = ''; xhr._decodeIndex = 0; xhr._textFinal = false; xhr._jsonReady = false; xhr._json = null;
            xhr._decoder = { need: 0, code: 0, lower: 128, upper: 191, first: true };
            xhr._lastProgress = -Infinity;
        }
        function state(xhr, value) { xhr._state = value; xhr._event('readystatechange'); }
        function untrack(xhr) { clearTimeout(xhr._timer); live = live.filter(function (item) { return item !== xhr; }); xhr._request = null; xhr._sent = false; }
        function resetResponse(xhr) {
            xhr._chunks = []; xhr._chunkCount = 0; xhr._body = null; xhr._binaryView = null; xhr._length = 0;
            xhr._status = 0; xhr._statusText = ''; xhr._responseHeaders = {}; xhr._url = '';
            resetText(xhr);
        }
        function fail(xhr, type) {
            var generation = xhr._generation;
            transport.abort(xhr._request, type); untrack(xhr); resetResponse(xhr);
            state(xhr, 4);
            if (xhr._generation !== generation) return;
            xhr._event(type);
            if (xhr._generation === generation) xhr._event('loadend');
        }
        XHR.prototype.open = function (method, url, async, user, password) {
            this.abort(); this._method = String(method).toUpperCase(); this._headers = {}; this._responseHeaders = {}; this._chunks = []; this._chunkCount = 0; this._length = 0; this._body = null; this._binaryView = null;
            this._generation++;
            this._traceId = this._nativeId = 0;
            resetText(this);
            this._status = 0; this._statusText = ''; this._url = ''; this._native = null;
            var u = resolve(win, url);
            this._target = u.href;
            this._rewriteAssets = u.protocol === 'https:' &&
                (u.hostname === 'www.youtube.com' || u.hostname === 'youtubei.googleapis.com') &&
                u.pathname.indexOf('/youtubei/v1/') === 0;
            if (u.protocol !== 'https:') {
                if (u.protocol === 'http:') transport.system(category(u));
                this._native = new NativeXHR(); var self = this;
                ['readystatechange', 'loadstart', 'progress', 'abort', 'error', 'timeout', 'load', 'loadend'].forEach(function (name) {
                    self._native.addEventListener(name, function (event) { self._event(name, event.loaded, event.total); });
                });
                this._native.open(method, url, async === undefined ? true : async, user, password); return;
            }
            if (async === false) throw new Error('Synchronous HTTPS XHR is unavailable through NaCl');
            if (u.username || u.password || user || password) throw new Error('URL credentials are unsupported');
            state(this, 1);
        };
        XHR.prototype.setRequestHeader = function (name, value) {
            if (this._native) { this._native.setRequestHeader(name, value); return; }
            if (this._state !== 1 || this._sent) throw new Error('InvalidStateError');
            name = String(name).toLowerCase(); value = String(value);
            if (!/^[a-z0-9!#$%&'*+.^_`|~-]+$/.test(name) || /[\r\n]/.test(value)) throw new Error('Invalid HTTP header');
            this._headers[name] = this._headers[name] ? this._headers[name] + ', ' + value : value;
        };
        XHR.prototype.getResponseHeader = function (name) {
            return this._native ? this._native.getResponseHeader(name) : this._state < 2 ? null : this._responseHeaders[String(name).toLowerCase()] || null;
        };
        XHR.prototype.getAllResponseHeaders = function () {
            if (this._native) return this._native.getAllResponseHeaders();
            if (this._state < 2) return '';
            var lines = [], h = this._responseHeaders;
            Object.keys(h).forEach(function (name) { lines.push(name + ': ' + h[name] + '\r\n'); }); return lines.join('');
        };
        XHR.prototype.overrideMimeType = function (value) { this._mime = String(value); if (this._native) this._native.overrideMimeType(value); };
        XHR.prototype.abort = function () {
            if (this._native) { this._native.abort(); return; }
            var generation = this._generation;
            if (this._sent) fail(this, 'abort');
            if (this._generation === generation) { resetResponse(this); this._state = 0; }
        };
        XHR.prototype.send = function (value) {
            if (this._native) { this._native.timeout = this.timeout; this._native.withCredentials = this.withCredentials; this._native.responseType = this.responseType; this._native.send(value); return; }
            if (this._state !== 1 || this._sent) throw new Error('InvalidStateError');
            if (['', 'text', 'arraybuffer', 'blob', 'json', 'document'].indexOf(this.responseType) < 0) throw new Error('Unsupported responseType');
            var self = this, generation = this._generation; this._sent = true; live.push(this); this._event('loadstart');
            if (this._generation !== generation || !this._sent) return;
            if (this.timeout > 0) this._timer = setTimeout(function () { if (self._generation === generation && self._sent) fail(self, 'timeout'); }, this.timeout);
            if (value !== undefined && value !== null && typeof value === 'string' && !this._headers['content-type']) this._headers['content-type'] = 'text/plain;charset=UTF-8';
            var requestBody;
            var preparing = true;
            function sendBody(body) {
                if (preparing) { requestBody = body; return; }
                if (!self._sent || self._generation !== generation) return;
                if (!body) { fail(self, 'error'); return; }
                self._request = transport.request(self._method, self._target, self._headers, body, function (m) {
                    if (!self._sent || self._generation !== generation) return;
                    if (self._request) self._traceId = self._request.trace;
                    self._nativeId = m.id;
                    if (m.type === 'headers') {
                        self._status = m.status; self._statusText = m.statusText; self._responseHeaders = m.headers; self._url = m.url; state(self, 2);
                    } else if (m.type === 'data') {
                        try {
                            var expected = +self._responseHeaders['content-length'];
                            var encoding = self._responseHeaders['content-encoding'];
                            if (!self._length && (self.responseType === 'arraybuffer' || self.responseType === 'blob') &&
                                expected > 0 && expected <= 64 * 1024 * 1024 && expected % 1 === 0 &&
                                (!encoding || encoding === 'identity') && !self._responseHeaders['transfer-encoding']) {
                                self._body = new NativeBuffer(expected); self._binaryView = new NativeBytes(self._body);
                            }
                            if (self._binaryView && self._length + m.body.byteLength > self._binaryView.byteLength) {
                                self._chunks.push(self._body.slice(0, self._length)); self._body = null; self._binaryView = null;
                            }
                            if (self._binaryView) nativeSetBytes.call(self._binaryView, new NativeBytes(m.body), self._length);
                            else self._chunks.push(m.body);
                            self._length += m.body.byteLength;
                            self._chunkCount++;
                        } catch (_) { fail(self, 'error'); return; }
                        var now = Date.now();
                        if (now - self._lastProgress < 50) return;
                        self._lastProgress = now;
                        state(self, 3);
                        if (self._sent && self._generation === generation) self._event('progress', self._length, +self._responseHeaders['content-length'] || 0);
                    } else if (m.type === 'done') {
                        var measured = transport.diagnosticsEnabled(), started = measured ? Date.now() : 0;
                        var rid = self._traceId, id = self._nativeId, length = self._length, chunks = self._chunkCount, assembleMs = 0;
                        try {
                            var total = +self._responseHeaders['content-length'] || 0;
                            self._event('progress', self._length, total);
                            if (!self._sent || self._generation !== generation) return;
                            var assembleStart = measured ? Date.now() : 0;
                            // Match native XHR: the response belongs to the requesting window.
                            if (self.responseType === 'arraybuffer' || self.responseType === 'blob') {
                                var assemblyBytes = self._binaryView ? self._binaryView.byteLength : self._length;
                                if (self._binaryView) {
                                    if (self._length !== self._body.byteLength) {
                                        self._body = self._body.slice(0, self._length); assemblyBytes += self._body.byteLength;
                                    }
                                } else {
                                    var reused = self._chunks.length === 1 && self._chunks[0] instanceof NativeBuffer;
                                    self._body = combine(self._chunks, self._length, NativeBuffer, NativeBytes, nativeSetBytes);
                                    if (!reused) assemblyBytes += self._body.byteLength;
                                }
                                if (measured) assemblyPeakBytes = Math.max(assemblyPeakBytes, assemblyBytes);
                                self._binaryView = null;
                            }
                            else decoded(self, true);
                            if (measured) assembleMs = Date.now() - assembleStart;
                            self._chunks = []; untrack(self);
                            state(self, 4);
                            if (self._generation !== generation || self._state !== 4) return;
                            self._event('load', self._length, total);
                            if (self._generation === generation && self._state === 4) self._event('loadend', self._length, total);
                        } catch (_) {
                            if (self._sent && self._generation === generation) fail(self, 'error');
                        } finally {
                            if (measured) transport.recordWork(rid, id, 'net.xhr-done', 'bytes=' + length + '; chunks=' + chunks +
                                '; assembleMs=' + assembleMs + '; elapsedMs=' + (Date.now() - started));
                        }
                    } else if (m.type === 'error') fail(self, m.error === 'timeout' ? 'timeout' : 'error');
                }, playbackGuard());
                self.upload._event('loadstart'); self.upload._event('progress', body.byteLength, body.byteLength);
                self.upload._event('load'); self.upload._event('loadend');
            }
            try {
                bytes(win, this._method === 'GET' || this._method === 'HEAD' ? null : value, sendBody);
            } catch (_) {
                if (this._sent && this._generation === generation) fail(this, 'error');
                return;
            }
            preparing = false;
            if (requestBody !== undefined) sendBody(requestBody);
        };
        function decoded(xhr, final) {
            if (xhr._textFinal) return xhr._text;
            var parts = [];
            while (xhr._decodeIndex < xhr._chunks.length) parts.push(text(xhr._chunks[xhr._decodeIndex++], xhr._decoder, false));
            if (final) { parts.push(text(new root.ArrayBuffer(0), xhr._decoder, true)); xhr._textFinal = true; }
            xhr._text += parts.join('');
            if (final && xhr._rewriteAssets) xhr._text = transport.rewriteAssetUrls(xhr._text);
            return xhr._text;
        }
        function responseText(xhr) {
            if (xhr.responseType && xhr.responseType !== 'text') throw new Error('InvalidStateError');
            return xhr._state < 3 ? '' : decoded(xhr);
        }
        function responseXML(xhr) {
            if (xhr._state !== 4) return null;
            var mime = xhr._mime || xhr._responseHeaders['content-type'] || 'text/xml';
            return new win.DOMParser().parseFromString(decoded(xhr), mime.indexOf('text/html') === 0 ? 'text/html' : 'text/xml');
        }
        var getters = {
            readyState: function () { return this._state; }, status: function () { return this._status; }, statusText: function () { return this._statusText; },
            responseURL: function () { return this._url; }, responseText: function () { return responseText(this); }, responseXML: function () { return responseXML(this); },
            response: function () {
                if (!this.responseType || this.responseType === 'text') return responseText(this);
                if (this._state !== 4 || !this._status) return null;
                if (this.responseType === 'arraybuffer') return this._body;
                if (this.responseType === 'blob') return new win.Blob([this._body], { type: this._mime || this._responseHeaders['content-type'] || '' });
                if (this.responseType === 'document') return responseXML(this);
                if (!this._jsonReady) {
                    try { this._json = JSON.parse(decoded(this)); } catch (_) { this._json = null; }
                    this._jsonReady = true;
                }
                return this._json;
            }
        };
        Object.keys(getters).forEach(function (key) { Object.defineProperty(XHR.prototype, key, { get: function () { return this._native ? this._native[key] : getters[key].call(this); } }); });
        ['UNSENT', 'OPENED', 'HEADERS_RECEIVED', 'LOADING', 'DONE'].forEach(function (name, index) { XHR[name] = XHR.prototype[name] = index; });
        win.XMLHttpRequest = XHR;
        // The compatibility bundle installs whatwg-fetch over this XHR implementation.
        win.fetch = undefined;
        if (win.navigator.sendBeacon) win.navigator.sendBeacon = function (url, data) {
            try { var xhr = new XHR(); xhr.open('POST', url, true); xhr.send(data); return true; } catch (_) { return false; }
        };
        win.addEventListener('unload', function () { live.slice().forEach(function (xhr) { xhr.abort(); }); });
    }
    root.LegacyTLS = { create: create, install: install };
}(typeof window !== 'undefined' ? window : this));
