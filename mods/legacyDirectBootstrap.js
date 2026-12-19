import 'core-js/stable';
import 'whatwg-fetch';

window.__legacyDirect = true;

// The old WebKit needs core-js's generic set(), but its per-byte fallback is too
// expensive for media buffers. Keep that fallback for non-byte-array inputs.
let fastByteSet;
function installFastByteCopy() {
    if (!parent.__legacyTLS || Uint8Array.prototype.set === fastByteSet) return;
    const nativeSet = parent.Uint8Array.prototype.set;
    const compatibleSet = Uint8Array.prototype.set;
    const nativeTag = parent.Object.prototype.toString;
    fastByteSet = function (source, offset) {
            if (nativeTag.call(this) === '[object Uint8Array]' && nativeTag.call(source) === '[object Uint8Array]' &&
                (offset === undefined || (typeof offset === 'number' && isFinite(offset) && offset >= 0 && Math.floor(offset) === offset))) {
                return nativeSet.call(this, source, offset === undefined ? 0 : offset);
            }
            return compatibleSet.apply(this, arguments);
    };
    // This WebKit marks the method non-configurable but keeps its value writable.
    Object.defineProperty(Uint8Array.prototype, 'set', { value: fastByteSet });
}
installFastByteCopy();
if (document.readyState === 'loading') window.addEventListener('DOMContentLoaded', installFastByteCopy, false);

// Keep YouTube's current-account callback; do not cache credentials ourselves.
let playerAuthorization;
window.yt = window.yt || {};
window.yt.player = window.yt.player || {};
window.yt.player.Application = window.yt.player.Application || {};
['create', 'createAlternate'].forEach(function (name) {
    let create;
    Object.defineProperty(window.yt.player.Application, name, {
        configurable: true,
        get: function () { return create; },
        set: function (value) {
            create = typeof value === 'function' ? function () {
                playerAuthorization = arguments[3];
                installFastByteCopy();
                const result = value.apply(this, arguments);
                installFastByteCopy();
                return result;
            } : value;
        }
    });
});

// The document keeps the widget origin; resolve YouTube's relative API URLs.
let urlParser;
const open = XMLHttpRequest.prototype.open;
XMLHttpRequest.prototype.open = function (method, url) {
    const args = Array.prototype.slice.call(arguments);
    const value = String(url);
    let target;
    // Full URLs need no JS URL parser: long media/statistics queries are costly
    // to parse character by character on the old WebKit.
    if (parent.__legacyTLS && /^https?:\/\//i.test(value)) {
        urlParser = urlParser || parent.document.createElement('a');
        urlParser.href = value;
        target = urlParser;
    } else {
        target = new URL(value, 'https://www.youtube.com/tv');
    }
    // An empty document hostname turns ///api/stats/... into https://api/stats/....
    if (target.hostname === 'api' && /^\/stats\/(playback|watchtime|qoe|delayplay|atr|engage)$/.test(target.pathname)) {
        target.hostname = 'www.youtube.com';
        target.pathname = '/api' + target.pathname;
    }
    args[1] = target.href;
    const xhr = this;
    const host = target.hostname;
    const history = target.protocol === 'https:' && host === 'www.youtube.com' && /^\/api\/stats\/(playback|watchtime)$/.test(target.pathname)
        ? { name: target.pathname.split('/').pop(), authorized: false } : null;
    xhr.__legacyHistory = history;
    xhr.__legacyRequest = { method: method, host: host };
    if (!xhr.__legacyListeners) {
        xhr.__legacyListeners = true;
        xhr.addEventListener('load', function () {
            const request = xhr.__legacyRequest, currentHistory = xhr.__legacyHistory;
            if (currentHistory) window.__legacyLog.record('history.result', currentHistory.name + '; HTTP=' + xhr.status + '; authorized=' + currentHistory.authorized);
            else if (xhr.status >= 400) window.__legacyLog.record('http.result', request.method + ' ' + request.host + '; HTTP=' + xhr.status);
        });
        xhr.addEventListener('error', function () {
            const request = xhr.__legacyRequest;
            window.__legacyLog.record('http.error', request.method + ' ' + request.host + '; HTTP=' + xhr.status);
        });
    }
    return open.apply(this, args);
};
const setHeader = XMLHttpRequest.prototype.setRequestHeader;
XMLHttpRequest.prototype.setRequestHeader = function (name, value) {
    if (this.__legacyHistory && String(name).toLowerCase() === 'authorization') this.__legacyHistory.authorized = true;
    return setHeader.apply(this, arguments);
};
const send = XMLHttpRequest.prototype.send;
XMLHttpRequest.prototype.send = function () {
    const xhr = this, args = arguments, history = xhr.__legacyHistory;
    if (!history || history.authorized || typeof playerAuthorization !== 'function') return send.apply(xhr, args);
    // The native player suppresses this header on a local widget document.
    let authorization;
    try { authorization = playerAuthorization(); }
    catch (error) {
        window.__legacyLog.record('history.auth-error', 'Player authorization callback failed');
        return send.apply(xhr, args);
    }
    Promise.resolve(authorization && (authorization.pendingResult || authorization)).then(function (credentials) {
        if (xhr.readyState !== 1 || xhr.__legacyHistory !== history) return;
        if (credentials && !credentials.signedOut && credentials.token) {
            try {
                setHeader.call(xhr, 'Authorization', 'Bearer ' + credentials.token);
                history.authorized = true;
            } catch (error) {
                window.__legacyLog.record('history.auth-error', 'Player authorization header unavailable');
            }
        }
        return send.apply(xhr, args);
    }, function () {
        if (xhr.readyState !== 1 || xhr.__legacyHistory !== history) return;
        window.__legacyLog.record('history.auth-error', 'Player authorization unavailable');
        return send.apply(xhr, args);
    });
};
// Route dynamic DOM asset loads (scripts, styles, images) through the local NaCl TLS proxy when active.
if (parent.__legacyTLS && typeof parent.__legacyTLS.proxyUrl === 'function') {
    const proxyUrl = parent.__legacyTLS.proxyUrl;
    const rewriteAssetUrls = parent.__legacyTLS.rewriteAssetUrls;
    const nativeSetAttribute = Element.prototype.setAttribute;
    const rewriteStyleBg = function (node) {
        if (!node || node.nodeType !== 1 || !node.style) return;
        const bi = node.style.backgroundImage;
        if (!bi || bi.indexOf('url(') < 0) return;
        const nextBi = rewriteAssetUrls(bi);
        if (nextBi !== bi) node.style.backgroundImage = nextBi;
    };
    const rewriteElementUrls = function (node) {
        if (!node || node.nodeType !== 1) return;
        const tag = node.tagName;
        if (tag === 'SCRIPT' || tag === 'IMG') {
            const src = node.getAttribute('src');
            if (src) {
                const next = proxyUrl(src);
                if (next !== src) nativeSetAttribute.call(node, 'src', next);
            }
        } else if (tag === 'LINK') {
            const href = node.getAttribute('href');
            if (href) {
                const next = proxyUrl(href);
                if (next !== href) nativeSetAttribute.call(node, 'href', next);
            }
        }
        rewriteStyleBg(node);
    };
    const rewriteSubtreeAssets = function (root) {
        if (!root || root.nodeType !== 1) return;
        rewriteElementUrls(root);
        if (!root.firstElementChild || !root.querySelectorAll) return;
        const styled = root.querySelectorAll('[style]');
        for (let i = 0; i < styled.length; i++) rewriteStyleBg(styled[i]);
        const imgs = root.querySelectorAll('img[src]');
        for (let i = 0; i < imgs.length; i++) rewriteElementUrls(imgs[i]);
    };
    Element.prototype.setAttribute = function (name, value) {
        const lower = String(name).toLowerCase();
        const tag = this && this.tagName;
        if (((lower === 'src' && (tag === 'SCRIPT' || tag === 'IMG')) || (lower === 'href' && tag === 'LINK')) && value) {
            value = proxyUrl(String(value));
        } else if (lower === 'style' && value && String(value).indexOf('url(') >= 0) {
            value = rewriteAssetUrls(String(value));
        }
        return nativeSetAttribute.call(this, name, value);
    };
    const nativeAppendChild = Node.prototype.appendChild;
    Node.prototype.appendChild = function (child) {
        rewriteElementUrls(child);
        return nativeAppendChild.call(this, child);
    };
    const nativeInsertBefore = Node.prototype.insertBefore;
    Node.prototype.insertBefore = function (child, ref) {
        rewriteElementUrls(child);
        return nativeInsertBefore.call(this, child, ref);
    };
    if (window.CSSStyleDeclaration && CSSStyleDeclaration.prototype && typeof CSSStyleDeclaration.prototype.setProperty === 'function') {
        const nativeSetProperty = CSSStyleDeclaration.prototype.setProperty;
        CSSStyleDeclaration.prototype.setProperty = function (prop, value, priority) {
            const lower = String(prop).toLowerCase();
            if ((lower === 'background-image' || lower === 'background') && value && String(value).indexOf('url(') >= 0) {
                value = rewriteAssetUrls(String(value));
            }
            return nativeSetProperty.call(this, prop, value, priority);
        };
    }
    const ObserverCtor = window.MutationObserver || window.WebKitMutationObserver;
    let assetObserver = null;
    const ensureAssetObserver = function () {
        if (assetObserver || !ObserverCtor || !document.documentElement) return;
        assetObserver = new ObserverCtor(function (records) {
            for (let i = 0; i < records.length; i++) {
                const rec = records[i];
                if (rec.type === 'attributes') {
                    if (rec.attributeName === 'style') rewriteStyleBg(rec.target);
                    else if (rec.attributeName === 'src') rewriteElementUrls(rec.target);
                } else if (rec.type === 'childList' && rec.addedNodes) {
                    for (let j = 0; j < rec.addedNodes.length; j++) {
                        rewriteSubtreeAssets(rec.addedNodes[j]);
                    }
                }
            }
        });
        assetObserver.observe(document.documentElement, {
            attributes: true,
            attributeFilter: ['style', 'src'],
            childList: true,
            subtree: true
        });
    };
    const syncAssetObserver = function () {
        const state = parent.__legacyTLS.summary();
        if (state.proxy && (state.proxyMode === 'on' || state.proxyPromoted.length)) {
            ensureAssetObserver();
        } else if (assetObserver) {
            assetObserver.disconnect();
            assetObserver = null;
        }
    };
    syncAssetObserver();
    let unsubPromote = null;
    if (typeof parent.__legacyTLS.onProxyPromote === 'function') {
        unsubPromote = parent.__legacyTLS.onProxyPromote(function () {
            try {
                syncAssetObserver();
                rewriteSubtreeAssets(document.documentElement);
                // Reload stylesheets only if their URL changed, including the proxy session prefix.
                const sheets = document.querySelectorAll('link[rel~="stylesheet"][href]');
                for (let i = 0; i < sheets.length; i++) rewriteElementUrls(sheets[i]);
            } catch (_) {}
        });
    }
    window.addEventListener('unload', function () {
        if (unsubPromote) unsubPromote();
        if (assetObserver) {
            assetObserver.disconnect();
            assetObserver = null;
        }
    });
}

// YouTube uses the newer options-object overload; 2016 WebKit accepts a string.
[window].forEach(function (target) {
    const native = target.__legacyNativePostMessage || target.postMessage;
    target.__legacyNativePostMessage = native;
    target.postMessage = function (message, options, transfer) {
        // Adapt the options overload without retaining the frame in its parent.
        const origin = options !== null && typeof options === 'object' ? (options.targetOrigin === undefined ? '*' : options.targetOrigin) : options;
        const args = [message, origin];
        const transfers = options !== null && typeof options === 'object' ? options.transfer : transfer;
        if (transfers) args.push(transfers);
        return native.apply(target, args);
    };
});
