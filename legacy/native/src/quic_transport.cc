#include "quic_transport.h"
#include "youtube_server_name.h"

#include <algorithm>
#include <cctype>
#include <cstdio>
#include <cstdlib>
#include <cstring>
#include <map>
#include <memory>
#include <string>
#include <utility>
#include <vector>

#include <arpa/inet.h>
#include <netinet/in.h>
#include <sys/socket.h>

#include "ppapi/c/pp_bool.h"
#include "ppapi/c/pp_completion_callback.h"
#include "ppapi/c/pp_errors.h"
#include "ppapi/c/ppb_core.h"
#include "ppapi/c/ppb_net_address.h"
#include "ppapi/c/ppb_udp_socket.h"
#include "ppapi/cpp/core.h"
#include "ppapi/cpp/host_resolver.h"
#include "ppapi/cpp/module.h"
#include "ppapi/cpp/var_array_buffer.h"
#include "ppapi/utility/completion_callback_factory.h"

#include "picotls.h"
#include "ptls_mbedtls.h"
#include "picoquic.h"
#include "picoquic_internal.h"
#include "h3zero.h"
#include "h3zero_common.h"
#include "zlib.h"

extern "C" ptls_mbedtls_verify_certificate_t* ptls_mbedssl_init_verify_certificate_complete(
    mbedtls_x509_crt* trust_ca, mbedtls_x509_crl* trust_crl,
    int (*f_vrfy)(void*, mbedtls_x509_crt*, int, uint32_t*), void* p_vrfy);

namespace {

const size_t kMaxPooledConns = 12;
const size_t kMaxStreamsPerConn = 16;
const size_t kMaxHeaderBlockBytes = 65536;
const double kHandshakeTimeoutSec = 2.5;
const double kIdleConnTimeoutSec = 25.0;

// Each TLS 1.3 suite registered by picoquic's Mbed TLS backend has a distinct AEAD.
const char* NegotiatedCipher(const picoquic_cnx_t* cnx) {
    const ptls_aead_context_t* ctx = static_cast<const ptls_aead_context_t*>(
        cnx->crypto_context[picoquic_epoch_1rtt].aead_encrypt);
    if (!ctx) return "unknown";
    if (ctx->algo == ptls_mbedtls_aes128gcmsha256.aead) return ptls_mbedtls_aes128gcmsha256.name;
    if (ctx->algo == ptls_mbedtls_aes256gcmsha384.aead) return ptls_mbedtls_aes256gcmsha384.name;
    if (ctx->algo == ptls_mbedtls_chacha20poly1305sha256.aead) return ptls_mbedtls_chacha20poly1305sha256.name;
    return "unknown";
}

std::string LowerStr(std::string s) {
    for (size_t i = 0; i < s.size(); ++i) {
        s[i] = static_cast<char>(std::tolower(static_cast<unsigned char>(s[i])));
    }
    return s;
}

std::string TrimStr(const std::string& s) {
    const size_t start = s.find_first_not_of(" \t");
    if (start == std::string::npos) return "";
    const size_t end = s.find_last_not_of(" \t");
    return s.substr(start, end - start + 1);
}

std::string DecimalStr(uint64_t n) {
    char buf[32];
    snprintf(buf, sizeof(buf), "%llu", static_cast<unsigned long long>(n));
    return buf;
}

std::string SignedDecimalStr(int64_t n) {
    char buf[32];
    snprintf(buf, sizeof(buf), "%lld", static_cast<long long>(n));
    return buf;
}

std::string HexStr(uint64_t n) {
    char buf[32];
    snprintf(buf, sizeof(buf), "0x%llx", static_cast<unsigned long long>(n));
    return buf;
}

bool ParseUint64(const std::string& s, uint64_t* out) {
    if (s.empty()) return false;
    uint64_t v = 0;
    for (size_t i = 0; i < s.size(); ++i) {
        const char c = s[i];
        if (c < '0' || c > '9') return false;
        const uint64_t d = static_cast<uint64_t>(c - '0');
        if (v > (UINT64_MAX - d) / 10) return false;
        v = v * 10 + d;
    }
    *out = v;
    return true;
}

bool IsCertAlertError(uint64_t err) {
    // QUIC CRYPTO_ERROR range is 0x100 + TLS alert code.
    // 42..51: bad_certificate .. decrypt_error; 112..116: unrecognized_name, bad_cert_status, certificate_required.
    return (err >= 0x12a && err <= 0x133) || err == 0x170 || err == 0x171 || err == 0x174;
}

const char* StatusTextForCode(int status) {
    switch (status) {
        case 200: return "OK";
        case 201: return "Created";
        case 202: return "Accepted";
        case 204: return "No Content";
        case 206: return "Partial Content";
        case 301: return "Moved Permanently";
        case 302: return "Found";
        case 303: return "See Other";
        case 304: return "Not Modified";
        case 307: return "Temporary Redirect";
        case 308: return "Permanent Redirect";
        case 400: return "Bad Request";
        case 401: return "Unauthorized";
        case 403: return "Forbidden";
        case 404: return "Not Found";
        case 405: return "Method Not Allowed";
        case 410: return "Gone";
        case 416: return "Range Not Satisfiable";
        case 429: return "Too Many Requests";
        case 500: return "Internal Server Error";
        case 502: return "Bad Gateway";
        case 503: return "Service Unavailable";
        case 504: return "Gateway Timeout";
        default: return "";
    }
}

void FreeVerifierKeepCa(ptls_verify_certificate_t* v) {
    if (!v) return;
    ptls_mbedtls_verify_certificate_t* mv = reinterpret_cast<ptls_mbedtls_verify_certificate_t*>(v);
    mv->trust_ca = NULL;
    mv->trust_crl = NULL;
    free(mv);
}

// RFC 9204 Appendix A: Complete 99-entry QPACK Static Table (indices 0..98).
struct QpackStaticEntry {
    const char* name;
    const char* value;
};

const QpackStaticEntry kQpackStatic[99] = {
    {":authority", ""},
    {":path", "/"},
    {"age", "0"},
    {"content-disposition", ""},
    {"content-length", "0"},
    {"cookie", ""},
    {"date", ""},
    {"etag", ""},
    {"if-modified-since", ""},
    {"if-none-match", ""},
    {"last-modified", ""},
    {"link", ""},
    {"location", ""},
    {"referer", ""},
    {"set-cookie", ""},
    {":method", "CONNECT"},
    {":method", "DELETE"},
    {":method", "GET"},
    {":method", "HEAD"},
    {":method", "OPTIONS"},
    {":method", "POST"},
    {":method", "PUT"},
    {":scheme", "http"},
    {":scheme", "https"},
    {":status", "103"},
    {":status", "200"},
    {":status", "304"},
    {":status", "404"},
    {":status", "503"},
    {"accept", "*/*"},
    {"accept", "application/dns-message"},
    {"accept-encoding", "gzip, deflate, br"},
    {"accept-ranges", "bytes"},
    {"access-control-allow-headers", "cache-control"},
    {"access-control-allow-headers", "content-type"},
    {"access-control-allow-origin", "*"},
    {"cache-control", "max-age=0"},
    {"cache-control", "max-age=2592000"},
    {"cache-control", "max-age=604800"},
    {"cache-control", "no-cache"},
    {"cache-control", "no-store"},
    {"cache-control", "public, max-age=31536000"},
    {"content-encoding", "br"},
    {"content-encoding", "gzip"},
    {"content-type", "application/dns-message"},
    {"content-type", "application/javascript"},
    {"content-type", "application/json"},
    {"content-type", "application/x-www-form-urlencoded"},
    {"content-type", "image/gif"},
    {"content-type", "image/jpeg"},
    {"content-type", "image/png"},
    {"content-type", "text/css"},
    {"content-type", "text/html; charset=utf-8"},
    {"content-type", "text/plain"},
    {"content-type", "text/plain;charset=utf-8"},
    {"range", "bytes=0-"},
    {"strict-transport-security", "max-age=31536000"},
    {"strict-transport-security", "max-age=31536000; includesubdomains"},
    {"strict-transport-security", "max-age=31536000; includesubdomains; preload"},
    {"vary", "accept-encoding"},
    {"vary", "origin"},
    {"x-content-type-options", "nosniff"},
    {"x-xss-protection", "1; mode=block"},
    {":status", "100"},
    {":status", "204"},
    {":status", "206"},
    {":status", "302"},
    {":status", "400"},
    {":status", "403"},
    {":status", "421"},
    {":status", "425"},
    {":status", "500"},
    {"accept-language", ""},
    {"access-control-allow-credentials", "FALSE"},
    {"access-control-allow-credentials", "TRUE"},
    {"access-control-allow-headers", "*"},
    {"access-control-allow-methods", "get"},
    {"access-control-allow-methods", "get, post, options"},
    {"access-control-allow-methods", "options"},
    {"access-control-expose-headers", "content-length"},
    {"access-control-request-headers", "content-type"},
    {"access-control-request-method", "get"},
    {"access-control-request-method", "post"},
    {"alt-svc", "clear"},
    {"authorization", ""},
    {"content-security-policy", "script-src 'none'; object-src 'none'; base-uri 'none'"},
    {"early-data", "1"},
    {"expect-ct", ""},
    {"forwarded", ""},
    {"if-range", ""},
    {"origin", ""},
    {"purpose", "prefetch"},
    {"server", ""},
    {"timing-allow-origin", "*"},
    {"upgrade-insecure-requests", "1"},
    {"user-agent", ""},
    {"x-forwarded-for", ""},
    {"x-frame-options", "deny"},
    {"x-frame-options", "sameorigin"}
};

uint64_t DecodeQuicVarint(const uint8_t* b, size_t n) {
    uint64_t v = static_cast<uint64_t>(b[0] & 0x3F);
    for (size_t i = 1; i < n; ++i) {
        v = (v << 8) | static_cast<uint64_t>(b[i]);
    }
    return v;
}

void AppendQuicVarint(std::vector<uint8_t>* out, uint64_t val) {
    if (val < 64) {
        out->push_back(static_cast<uint8_t>(val));
    } else if (val < 16384) {
        out->push_back(static_cast<uint8_t>(0x40 | (val >> 8)));
        out->push_back(static_cast<uint8_t>(val & 0xFF));
    } else if (val < 1073741824ULL) {
        out->push_back(static_cast<uint8_t>(0x80 | (val >> 24)));
        out->push_back(static_cast<uint8_t>((val >> 16) & 0xFF));
        out->push_back(static_cast<uint8_t>((val >> 8) & 0xFF));
        out->push_back(static_cast<uint8_t>(val & 0xFF));
    } else {
        out->push_back(static_cast<uint8_t>(0xC0 | ((val >> 56) & 0x3F)));
        out->push_back(static_cast<uint8_t>((val >> 48) & 0xFF));
        out->push_back(static_cast<uint8_t>((val >> 40) & 0xFF));
        out->push_back(static_cast<uint8_t>((val >> 32) & 0xFF));
        out->push_back(static_cast<uint8_t>((val >> 24) & 0xFF));
        out->push_back(static_cast<uint8_t>((val >> 16) & 0xFF));
        out->push_back(static_cast<uint8_t>((val >> 8) & 0xFF));
        out->push_back(static_cast<uint8_t>(val & 0xFF));
    }
}

void AppendQpackPrefixedInt(std::vector<uint8_t>* out, uint8_t prefix_bits, uint8_t mask, uint64_t val) {
    if (val < mask) {
        out->push_back(static_cast<uint8_t>(prefix_bits | static_cast<uint8_t>(val)));
        return;
    }
    out->push_back(static_cast<uint8_t>(prefix_bits | mask));
    val -= mask;
    while (val >= 128) {
        out->push_back(static_cast<uint8_t>((val & 0x7F) | 0x80));
        val >>= 7;
    }
    out->push_back(static_cast<uint8_t>(val));
}

void AppendQpackIndexedStatic(std::vector<uint8_t>* out, uint64_t idx) {
    // 1 | T=1 | Index(6+) => 0xC0, mask 0x3F
    AppendQpackPrefixedInt(out, 0xC0, 0x3F, idx);
}

void AppendQpackLiteralStaticRef(std::vector<uint8_t>* out, uint64_t name_idx, const std::string& value) {
    // 0 | 1 | N=0 | T=1 | NameIdx(4+) => 0x50, mask 0x0F
    AppendQpackPrefixedInt(out, 0x50, 0x0F, name_idx);
    // H=0 | ValueLen(7+) => 0x00, mask 0x7F
    AppendQpackPrefixedInt(out, 0x00, 0x7F, value.size());
    out->insert(out->end(), value.begin(), value.end());
}

void AppendQpackLiteralNameValue(std::vector<uint8_t>* out, const std::string& name, const std::string& value) {
    // 0 | 0 | 1 | N=0 | H=0 | NameLen(3+) => 0x20, mask 0x07
    AppendQpackPrefixedInt(out, 0x20, 0x07, name.size());
    out->insert(out->end(), name.begin(), name.end());
    // H=0 | ValueLen(7+) => 0x00, mask 0x7F
    AppendQpackPrefixedInt(out, 0x00, 0x7F, value.size());
    out->insert(out->end(), value.begin(), value.end());
}

const uint8_t* ReadQpackPrefixedInt(const uint8_t* p, const uint8_t* end, uint8_t mask, uint64_t* out) {
    if (!p || p >= end) return NULL;
    uint64_t v = static_cast<uint64_t>((*p++) & mask);
    if (v == mask) {
        unsigned shift = 0;
        while (p < end) {
            const uint8_t b = *p++;
            if (shift > 56) return NULL;
            const uint64_t add = static_cast<uint64_t>(b & 0x7F) << shift;
            if (v > UINT64_MAX - add) return NULL;
            v += add;
            if ((b & 0x80) == 0) {
                *out = v;
                return p;
            }
            shift += 7;
        }
        return NULL;
    }
    *out = v;
    return p;
}

bool HasForbiddenHeaderChars(const std::string& s) {
    for (size_t i = 0; i < s.size(); ++i) {
        const char c = s[i];
        if (c == '\r' || c == '\n' || c == '\0') return true;
    }
    return false;
}

bool DecodeQpackString(const uint8_t* data, size_t len, bool is_huffman, std::string* out) {
    if (!is_huffman) {
        out->assign(reinterpret_cast<const char*>(data), len);
        return true;
    }
    if (len == 0) {
        out->clear();
        return true;
    }
    if (len > kMaxHeaderBlockBytes) return false;
    // Shortest RFC 7541/9204 Huffman code is 5 bits, so max expansion is 8/5 = 1.6x.
    std::vector<uint8_t> decoded(len * 2 + 16);
    size_t decoded_len = 0;
    const int rc = hzero_qpack_huffman_decode(
        const_cast<uint8_t*>(data),
        const_cast<uint8_t*>(data + len),
        decoded.data(),
        decoded.size(),
        &decoded_len);
    if (rc != 0) return false;
    out->assign(reinterpret_cast<const char*>(decoded.data()), decoded_len);
    return true;
}

bool DecodeQpackHeaderBlock(const uint8_t* buf, size_t len,
                            int* out_status,
                            std::vector<std::pair<std::string, std::string> >* out_fields,
                            std::string* out_error) {
    const uint8_t* p = buf;
    const uint8_t* end = buf + len;
    uint64_t ric = 0;
    uint64_t delta_base = 0;
    p = ReadQpackPrefixedInt(p, end, 0xFF, &ric);
    if (!p) {
        *out_error = "Invalid QPACK header prefix";
        return false;
    }
    p = ReadQpackPrefixedInt(p, end, 0x7F, &delta_base);
    if (!p) {
        *out_error = "Invalid QPACK delta base";
        return false;
    }
    if (ric != 0) {
        *out_error = "Unsupported QPACK dynamic table";
        return false;
    }

    int status = 0;
    bool saw_regular = false;
    out_fields->clear();

    while (p < end) {
        const uint8_t b = *p;
        std::string name;
        std::string value;

        if ((b & 0x80) != 0) {
            // Indexed Field Line: 1 | T | Index(6+)
            const bool is_static = (b & 0x40) != 0;
            uint64_t idx = 0;
            p = ReadQpackPrefixedInt(p, end, 0x3F, &idx);
            if (!p || !is_static || idx >= 99) {
                *out_error = "Invalid QPACK indexed header";
                return false;
            }
            name = kQpackStatic[idx].name;
            value = kQpackStatic[idx].value;
        } else if ((b & 0xC0) == 0x40) {
            // Literal Field Line with Name Reference: 0 | 1 | N | T | NameIdx(4+)
            const bool is_static = (b & 0x10) != 0;
            uint64_t idx = 0;
            p = ReadQpackPrefixedInt(p, end, 0x0F, &idx);
            if (!p || p >= end || !is_static || idx >= 99) {
                *out_error = "Invalid QPACK name reference";
                return false;
            }
            const bool vhuff = (*p & 0x80) != 0;
            uint64_t vlen = 0;
            p = ReadQpackPrefixedInt(p, end, 0x7F, &vlen);
            if (!p || vlen > static_cast<uint64_t>(end - p)) {
                *out_error = "Truncated QPACK header value";
                return false;
            }
            name = kQpackStatic[idx].name;
            if (!DecodeQpackString(p, static_cast<size_t>(vlen), vhuff, &value)) {
                *out_error = "Invalid QPACK Huffman value";
                return false;
            }
            p += static_cast<size_t>(vlen);
        } else if ((b & 0xE0) == 0x20) {
            // Literal Field Line with Literal Name: 0 | 0 | 1 | N | H | NameLen(3+)
            const bool nhuff = (b & 0x08) != 0;
            uint64_t nlen = 0;
            p = ReadQpackPrefixedInt(p, end, 0x07, &nlen);
            if (!p || nlen > static_cast<uint64_t>(end - p)) {
                *out_error = "Truncated QPACK header name";
                return false;
            }
            if (!DecodeQpackString(p, static_cast<size_t>(nlen), nhuff, &name)) {
                *out_error = "Invalid QPACK Huffman name";
                return false;
            }
            p += static_cast<size_t>(nlen);
            if (p >= end) {
                *out_error = "Truncated QPACK literal value";
                return false;
            }
            const bool vhuff = (*p & 0x80) != 0;
            uint64_t vlen = 0;
            p = ReadQpackPrefixedInt(p, end, 0x7F, &vlen);
            if (!p || vlen > static_cast<uint64_t>(end - p)) {
                *out_error = "Truncated QPACK literal value";
                return false;
            }
            if (!DecodeQpackString(p, static_cast<size_t>(vlen), vhuff, &value)) {
                *out_error = "Invalid QPACK Huffman value";
                return false;
            }
            p += static_cast<size_t>(vlen);
        } else {
            // Post-base dynamic table representations cannot appear when RIC == 0.
            *out_error = "Unexpected QPACK dynamic entry";
            return false;
        }

        if (name.empty() || HasForbiddenHeaderChars(name) || HasForbiddenHeaderChars(value)) {
            *out_error = "Invalid HTTP/3 header";
            return false;
        }
        if (name[0] == ':') {
            if (saw_regular) {
                *out_error = "Pseudo-header after regular header";
                return false;
            }
            if (name == ":status") {
                if (status != 0) {
                    *out_error = "Duplicate HTTP/3 status";
                    return false;
                }
                uint64_t code = 0;
                if (!ParseUint64(value, &code) || code < 100 || code > 599) {
                    *out_error = "Invalid HTTP/3 status";
                    return false;
                }
                status = static_cast<int>(code);
            }
        } else {
            saw_regular = true;
            out_fields->push_back(std::make_pair(LowerStr(name), TrimStr(value)));
        }
    }

    *out_status = status;
    return true;
}

void BuildH3RequestWire(const QuicRequestParams& params, std::vector<uint8_t>* out_wire) {
    std::vector<uint8_t> hdr;
    hdr.reserve(512 + params.path.size());
    // QPACK prefix: Required Insert Count = 0, Delta Base = 0.
    hdr.push_back(0x00);
    hdr.push_back(0x00);

    // :method
    if (params.method == "GET") AppendQpackIndexedStatic(&hdr, 17);
    else if (params.method == "HEAD") AppendQpackIndexedStatic(&hdr, 18);
    else if (params.method == "POST") AppendQpackIndexedStatic(&hdr, 20);
    else if (params.method == "PUT") AppendQpackIndexedStatic(&hdr, 21);
    else if (params.method == "DELETE") AppendQpackIndexedStatic(&hdr, 16);
    else if (params.method == "OPTIONS") AppendQpackIndexedStatic(&hdr, 19);
    else AppendQpackLiteralStaticRef(&hdr, 17, params.method);

    // :scheme https
    AppendQpackIndexedStatic(&hdr, 23);

    // :authority
    const std::string authority = params.port == 443 ? params.host : (params.host + ":" + DecimalStr(static_cast<uint64_t>(params.port)));
    AppendQpackLiteralStaticRef(&hdr, 0, authority);

    // :path
    if (params.path == "/") AppendQpackIndexedStatic(&hdr, 1);
    else AppendQpackLiteralStaticRef(&hdr, 1, params.path);

    // accept-encoding: gzip (literal value, never static 31 which includes br)
    AppendQpackLiteralStaticRef(&hdr, 31, "gzip");

    // content-length when sending a body or POST/PUT/PATCH
    if (!params.body.empty() || params.method == "POST" || params.method == "PUT" || params.method == "PATCH") {
        AppendQpackLiteralStaticRef(&hdr, 4, DecimalStr(params.body.size()));
    }

    // Caller headers (already validated and sanitized)
    for (size_t i = 0; i < params.headers.size(); ++i) {
        const std::string name = LowerStr(params.headers[i].first);
        if (name.empty() || name[0] == ':') continue;
        if (name == "host" || name == "connection" || name == "keep-alive" ||
            name == "proxy-connection" || name == "transfer-encoding" ||
            name == "upgrade" || name == "expect" || name == "te" ||
            name == "accept-encoding" || name == "content-length") {
            continue;
        }
        AppendQpackLiteralNameValue(&hdr, name, TrimStr(params.headers[i].second));
    }

    out_wire->clear();
    out_wire->reserve(hdr.size() + params.body.size() + 32);
    // HEADERS frame (type 0x01)
    AppendQuicVarint(out_wire, 0x01);
    AppendQuicVarint(out_wire, hdr.size());
    out_wire->insert(out_wire->end(), hdr.begin(), hdr.end());

    // DATA frame (type 0x00) if body is present
    if (!params.body.empty()) {
        AppendQuicVarint(out_wire, 0x00);
        AppendQuicVarint(out_wire, params.body.size());
        out_wire->insert(out_wire->end(), params.body.begin(), params.body.end());
    }
}

void OnOptNoop(void*, int32_t) {}

}  // namespace

struct QuicEngine::Impl {
    struct CallbackAnchor {
        int refs;
        Impl* impl;
    };

    enum UdpState { UdpUnbound, UdpBinding, UdpReady, UdpFailed };

    struct ServerUniState {
        bool type_known;
        uint64_t stream_type;
        int state;  // 0=type/frame_type varint, 1=frame_len varint, 2=frame_payload
        uint8_t vbuf[8];
        size_t vpos;
        size_t vneed;
        uint64_t frame_type;
        uint64_t frame_rem;

        ServerUniState()
            : type_known(false), stream_type(0), state(0), vpos(0), vneed(0), frame_type(0), frame_rem(0) {
            memset(vbuf, 0, sizeof(vbuf));
        }
    };

    struct QuicConn {
        enum State { Resolving, Connecting, Ready, Closing };
        uint64_t conn_id;
        std::string key;
        std::string host;
        int port;
        State state;
        bool pooled;
        bool h3_inited;
        bool any_stream_launched;
        picoquic_cnx_t* cnx;
        double created_at;
        double hs_started_at;
        double hs_done_at;
        double last_used_at;
        struct sockaddr_in peer_sa;
        pp::HostResolver resolver;
        std::vector<int64_t> waiting_reqs;
        std::map<uint64_t, int64_t> active_streams;
        std::map<uint64_t, ServerUniState> server_uni;

        QuicConn()
            : conn_id(0),
              port(443),
              state(Resolving),
              pooled(true),
              h3_inited(false),
              any_stream_launched(false),
              cnx(NULL),
              created_at(0),
              hs_started_at(0),
              hs_done_at(0),
              last_used_at(0) {
            memset(&peer_sa, 0, sizeof(peer_sa));
        }
    };

    struct QuicStreamReq {
        enum Phase { DnsPhase = 0, TcpPhase = 1, TlsPhase = 2, SendPhase = 3, HeadersPhase = 4, BodyPhase = 5 };
        int64_t token;
        QuicRequestParams params;
        uint64_t conn_id;
        uint64_t stream_id;
        bool bound_to_stream;
        bool request_sent;
        bool was_reused;
        bool media;
        bool done;
        bool headers_done;
        bool has_length;
        bool gzip;
        bool gzip_done;
        bool fin_received;
        int status;
        uint64_t content_length;
        uint64_t wire_body_received;
        uint64_t received;
        uint64_t wire_received;
        uint64_t wire_sent;
        int read_completions;
        double started_at;
        double deadline_at;
        double last_read_at;
        Phase phase;
        double phase_started_at;
        double phase_ms[6];

        // Streaming RFC 9114 HTTP/3 frame parser
        int h3_state;  // 0=frame_type varint, 1=frame_len varint, 2=payload
        uint8_t vbuf[8];
        size_t vpos;
        size_t vneed;
        uint64_t frame_type;
        uint64_t frame_rem;
        std::vector<uint8_t> hdr_buf;

        // Large POST streaming buffer (only retained when > 256 KiB)
        std::vector<uint8_t> tx_wire;
        size_t tx_offset;

        // Output batching + gzip inflater
        std::vector<char> output;
        z_stream inflater;

        QuicStreamReq()
            : token(0),
              conn_id(0),
              stream_id(UINT64_MAX),
              bound_to_stream(false),
              request_sent(false),
              was_reused(false),
              media(false),
              done(false),
              headers_done(false),
              has_length(false),
              gzip(false),
              gzip_done(false),
              fin_received(false),
              status(0),
              content_length(0),
              wire_body_received(0),
              received(0),
              wire_received(0),
              wire_sent(0),
              read_completions(0),
              started_at(0),
              deadline_at(0),
              last_read_at(0),
              phase(DnsPhase),
              phase_started_at(0),
              h3_state(0),
              vpos(0),
              vneed(0),
              frame_type(0),
              frame_rem(0),
              tx_offset(0) {
            memset(phase_ms, 0, sizeof(phase_ms));
            memset(vbuf, 0, sizeof(vbuf));
            memset(&inflater, 0, sizeof(inflater));
        }

        ~QuicStreamReq() {
            if (gzip) inflateEnd(&inflater);
        }

        void SetPhase(Phase next) {
            if (!params.diagnostics || phase == next) return;
            const double now = pp::Module::Get()->core()->GetTimeTicks();
            phase_ms[phase] += (now - phase_started_at) * 1000.0;
            phase = next;
            phase_started_at = now;
        }

        pp::VarDictionary Diagnostics() const {
            pp::VarDictionary m;
            m.Set("id", params.id);
            m.Set("operation", headers_done ? 2 : (request_sent ? 1 : 0));
            m.Set("rid", params.rid);
            m.Set("kind", params.track);
            m.Set("endpoint", params.endpoint);
            m.Set("itag", params.itag);
            m.Set("host", params.host);
            m.Set("method", params.method);
            m.Set("mode", params.mode);
            m.Set("protocol", "QUIC/H3");
            m.Set("connectionReused", was_reused);
            m.Set("received", static_cast<double>(received));
            const uint64_t rem = (has_length && wire_body_received < content_length)
                ? (content_length - wire_body_received) : 0;
            m.Set("remaining", static_cast<double>(rem));
            m.Set("input", static_cast<int>(hdr_buf.size()));
            m.Set("output", static_cast<int>(output.size()));
            m.Set("headers", headers_done);
            m.Set("chunked", false);
            m.Set("readPending", bound_to_stream && !fin_received);
            m.Set("writePending", tx_offset < tx_wire.size());
            m.Set("readCall", 0);
            m.Set("readSize", 0);
            if (!params.diagnostics) return m;
            const double now = pp::Module::Get()->core()->GetTimeTicks();
            const char* names[] = {"dns", "tcp", "tls", "send", "headers", "body"};
            const char* timings[] = {"dnsMs", "tcpMs", "tlsMs", "sendMs", "headersMs", "bodyMs"};
            m.Set("phase", names[phase]);
            m.Set("phaseMs", (now - phase_started_at) * 1000.0);
            m.Set("elapsedMs", (now - started_at) * 1000.0);
            m.Set("idleReadMs", (now - last_read_at) * 1000.0);
            for (int i = 0; i < 6; ++i) {
                m.Set(timings[i], phase_ms[i] + (i == phase ? (now - phase_started_at) * 1000.0 : 0.0));
            }
            m.Set("wireReceived", static_cast<double>(wire_received));
            m.Set("wireSent", static_cast<double>(wire_sent));
            m.Set("readCompletions", read_completions);
            m.Set("tickets", 0);
            return m;
        }
    };

    QuicHost* host_;
    const PPB_Core_1_0* ppb_core_;
    const PPB_UDPSocket_1_0* ppb_udp_;
    const PPB_NetAddress_1_0* ppb_addr_;
    pp::CompletionCallbackFactory<Impl> callbacks_;
    CallbackAnchor* anchor_;

    bool alive_;
    UdpState udp_state_;
    PP_Resource udp_sock_;
    struct sockaddr_in local_sa_;

    bool tx_pending_;
    bool in_pump_send_;
    bool pump_send_again_;
    uint8_t tx_buf_[PICOQUIC_MAX_PACKET_SIZE];
    PP_Resource tx_to_addr_;

    bool recv_pending_;
    bool recv_resched_pending_;
    uint8_t rx_buf_[2048];
    PP_Resource rx_addr_;

    picoquic_quic_t* quic_;
    int in_incoming_packet_;
    bool flush_retired_pending_;
    bool retired_needs_send_;
    std::vector<picoquic_cnx_t*> retired_cnx_;
    std::vector<uint64_t> retired_conn_ids_;

    uint32_t wake_gen_;
    uint64_t wake_due_us_;
    uint64_t next_conn_id_;
    int64_t next_req_token_;

    std::map<uint64_t, std::unique_ptr<QuicConn> > conns_;
    std::map<int64_t, std::unique_ptr<QuicStreamReq> > reqs_;
    std::map<std::pair<bool, int>, int64_t> req_lookup_;
    std::vector<int64_t> pending_bind_;

    explicit Impl(QuicHost* host)
        : host_(host),
          ppb_core_(NULL),
          ppb_udp_(NULL),
          ppb_addr_(NULL),
          callbacks_(this),
          anchor_(NULL),
          alive_(false),
          udp_state_(UdpUnbound),
          udp_sock_(0),
          tx_pending_(false),
          in_pump_send_(false),
          pump_send_again_(false),
          tx_to_addr_(0),
          recv_pending_(false),
          recv_resched_pending_(false),
          rx_addr_(0),
          quic_(NULL),
          in_incoming_packet_(0),
          flush_retired_pending_(false),
          retired_needs_send_(false),
          wake_gen_(0),
          wake_due_us_(0),
          next_conn_id_(1),
          next_req_token_(1) {
        memset(&local_sa_, 0, sizeof(local_sa_));
    }

    ~Impl() { Shutdown(); }

    static void ReleaseAnchor(CallbackAnchor* a) {
        if (a && --a->refs == 0) delete a;
    }

    bool Init() {
        ppb_core_ = static_cast<const PPB_Core_1_0*>(
            pp::Module::Get()->GetBrowserInterface(PPB_CORE_INTERFACE_1_0));
        ppb_udp_ = static_cast<const PPB_UDPSocket_1_0*>(
            pp::Module::Get()->GetBrowserInterface(PPB_UDPSOCKET_INTERFACE_1_0));
        ppb_addr_ = static_cast<const PPB_NetAddress_1_0*>(
            pp::Module::Get()->GetBrowserInterface(PPB_NETADDRESS_INTERFACE_1_0));
        if (!ppb_core_ || !ppb_udp_ || !ppb_addr_) {
            udp_state_ = UdpFailed;
            return false;
        }

        const uint64_t now_us = picoquic_current_time();
        quic_ = picoquic_create(
            32, NULL, NULL, NULL, "h3",
            &Impl::StaticStreamCallback, this,
            NULL, NULL, NULL,
            now_us, NULL, NULL, NULL, 0);
        if (!quic_) {
            udp_state_ = UdpFailed;
            return false;
        }

        picoquic_set_default_congestion_algorithm_by_name(quic_, "bbr");
        // Prefer ChaCha20-Poly1305 ahead of software AES-GCM on ARMv7 without hardware AES,
        // keeping AES-128-GCM and AES-256-GCM in the ClientHello for full server compatibility.
        ptls_context_t* tls_ctx = static_cast<ptls_context_t*>(quic_->tls_master_ctx);
        if (tls_ctx && tls_ctx->cipher_suites) {
            ptls_cipher_suite_t** suites = const_cast<ptls_cipher_suite_t**>(tls_ctx->cipher_suites);
            for (size_t i = 1; suites[i] != NULL; ++i) {
                if (suites[i]->id == PTLS_CIPHER_SUITE_CHACHA20_POLY1305_SHA256) {
                    ptls_cipher_suite_t* chacha = suites[i];
                    for (size_t j = i; j > 0; --j) suites[j] = suites[j - 1];
                    suites[0] = chacha;
                    break;
                }
            }
        }
        picoquic_set_default_tp_value(quic_, 1, 30000);             // max_idle_timeout: 30s
        picoquic_set_default_tp_value(quic_, 4, 32 * 1024 * 1024);  // initial_max_data: 32 MiB
        picoquic_set_default_tp_value(quic_, 5, 16 * 1024 * 1024);  // initial_max_stream_data_bidi_local: 16 MiB
        picoquic_set_default_tp_value(quic_, 6, 16 * 1024 * 1024);  // initial_max_stream_data_bidi_remote: 16 MiB
        picoquic_set_default_tp_value(quic_, 7, 256 * 1024);        // initial_max_stream_data_uni: 256 KiB

        ptls_mbedtls_verify_certificate_t* verifier =
            ptls_mbedssl_init_verify_certificate_complete(host_->roots(), NULL, NULL, NULL);
        if (!verifier) {
            picoquic_free(quic_);
            quic_ = NULL;
            udp_state_ = UdpFailed;
            return false;
        }
        picoquic_set_verify_certificate_callback(quic_, &verifier->super, FreeVerifierKeepCa);
        quic_->is_cert_store_not_empty = 1;
        picoquic_set_client_cert_verification_policy(quic_, 1);

        udp_sock_ = ppb_udp_->Create(host_->instance()->pp_instance());
        if (!udp_sock_) {
            picoquic_free(quic_);
            quic_ = NULL;
            udp_state_ = UdpFailed;
            return false;
        }

        anchor_ = new CallbackAnchor();
        anchor_->refs = 1;
        anchor_->impl = this;
        alive_ = true;
        udp_state_ = UdpBinding;

        uint8_t any4[4] = {0, 0, 0, 0};
        PP_Resource bind_addr = MakePpIpv4(any4, 0);
        anchor_->refs++;
        const int32_t rc = ppb_udp_->Bind(
            udp_sock_, bind_addr,
            PP_MakeCompletionCallback(&Impl::StaticOnUdpBindDone, anchor_));
        ppb_core_->ReleaseResource(bind_addr);
        if (rc != PP_OK_COMPLETIONPENDING) {
            OnUdpBindDone(rc);
            ReleaseAnchor(anchor_);
        }
        return udp_state_ != UdpFailed;
    }

    void Shutdown() {
        alive_ = false;
        ++wake_gen_;
        wake_due_us_ = 0;
        callbacks_.CancelAll();

        if (anchor_) {
            anchor_->impl = NULL;
            ReleaseAnchor(anchor_);
            anchor_ = NULL;
        }

        pending_bind_.clear();
        for (auto it = reqs_.begin(); it != reqs_.end(); ++it) {
            it->second->params.sink = NULL;
        }
        reqs_.clear();
        req_lookup_.clear();

        for (auto it = conns_.begin(); it != conns_.end(); ++it) {
            if (it->second->cnx) {
                picoquic_set_callback(it->second->cnx, NULL, NULL);
                it->second->cnx = NULL;
            }
        }
        conns_.clear();
        retired_cnx_.clear();
        retired_conn_ids_.clear();
        retired_needs_send_ = false;

        if (udp_sock_ && ppb_udp_ && ppb_core_) {
            ppb_udp_->Close(udp_sock_);
            ppb_core_->ReleaseResource(udp_sock_);
            udp_sock_ = 0;
        }
        if (tx_to_addr_ && ppb_core_) {
            ppb_core_->ReleaseResource(tx_to_addr_);
            tx_to_addr_ = 0;
        }
        if (rx_addr_ && ppb_core_) {
            ppb_core_->ReleaseResource(rx_addr_);
            rx_addr_ = 0;
        }
        if (quic_) {
            picoquic_free(quic_);
            quic_ = NULL;
        }
        udp_state_ = UdpUnbound;
    }

    bool available() const {
        return alive_ && quic_ != NULL && (udp_state_ == UdpReady || udp_state_ == UdpBinding);
    }

    PP_Resource MakePpIpv4(const uint8_t ip[4], uint16_t port_host) const {
        PP_NetAddress_IPv4 v4;
        v4.port = htons(port_host);
        memcpy(v4.addr, ip, 4);
        return ppb_addr_->CreateFromIPv4Address(host_->instance()->pp_instance(), &v4);
    }

    static void StaticOnUdpBindDone(void* user_data, int32_t result) {
        CallbackAnchor* a = static_cast<CallbackAnchor*>(user_data);
        Impl* self = a ? a->impl : NULL;
        if (self) {
            self->OnUdpBindDone(result);
            pp::VarDictionary m;
            m.Set("type", "quic-ready");
            m.Set("ok", self->udp_state_ == UdpReady);
            self->host_->PostMessageToJs(m);
        }
        ReleaseAnchor(a);
    }

    void OnUdpBindDone(int32_t result) {
        if (!alive_) return;
        if (result != PP_OK) {
            udp_state_ = UdpFailed;
            if (udp_sock_) {
                ppb_udp_->Close(udp_sock_);
                ppb_core_->ReleaseResource(udp_sock_);
                udp_sock_ = 0;
            }
            std::vector<int64_t> pending;
            pending.swap(pending_bind_);
            for (size_t i = 0; i < pending.size(); ++i) {
                QuicStreamReq* req = FindReq(pending[i]);
                if (!req) continue;
                FailOrFallbackReq(req, "QUIC UDP bind failed", false, true);
            }
            return;
        }

        PP_Resource bound = ppb_udp_->GetBoundAddress(udp_sock_);
        PP_NetAddress_IPv4 bv4;
        memset(&bv4, 0, sizeof(bv4));
        if (bound) {
            ppb_addr_->DescribeAsIPv4Address(bound, &bv4);
            ppb_core_->ReleaseResource(bound);
        }
        memset(&local_sa_, 0, sizeof(local_sa_));
        local_sa_.sin_family = AF_INET;
        local_sa_.sin_port = bv4.port;
        memcpy(&local_sa_.sin_addr.s_addr, bv4.addr, 4);

        PP_Var v512 = PP_MakeInt32(512 * 1024);
        ppb_udp_->SetOption(udp_sock_, PP_UDPSOCKET_OPTION_RECV_BUFFER_SIZE, v512,
                            PP_MakeCompletionCallback(OnOptNoop, NULL));
        ppb_udp_->SetOption(udp_sock_, PP_UDPSOCKET_OPTION_SEND_BUFFER_SIZE, v512,
                            PP_MakeCompletionCallback(OnOptNoop, NULL));

        udp_state_ = UdpReady;
        PumpRecv();

        std::vector<int64_t> pending;
        pending.swap(pending_bind_);
        for (size_t i = 0; i < pending.size(); ++i) {
            QuicStreamReq* req = FindReq(pending[i]);
            if (req && !req->done) AssignReqToConn(req);
        }
    }

    static void StaticOnTxDone(void* user_data, int32_t result) {
        CallbackAnchor* a = static_cast<CallbackAnchor*>(user_data);
        Impl* self = a ? a->impl : NULL;
        if (self) self->OnTxDone(result);
        ReleaseAnchor(a);
    }

    void OnTxDone(int32_t) {
        if (tx_to_addr_ && ppb_core_) {
            ppb_core_->ReleaseResource(tx_to_addr_);
            tx_to_addr_ = 0;
        }
        tx_pending_ = false;
        if (!alive_ || udp_state_ != UdpReady) return;
        PumpSend();
        ScheduleWake();
    }

    void PumpSend() {
        if (!alive_ || udp_state_ != UdpReady || !quic_ || !udp_sock_ || tx_pending_) return;
        if (in_pump_send_) {
            pump_send_again_ = true;
            return;
        }
        in_pump_send_ = true;
        do {
            pump_send_again_ = false;
            for (int iter = 0; iter < 64; ++iter) {
                if (!alive_ || udp_state_ != UdpReady || !quic_ || !udp_sock_ || tx_pending_) break;
                size_t send_len = 0;
                struct sockaddr_storage addr_to;
                struct sockaddr_storage addr_from;
                int if_index = 0;
                picoquic_connection_id_t log_cid;
                picoquic_cnx_t* last_cnx = NULL;
                memset(&addr_to, 0, sizeof(addr_to));
                memset(&addr_from, 0, sizeof(addr_from));

                const uint64_t now = picoquic_current_time();
                const int rc = picoquic_prepare_next_packet(
                    quic_, now, tx_buf_, sizeof(tx_buf_), &send_len,
                    &addr_to, &addr_from, &if_index, &log_cid, &last_cnx);
                if (rc != 0 || send_len == 0) break;
                if (addr_to.ss_family != AF_INET) continue;

                const struct sockaddr_in* sin = reinterpret_cast<const struct sockaddr_in*>(&addr_to);
                uint8_t ip4[4];
                memcpy(ip4, &sin->sin_addr.s_addr, 4);
                PP_Resource dst = MakePpIpv4(ip4, ntohs(sin->sin_port));
                if (!dst) continue;

                tx_to_addr_ = dst;
                PP_CompletionCallback cb = PP_MakeOptionalCompletionCallback(&Impl::StaticOnTxDone, anchor_);
                const int32_t src = ppb_udp_->SendTo(
                    udp_sock_, reinterpret_cast<const char*>(tx_buf_), static_cast<int32_t>(send_len), dst, cb);
                if (src == PP_OK_COMPLETIONPENDING) {
                    anchor_->refs++;
                    tx_pending_ = true;
                    break;
                }
                ppb_core_->ReleaseResource(tx_to_addr_);
                tx_to_addr_ = 0;
            }
        } while (pump_send_again_ && alive_ && udp_state_ == UdpReady && !tx_pending_);
        in_pump_send_ = false;
    }

    static void StaticOnContinueRecv(void* user_data, int32_t) {
        CallbackAnchor* a = static_cast<CallbackAnchor*>(user_data);
        Impl* self = a ? a->impl : NULL;
        if (self) {
            self->recv_resched_pending_ = false;
            if (self->alive_ && self->udp_state_ == UdpReady) {
                self->PumpRecv();
                self->ScheduleWake();
            }
        }
        ReleaseAnchor(a);
    }

    static void StaticOnRxDone(void* user_data, int32_t result) {
        CallbackAnchor* a = static_cast<CallbackAnchor*>(user_data);
        Impl* self = a ? a->impl : NULL;
        if (self) self->OnRxDone(result);
        ReleaseAnchor(a);
    }

    void OnRxDone(int32_t result) {
        recv_pending_ = false;
        if (!alive_ || udp_state_ != UdpReady) {
            if (rx_addr_ && ppb_core_) {
                ppb_core_->ReleaseResource(rx_addr_);
                rx_addr_ = 0;
            }
            return;
        }
        if (result > 0) {
            HandleRxPacket(result);
            PumpSend();
            PumpRecv();
            ScheduleWake();
        } else {
            if (rx_addr_ && ppb_core_) {
                ppb_core_->ReleaseResource(rx_addr_);
                rx_addr_ = 0;
            }
            // Keep receiving across transient ICMP errors on a shared UDP socket.
            if (result != PP_ERROR_ABORTED && !recv_resched_pending_) {
                recv_resched_pending_ = true;
                anchor_->refs++;
                ppb_core_->CallOnMainThread(
                    1, PP_MakeCompletionCallback(&Impl::StaticOnContinueRecv, anchor_), 0);
            }
        }
    }

    void HandleRxPacket(int32_t nbytes) {
        if (!alive_ || !quic_ || nbytes <= 0) return;
        struct sockaddr_in from_sa;
        memset(&from_sa, 0, sizeof(from_sa));
        from_sa.sin_family = AF_INET;
        if (rx_addr_) {
            PP_NetAddress_IPv4 v4;
            if (ppb_addr_->DescribeAsIPv4Address(rx_addr_, &v4)) {
                from_sa.sin_port = v4.port;
                memcpy(&from_sa.sin_addr.s_addr, v4.addr, 4);
            }
            ppb_core_->ReleaseResource(rx_addr_);
            rx_addr_ = 0;
        }

        const uint64_t now = picoquic_current_time();
        ++in_incoming_packet_;
        picoquic_incoming_packet(
            quic_, rx_buf_, static_cast<size_t>(nbytes),
            reinterpret_cast<struct sockaddr*>(&from_sa),
            reinterpret_cast<struct sockaddr*>(&local_sa_),
            0, 0, now);
        --in_incoming_packet_;
        if (in_incoming_packet_ == 0 && (!retired_cnx_.empty() || !retired_conn_ids_.empty())) {
            ScheduleFlushRetired();
        }
    }

    void PumpRecv() {
        if (!alive_ || udp_state_ != UdpReady || !udp_sock_ || recv_pending_) return;
        bool aborted = false;
        bool sync_error = false;
        for (int iter = 0; iter < 64; ++iter) {
            if (!alive_ || udp_state_ != UdpReady) break;
            rx_addr_ = 0;
            PP_CompletionCallback cb = PP_MakeOptionalCompletionCallback(&Impl::StaticOnRxDone, anchor_);
            const int32_t rc = ppb_udp_->RecvFrom(
                udp_sock_, reinterpret_cast<char*>(rx_buf_), static_cast<int32_t>(sizeof(rx_buf_)),
                &rx_addr_, cb);
            if (rc == PP_OK_COMPLETIONPENDING) {
                // StaticOnRxDone releases this reference even when Close aborts the receive.
                anchor_->refs++;
                recv_pending_ = true;
                break;
            }
            if (rc > 0) {
                HandleRxPacket(rc);
                if ((iter & 7) == 7) PumpSend();
            } else {
                if (rx_addr_ && ppb_core_) {
                    ppb_core_->ReleaseResource(rx_addr_);
                    rx_addr_ = 0;
                }
                if (rc == PP_ERROR_ABORTED) aborted = true;
                else sync_error = true;
                break;
            }
        }
        PumpSend();

        if (!aborted && alive_ && udp_state_ == UdpReady && !recv_pending_ && !recv_resched_pending_) {
            recv_resched_pending_ = true;
            anchor_->refs++;
            ppb_core_->CallOnMainThread(
                sync_error ? 25 : 0,
                PP_MakeCompletionCallback(&Impl::StaticOnContinueRecv, anchor_), 0);
        }
    }

    void ScheduleFlushRetired() {
        if (flush_retired_pending_ || !alive_) return;
        flush_retired_pending_ = true;
        pp::Module::Get()->core()->CallOnMainThread(
            0, callbacks_.NewCallback(&Impl::OnFlushRetired));
    }

    void OnFlushRetired(int32_t) {
        flush_retired_pending_ = false;
        if (!alive_) return;
        if (in_incoming_packet_ > 0) {
            ScheduleFlushRetired();
            return;
        }
        std::vector<picoquic_cnx_t*> cnx_list;
        cnx_list.swap(retired_cnx_);
        const bool need_send = retired_needs_send_;
        retired_needs_send_ = false;
        if (need_send && !cnx_list.empty()) PumpSend();
        for (size_t i = 0; i < cnx_list.size(); ++i) {
            if (cnx_list[i]) picoquic_delete_cnx(cnx_list[i]);
        }
        std::vector<uint64_t> ids;
        ids.swap(retired_conn_ids_);
        for (size_t i = 0; i < ids.size(); ++i) {
            conns_.erase(ids[i]);
        }
    }

    void ScheduleWake() {
        if (!alive_ || !quic_) return;
        if (conns_.empty() && reqs_.empty()) {
            ++wake_gen_;
            wake_due_us_ = 0;
            return;
        }
        const uint64_t now_us = picoquic_current_time();
        int64_t delay_us = picoquic_get_next_wake_delay(quic_, now_us, 250000);
        if (delay_us < 0) delay_us = 0;
        if (delay_us > 250000) delay_us = 250000;
        int32_t delay_ms = static_cast<int32_t>((delay_us + 999) / 1000);
        if (delay_ms < 1) delay_ms = 1;
        // Keep the earlier deadline across packet bursts. Pepper timers round to milliseconds.
        const uint64_t due_us = now_us + static_cast<uint64_t>(delay_ms) * 1000;
        if (wake_due_us_ && wake_due_us_ < due_us + 1000) return;
        wake_due_us_ = due_us;
        const uint32_t gen = ++wake_gen_;
        pp::Module::Get()->core()->CallOnMainThread(
            delay_ms, callbacks_.NewCallback(&Impl::OnWakeTimer, gen));
    }

    void OnWakeTimer(int32_t, uint32_t gen) {
        if (!alive_ || gen != wake_gen_) return;
        wake_due_us_ = 0;
        const double now = pp::Module::Get()->core()->GetTimeTicks();

        // Check connection handshake timeouts and idle connection expiry.
        std::vector<uint64_t> hs_timed_out;
        std::vector<uint64_t> idle_expired;
        for (auto it = conns_.begin(); it != conns_.end(); ++it) {
            QuicConn* conn = it->second.get();
            if (conn->state == QuicConn::Closing) continue;
            if (conn->state == QuicConn::Connecting &&
                (now - conn->hs_started_at) >= kHandshakeTimeoutSec) {
                hs_timed_out.push_back(conn->conn_id);
            } else if (conn->state == QuicConn::Ready &&
                       conn->active_streams.empty() && conn->waiting_reqs.empty() &&
                       (!conn->pooled || (now - conn->last_used_at) >= kIdleConnTimeoutSec)) {
                idle_expired.push_back(conn->conn_id);
            }
        }
        for (size_t i = 0; i < hs_timed_out.size(); ++i) {
            QuicConn* conn = FindConn(hs_timed_out[i]);
            if (conn && conn->state == QuicConn::Connecting) {
                host_->OnQuicHostFailed(conn->key, "handshake-timeout");
                CloseConn(conn, "QUIC handshake timeout", false, true);
            }
        }
        for (size_t i = 0; i < idle_expired.size(); ++i) {
            QuicConn* conn = FindConn(idle_expired[i]);
            if (conn && conn->active_streams.empty() && conn->waiting_reqs.empty()) {
                CloseConn(conn, "", false, false);
            }
        }

        // Check individual request deadlines.
        std::vector<int64_t> req_timed_out;
        for (auto it = reqs_.begin(); it != reqs_.end(); ++it) {
            if (!it->second->done && now >= it->second->deadline_at) {
                req_timed_out.push_back(it->first);
            }
        }
        for (size_t i = 0; i < req_timed_out.size(); ++i) {
            QuicStreamReq* req = FindReq(req_timed_out[i]);
            if (req && !req->done) {
                DetachReq(req);
                FinishReq(req, "timeout", false);
            }
        }

        PumpSend();
        ScheduleWake();
    }

    QuicConn* FindConn(uint64_t conn_id) {
        auto it = conns_.find(conn_id);
        return it == conns_.end() ? NULL : it->second.get();
    }

    QuicStreamReq* FindReq(int64_t token) {
        auto it = reqs_.find(token);
        return it == reqs_.end() ? NULL : it->second.get();
    }

    bool StartRequest(const QuicRequestParams& params) {
        if (!available()) return false;
        const std::pair<bool, int> lk = std::make_pair(params.is_proxy, params.id);
        if (req_lookup_.count(lk)) return false;

        std::unique_ptr<QuicStreamReq> req(new QuicStreamReq());
        req->token = next_req_token_++;
        req->params = params;
        req->media = params.host == "googlevideo.com" ||
                     (params.host.size() > 16 &&
                      params.host.compare(params.host.size() - 16, 16, ".googlevideo.com") == 0);
        const double now = pp::Module::Get()->core()->GetTimeTicks();
        req->started_at = now;
        req->phase_started_at = now;
        req->last_read_at = now;
        req->deadline_at = now + static_cast<double>(params.timeout_ms) / 1000.0;
        req->phase = QuicStreamReq::DnsPhase;

        const int64_t token = req->token;
        QuicStreamReq* raw = req.get();
        reqs_[token] = std::move(req);
        req_lookup_[lk] = token;

        if (udp_state_ == UdpBinding) {
            pending_bind_.push_back(token);
            ScheduleWake();
            return true;
        }
        AssignReqToConn(raw);
        return true;
    }

    void AssignReqToConn(QuicStreamReq* req) {
        const std::string key = LowerStr(req->params.host) + ":" + DecimalStr(static_cast<uint64_t>(req->params.port));

        if (req->params.fresh) {
            // Detach any existing pooled connections for this host so a fresh handshake starts,
            // while letting in-flight streams on older connections drain cleanly.
            std::vector<uint64_t> to_close;
            for (auto it = conns_.begin(); it != conns_.end(); ++it) {
                QuicConn* c = it->second.get();
                if (c->key == key && c->pooled && c->state != QuicConn::Closing) {
                    c->pooled = false;
                    if (c->active_streams.empty() && c->waiting_reqs.empty()) {
                        to_close.push_back(c->conn_id);
                    }
                }
            }
            for (size_t i = 0; i < to_close.size(); ++i) {
                QuicConn* c = FindConn(to_close[i]);
                if (c) CloseConn(c, "", false, false);
            }
        } else {
            QuicConn* best = NULL;
            for (auto it = conns_.begin(); it != conns_.end(); ++it) {
                QuicConn* c = it->second.get();
                if (!c->pooled || c->key != key || c->state == QuicConn::Closing) continue;
                if (c->active_streams.size() + c->waiting_reqs.size() >= kMaxStreamsPerConn) continue;
                if (c->state == QuicConn::Ready) {
                    best = c;
                    break;
                }
                if (!best) best = c;
            }
            if (best) {
                req->conn_id = best->conn_id;
                if (best->state == QuicConn::Ready) {
                    LaunchStreamOnConn(best, req, true);
                } else {
                    req->SetPhase(best->state == QuicConn::Resolving
                                      ? QuicStreamReq::DnsPhase
                                      : QuicStreamReq::TlsPhase);
                    best->waiting_reqs.push_back(req->token);
                }
                ScheduleWake();
                return;
            }
        }

        // Evict oldest idle connection if live pool is full (excluding Closing conns awaiting flush).
        size_t live_conns = 0;
        for (auto it = conns_.begin(); it != conns_.end(); ++it) {
            if (it->second->state != QuicConn::Closing) ++live_conns;
        }
        if (live_conns >= kMaxPooledConns) {
            QuicConn* oldest_idle = NULL;
            for (auto it = conns_.begin(); it != conns_.end(); ++it) {
                QuicConn* c = it->second.get();
                if (c->state != QuicConn::Closing && c->active_streams.empty() && c->waiting_reqs.empty()) {
                    if (!oldest_idle || c->last_used_at < oldest_idle->last_used_at) {
                        oldest_idle = c;
                    }
                }
            }
            if (oldest_idle) {
                CloseConn(oldest_idle, "", false, false);
            } else {
                FailOrFallbackReq(req, "QUIC connection pool full", false, true);
                return;
            }
        }

        std::unique_ptr<QuicConn> conn(new QuicConn());
        conn->conn_id = next_conn_id_++;
        conn->key = key;
        conn->host = req->params.host;
        conn->port = req->params.port;
        conn->created_at = pp::Module::Get()->core()->GetTimeTicks();
        conn->last_used_at = conn->created_at;
        conn->waiting_reqs.push_back(req->token);
        req->conn_id = conn->conn_id;

        const uint64_t cid = conn->conn_id;
        QuicConn* raw = conn.get();
        conns_[cid] = std::move(conn);

        pp::NetAddress cached = host_->LookupDns(key);
        if (!cached.is_null()) {
            StartConnHandshake(raw, cached);
            return;
        }

        raw->state = QuicConn::Resolving;
        raw->resolver = pp::HostResolver(host_->instance());
        PP_HostResolver_Hint hint = {PP_NETADDRESS_FAMILY_IPV4, 0};
        auto cb = callbacks_.NewOptionalCallback(&Impl::OnConnDnsResolved, cid);
        const int32_t rc = raw->resolver.Resolve(raw->host.c_str(), static_cast<uint16_t>(raw->port), hint, cb);
        if (rc != PP_OK_COMPLETIONPENDING) {
            pp::Module::Get()->core()->CallOnMainThread(0, cb, rc);
        }
        ScheduleWake();
    }

    void OnConnDnsResolved(int32_t code, uint64_t conn_id) {
        if (!alive_) return;
        QuicConn* conn = FindConn(conn_id);
        if (!conn || conn->state != QuicConn::Resolving) return;

        if (code != PP_OK) {
            CloseConn(conn, "DNS: " + SignedDecimalStr(static_cast<int64_t>(code)), false, false);
            return;
        }
        if (!conn->resolver.GetNetAddressCount()) {
            CloseConn(conn, "DNS: no IPv4 address", false, false);
            return;
        }
        pp::NetAddress addr = conn->resolver.GetNetAddress(0);
        host_->RememberDns(conn->key, addr);
        StartConnHandshake(conn, addr);
    }

    void StartConnHandshake(QuicConn* conn, const pp::NetAddress& addr) {
        PP_NetAddress_IPv4 v4;
        if (!addr.DescribeAsIPv4Address(&v4)) {
            host_->ForgetDns(conn->key);
            CloseConn(conn, "DNS: no IPv4 address", false, false);
            return;
        }
        memset(&conn->peer_sa, 0, sizeof(conn->peer_sa));
        conn->peer_sa.sin_family = AF_INET;
        conn->peer_sa.sin_port = htons(static_cast<uint16_t>(conn->port));
        memcpy(&conn->peer_sa.sin_addr.s_addr, v4.addr, 4);

        conn->state = QuicConn::Connecting;
        conn->hs_started_at = pp::Module::Get()->core()->GetTimeTicks();
        for (size_t i = 0; i < conn->waiting_reqs.size(); ++i) {
            QuicStreamReq* r = FindReq(conn->waiting_reqs[i]);
            if (r) r->SetPhase(QuicStreamReq::TlsPhase);
        }

        const uint64_t now_us = picoquic_current_time();
        // picoquic_create_client_cnx already calls picoquic_start_client_cnx internally.
        conn->cnx = picoquic_create_client_cnx(
            quic_, reinterpret_cast<struct sockaddr*>(&conn->peer_sa), now_us,
            0x00000001, YouTubeServerName(conn->host).c_str(), "h3",
            &Impl::StaticStreamCallback, conn);
        if (!conn->cnx) {
            host_->OnQuicHostFailed(conn->key, "create-cnx-failed");
            CloseConn(conn, "QUIC client init failed", false, true);
            return;
        }

        PumpRecv();
        PumpSend();
        ScheduleWake();
    }

    void LaunchStreamOnConn(QuicConn* conn, QuicStreamReq* req, bool reused) {
        if (!conn || !conn->cnx || !req || req->done) return;
        if (!conn->h3_inited) {
            conn->h3_inited = true;
            if (h3zero_protocol_init(conn->cnx) != 0) {
                host_->OnQuicHostFailed(conn->key, "h3-init-failed");
                CloseConn(conn, "HTTP/3 init failed", false, true);
                return;
            }
        }

        const uint64_t stream_id = picoquic_get_next_local_stream_id(conn->cnx, 0);
        std::vector<uint8_t> wire;
        BuildH3RequestWire(req->params, &wire);

        req->conn_id = conn->conn_id;
        req->stream_id = stream_id;
        req->bound_to_stream = true;
        req->was_reused = reused;
        req->SetPhase(QuicStreamReq::SendPhase);
        conn->active_streams[stream_id] = req->token;
        conn->last_used_at = pp::Module::Get()->core()->GetTimeTicks();
        conn->any_stream_launched = true;

        int rc = 0;
        if (wire.size() <= 262144) {
            rc = picoquic_add_to_stream(conn->cnx, stream_id, wire.data(), wire.size(), 1);
            if (rc == 0) {
                req->wire_sent += wire.size();
                req->request_sent = true;
            }
        } else {
            req->tx_wire.swap(wire);
            req->tx_offset = 0;
            rc = picoquic_mark_active_stream(conn->cnx, stream_id, 1, NULL);
            if (rc == 0) req->request_sent = true;
        }

        if (rc != 0) {
            conn->active_streams.erase(stream_id);
            conn->pooled = false;
            req->bound_to_stream = false;
            req->stream_id = UINT64_MAX;
            req->tx_wire.clear();
            // Zero bytes entered picoquic (request_sent == false), so fallback or fresh retry is safe for any method.
            if (req->params.allow_tcp_fallback) {
                FailOrFallbackReq(req, "QUIC stream send failed", false, true);
            } else {
                FinishReq(req, "QUIC stream send failed", true);
            }
            MaybeRetireUnpooledConn(conn);
            return;
        }

        ReportTls(conn, req, reused);
        req->SetPhase(QuicStreamReq::HeadersPhase);
        PumpSend();
    }

    void ReportTls(QuicConn* conn, QuicStreamReq* req, bool reused) {
        const std::string tls_label = "QUIC/H3";
        const std::string cipher = NegotiatedCipher(conn->cnx);
        if (req->params.is_proxy) {
            if (req->params.sink) {
                req->params.sink->OnTls(tls_label, cipher, true, reused);
            }
            return;
        }
        pp::VarDictionary m;
        m.Set("type", "tls");
        m.Set("id", req->params.id);
        m.Set("tls", tls_label);
        m.Set("cipher", cipher);
        m.Set("verified", true);
        m.Set("reused", reused);
        const double hs_ms = reused ? 0.0 : std::max(0.0, (conn->hs_done_at - conn->hs_started_at) * 1000.0);
        m.Set("handshakeMs", hs_ms);
        if (req->params.diagnostics) m.Set("diagnostic", req->Diagnostics());
        host_->PostMessageToJs(m);
    }

    static int StaticStreamCallback(picoquic_cnx_t* cnx, uint64_t stream_id,
                                    uint8_t* bytes, size_t length,
                                    picoquic_call_back_event_t fin_or_event,
                                    void* callback_ctx, void* v_stream_ctx) {
        (void)v_stream_ctx;
        if (!callback_ctx || !cnx || !cnx->quic) return 0;
        Impl* self = static_cast<Impl*>(picoquic_get_default_callback_context(cnx->quic));
        if (!self || !self->alive_) return 0;
        QuicConn* conn = static_cast<QuicConn*>(callback_ctx);
        // Guard against stale callbacks on a closing/detached connection.
        auto it = self->conns_.find(conn->conn_id);
        if (it == self->conns_.end() || it->second.get() != conn || conn->cnx != cnx) return 0;
        return self->OnQuicCallback(conn, cnx, stream_id, bytes, length, fin_or_event);
    }

    void FeedServerUniStream(QuicConn* conn, uint64_t stream_id, const uint8_t* data, size_t len) {
        ServerUniState& st = conn->server_uni[stream_id];
        size_t off = 0;
        while (off < len) {
            if (!st.type_known) {
                if (st.vpos == 0) st.vneed = static_cast<size_t>(1) << (data[off] >> 6);
                st.vbuf[st.vpos++] = data[off++];
                if (st.vpos == st.vneed) {
                    st.stream_type = DecodeQuicVarint(st.vbuf, st.vneed);
                    st.type_known = true;
                    st.vpos = 0;
                    st.vneed = 0;
                    st.state = 0;
                }
                continue;
            }
            // Only parse server control stream (0x00) for GOAWAY (frame type 0x07).
            if (st.stream_type != 0x00) return;

            if (st.state == 0 || st.state == 1) {
                if (st.vpos == 0) st.vneed = static_cast<size_t>(1) << (data[off] >> 6);
                st.vbuf[st.vpos++] = data[off++];
                if (st.vpos == st.vneed) {
                    const uint64_t val = DecodeQuicVarint(st.vbuf, st.vneed);
                    st.vpos = 0;
                    st.vneed = 0;
                    if (st.state == 0) {
                        st.frame_type = val;
                        st.state = 1;
                    } else {
                        st.frame_rem = val;
                        if (st.frame_type == 0x07) {
                            // Server sent GOAWAY: stop placing new streams on this connection.
                            conn->pooled = false;
                        }
                        st.state = (st.frame_rem == 0) ? 0 : 2;
                    }
                }
            } else {
                const size_t take = static_cast<size_t>(
                    std::min<uint64_t>(static_cast<uint64_t>(len - off), st.frame_rem));
                off += take;
                st.frame_rem -= take;
                if (st.frame_rem == 0) st.state = 0;
            }
        }
    }

    int OnQuicCallback(QuicConn* conn, picoquic_cnx_t* cnx, uint64_t stream_id,
                       uint8_t* bytes, size_t length, picoquic_call_back_event_t ev) {
        switch (ev) {
            case picoquic_callback_ready: {
                if (conn->state == QuicConn::Connecting) {
                    if (!conn->h3_inited) {
                        conn->h3_inited = true;
                        if (h3zero_protocol_init(conn->cnx) != 0) {
                            host_->OnQuicHostFailed(conn->key, "h3-init-failed");
                            CloseConn(conn, "HTTP/3 init failed", false, true);
                            break;
                        }
                    }
                    conn->state = QuicConn::Ready;
                    conn->hs_done_at = pp::Module::Get()->core()->GetTimeTicks();
                    conn->last_used_at = conn->hs_done_at;
                    host_->OnQuicHostSucceeded(conn->key);
                    std::vector<int64_t> waiting;
                    waiting.swap(conn->waiting_reqs);
                    for (size_t i = 0; i < waiting.size(); ++i) {
                        QuicStreamReq* req = FindReq(waiting[i]);
                        if (req && !req->done && conn->state == QuicConn::Ready) {
                            LaunchStreamOnConn(conn, req, false);
                        }
                    }
                }
                break;
            }

            case picoquic_callback_prepare_to_send: {
                auto sit = conn->active_streams.find(stream_id);
                if (sit == conn->active_streams.end()) {
                    picoquic_provide_stream_data_buffer(bytes, 0, 1, 0);
                    return 0;
                }
                QuicStreamReq* req = FindReq(sit->second);
                if (!req || req->done || req->tx_offset >= req->tx_wire.size()) {
                    picoquic_provide_stream_data_buffer(bytes, 0, 1, 0);
                    return 0;
                }
                const size_t avail = req->tx_wire.size() - req->tx_offset;
                const size_t take = std::min<size_t>(avail, length);
                const int is_fin = (req->tx_offset + take == req->tx_wire.size()) ? 1 : 0;
                uint8_t* dst = picoquic_provide_stream_data_buffer(bytes, take, is_fin, is_fin ? 0 : 1);
                if (dst && take > 0) {
                    memcpy(dst, req->tx_wire.data() + req->tx_offset, take);
                    req->tx_offset += take;
                    req->wire_sent += take;
                }
                if (is_fin) {
                    req->tx_wire.clear();
                    req->tx_offset = 0;
                }
                break;
            }

            case picoquic_callback_stream_data:
            case picoquic_callback_stream_fin: {
                // Server-initiated unidirectional streams (bit 0 = 1 server, bit 1 = 1 unidir => 0x03).
                if ((stream_id & 0x03) == 0x03) {
                    if (bytes && length > 0) FeedServerUniStream(conn, stream_id, bytes, length);
                    if (ev == picoquic_callback_stream_fin) conn->server_uni.erase(stream_id);
                    break;
                }
                auto sit = conn->active_streams.find(stream_id);
                if (sit == conn->active_streams.end()) break;
                QuicStreamReq* req = FindReq(sit->second);
                if (!req || req->done) {
                    conn->active_streams.erase(sit);
                    break;
                }
                conn->last_used_at = pp::Module::Get()->core()->GetTimeTicks();
                if (req->params.diagnostics) {
                    ++req->read_completions;
                    req->last_read_at = conn->last_used_at;
                    req->wire_received += length;
                }
                if (bytes && length > 0) {
                    if (!FeedH3Stream(conn, req, bytes, length)) return 0;
                }
                if (ev == picoquic_callback_stream_fin) {
                    req->fin_received = true;
                    conn->active_streams.erase(stream_id);
                    req->bound_to_stream = false;
                    if (!req->headers_done || req->h3_state != 0 || req->vpos > 0 ||
                        (req->has_length && req->wire_body_received < req->content_length)) {
                        HandleStreamPreHeaderOrMidFailure(conn->key, req, "Truncated HTTP response");
                    } else if (req->gzip && !req->gzip_done) {
                        FinishReq(req, "Truncated gzip response", false);
                    } else {
                        FinishReq(req, "", false);
                    }
                    MaybeRetireUnpooledConn(conn);
                }
                break;
            }

            case picoquic_callback_stop_sending: {
                if ((stream_id & 0x03) == 0x03) {
                    conn->server_uni.erase(stream_id);
                    break;
                }
                // RFC 9114 §4.1: server may send STOP_SENDING while still delivering an HTTP/3 response.
                auto sit = conn->active_streams.find(stream_id);
                if (sit != conn->active_streams.end()) {
                    QuicStreamReq* req = FindReq(sit->second);
                    if (req && !req->done) {
                        std::vector<uint8_t>().swap(req->tx_wire);
                        req->tx_offset = 0;
                    }
                    picoquic_reset_stream(cnx, stream_id, H3ZERO_NO_ERROR);
                }
                break;
            }

            case picoquic_callback_stream_reset: {
                if ((stream_id & 0x03) == 0x03) {
                    conn->server_uni.erase(stream_id);
                    break;
                }
                auto sit = conn->active_streams.find(stream_id);
                if (sit == conn->active_streams.end()) break;
                QuicStreamReq* req = FindReq(sit->second);
                conn->active_streams.erase(sit);
                if (req && !req->done) {
                    req->bound_to_stream = false;
                    HandleStreamPreHeaderOrMidFailure(conn->key, req, "QUIC stream reset");
                }
                MaybeRetireUnpooledConn(conn);
                break;
            }

            case picoquic_callback_close:
            case picoquic_callback_application_close:
            case picoquic_callback_stateless_reset: {
                const uint64_t le = picoquic_get_local_error(cnx);
                const uint64_t re = picoquic_get_remote_error(cnx);
                const bool cert_err = IsCertAlertError(le);
                const bool pre_ready = (conn->state != QuicConn::Ready);
                std::string err;
                if (cert_err) {
                    err = "Certificate verification failed";
                } else {
                    err = "QUIC closed: local=" + HexStr(le) + " remote=" + HexStr(re);
                }
                if (pre_ready && !cert_err) {
                    host_->OnQuicHostFailed(conn->key, err);
                }
                CloseConn(conn, err, cert_err, pre_ready && !cert_err);
                break;
            }

            default:
                break;
        }
        return 0;
    }

    void MaybeRetireUnpooledConn(QuicConn* conn) {
        if (!conn || conn->pooled || conn->state == QuicConn::Closing) return;
        if (conn->active_streams.empty() && conn->waiting_reqs.empty()) {
            CloseConn(conn, "", false, false);
        }
    }

    bool FeedH3Stream(QuicConn* conn, QuicStreamReq* req, const uint8_t* data, size_t len) {
        size_t off = 0;
        while (off < len && !req->done) {
            if (req->h3_state == 0 || req->h3_state == 1) {
                if (req->vpos == 0) {
                    req->vneed = static_cast<size_t>(1) << (data[off] >> 6);
                }
                req->vbuf[req->vpos++] = data[off++];
                if (req->vpos == req->vneed) {
                    const uint64_t val = DecodeQuicVarint(req->vbuf, req->vneed);
                    req->vpos = 0;
                    req->vneed = 0;
                    if (req->h3_state == 0) {
                        req->frame_type = val;
                        req->h3_state = 1;
                    } else {
                        req->frame_rem = val;
                        if (req->frame_type == 0x01) {
                            if (!req->headers_done && req->frame_rem > kMaxHeaderBlockBytes) {
                                CancelStreamOnConn(req);
                                FinishReq(req, "HTTP headers exceed limit", false);
                                return false;
                            }
                            req->hdr_buf.clear();
                        }
                        if (req->frame_rem == 0) {
                            if (req->frame_type == 0x01 && !req->headers_done) {
                                CancelStreamOnConn(req);
                                FinishReq(req, "Empty HTTP/3 headers frame", false);
                                return false;
                            }
                            req->h3_state = 0;
                        } else {
                            req->h3_state = 2;
                        }
                    }
                }
            } else {
                const size_t take = static_cast<size_t>(
                    std::min<uint64_t>(static_cast<uint64_t>(len - off), req->frame_rem));
                if (req->frame_type == 0x00) {
                    if (!req->headers_done) {
                        CancelStreamOnConn(req);
                        FinishReq(req, "HTTP/3 DATA before HEADERS", false);
                        return false;
                    }
                    req->wire_body_received += take;
                    if (req->has_length && req->wire_body_received > req->content_length) {
                        CancelStreamOnConn(req);
                        FinishReq(req, "HTTP body exceeds Content-Length", false);
                        return false;
                    }
                    if (!ConsumeBody(req, reinterpret_cast<const char*>(data + off), take)) {
                        return false;
                    }
                } else if (req->frame_type == 0x01 && !req->headers_done) {
                    if (req->hdr_buf.size() + take > kMaxHeaderBlockBytes) {
                        CancelStreamOnConn(req);
                        FinishReq(req, "HTTP headers exceed limit", false);
                        return false;
                    }
                    req->hdr_buf.insert(req->hdr_buf.end(), data + off, data + off + take);
                }
                // Unknown/GREASE frames and post-body trailers are skipped cleanly.
                off += take;
                req->frame_rem -= take;
                if (req->frame_rem == 0) {
                    if (req->frame_type == 0x01 && !req->headers_done) {
                        if (!HandleH3Headers(conn, req)) return false;
                    }
                    req->h3_state = 0;
                }
            }
        }
        return !req->done;
    }

    bool HandleH3Headers(QuicConn* conn, QuicStreamReq* req) {
        int status = 0;
        std::vector<std::pair<std::string, std::string> > fields;
        std::string decode_err;
        if (!DecodeQpackHeaderBlock(req->hdr_buf.data(), req->hdr_buf.size(), &status, &fields, &decode_err)) {
            CancelStreamOnConn(req);
            FinishReq(req, decode_err, false);
            return false;
        }
        std::vector<uint8_t>().swap(req->hdr_buf);

        if (status < 100 || status > 599) {
            CancelStreamOnConn(req);
            FinishReq(req, "Invalid HTTP status", false);
            return false;
        }
        // Ignore interim 1xx headers (such as 103 Early Hints).
        if (status >= 100 && status < 200 && status != 101) return true;
        if (status == 101) {
            CancelStreamOnConn(req);
            FinishReq(req, "HTTP upgrade unsupported", false);
            return false;
        }

        std::string encoding;
        for (size_t i = 0; i < fields.size(); ++i) {
            const std::string& name = fields[i].first;
            const std::string& value = fields[i].second;
            if (name == "content-length") {
                uint64_t n = 0;
                if (!ParseUint64(value, &n) || (req->has_length && n != req->content_length)) {
                    CancelStreamOnConn(req);
                    FinishReq(req, "Invalid Content-Length", false);
                    return false;
                }
                req->has_length = true;
                req->content_length = n;
            } else if (name == "content-encoding") {
                const std::string enc = LowerStr(value);
                if (!encoding.empty()) {
                    CancelStreamOnConn(req);
                    FinishReq(req, "Unsupported HTTP content encoding", false);
                    return false;
                }
                encoding = enc;
            } else if (req->media && name == "content-type") {
                const std::string ct = LowerStr(value);
                if (ct.compare(0, 6, "audio/") == 0) req->params.track = "audio";
                else if (ct.compare(0, 6, "video/") == 0) req->params.track = "video";
            }
        }

        if (!encoding.empty() && encoding != "identity" && encoding != "gzip") {
            CancelStreamOnConn(req);
            FinishReq(req, "Unsupported HTTP content encoding", false);
            return false;
        }

        req->status = status;
        req->headers_done = true;
        req->SetPhase(QuicStreamReq::BodyPhase);

        const bool empty = req->params.method == "HEAD" || status == 204 || status == 304 ||
                           (req->has_length && req->content_length == 0);
        if (encoding == "gzip" && !empty) {
            if (inflateInit2(&req->inflater, 16 + MAX_WBITS) != Z_OK) {
                CancelStreamOnConn(req);
                FinishReq(req, "Gzip initialization failed", false);
                return false;
            }
            req->gzip = true;
        }

        const std::string status_text = StatusTextForCode(status);
        if (req->params.is_proxy) {
            if (req->params.sink) {
                req->params.sink->OnHeaders(status, status_text, fields);
            }
            if (empty) {
                if (conn && req->bound_to_stream) {
                    conn->active_streams.erase(req->stream_id);
                    req->bound_to_stream = false;
                }
                FinishReq(req, "", false);
                MaybeRetireUnpooledConn(conn);
                return false;
            }
            return true;
        }

        std::string exposed_headers;
        for (size_t i = 0; i < fields.size(); ++i) {
            if (req->gzip && (fields[i].first == "content-encoding" || fields[i].first == "content-length")) {
                continue;
            }
            exposed_headers += fields[i].first + ": " + fields[i].second + "\r\n";
        }

        pp::VarDictionary m;
        m.Set("type", "headers");
        m.Set("id", req->params.id);
        m.Set("status", status);
        m.Set("statusText", status_text);
        m.Set("headers", exposed_headers);
        if (req->params.diagnostics) m.Set("diagnostic", req->Diagnostics());
        host_->PostMessageToJs(m);

        if (empty) {
            if (conn && req->bound_to_stream) {
                conn->active_streams.erase(req->stream_id);
                req->bound_to_stream = false;
            }
            FinishReq(req, "", false);
            MaybeRetireUnpooledConn(conn);
            return false;
        }
        return true;
    }

    bool ConsumeBody(QuicStreamReq* req, const char* data, size_t length) {
        if (!req->gzip) return EmitOutput(req, data, length);
        if (!length) return true;
        if (req->gzip_done) {
            CancelStreamOnConn(req);
            FinishReq(req, "Unexpected bytes after gzip stream", false);
            return false;
        }
        req->inflater.next_in = reinterpret_cast<Bytef*>(const_cast<char*>(data));
        req->inflater.avail_in = static_cast<uInt>(length);
        do {
            char decoded[16384];
            req->inflater.next_out = reinterpret_cast<Bytef*>(decoded);
            req->inflater.avail_out = sizeof(decoded);
            const int result = inflate(&req->inflater, Z_NO_FLUSH);
            if (result != Z_OK && result != Z_STREAM_END && result != Z_BUF_ERROR) {
                CancelStreamOnConn(req);
                FinishReq(req, "Invalid gzip response", false);
                return false;
            }
            if (!EmitOutput(req, decoded, sizeof(decoded) - req->inflater.avail_out)) {
                return false;
            }
            if (result == Z_STREAM_END) {
                req->gzip_done = true;
                if (req->inflater.avail_in) {
                    CancelStreamOnConn(req);
                    FinishReq(req, "Unexpected bytes after gzip stream", false);
                    return false;
                }
                break;
            }
            if (result == Z_BUF_ERROR && req->inflater.avail_in) {
                CancelStreamOnConn(req);
                FinishReq(req, "Invalid gzip response", false);
                return false;
            }
        } while (req->inflater.avail_in || !req->inflater.avail_out);
        return true;
    }

    bool EmitOutput(QuicStreamReq* req, const char* data, size_t length) {
        req->received += length;
        if (req->received > req->params.max_bytes) {
            CancelStreamOnConn(req);
            FinishReq(req, "Response exceeds size limit", false);
            return false;
        }
        if (req->params.is_proxy) {
            if (req->params.sink && length > 0) req->params.sink->OnData(data, length);
            return true;
        }
        if (length > 0) {
            req->output.insert(req->output.end(), data, data + length);
            if (req->output.size() >= (req->media ? 262144 : 32768)) {
                FlushOutput(req);
            }
        }
        return true;
    }

    void FlushOutput(QuicStreamReq* req) {
        if (req->output.empty() || req->params.is_proxy) return;
        pp::VarArrayBuffer buffer(static_cast<uint32_t>(req->output.size()));
        memcpy(buffer.Map(), req->output.data(), req->output.size());
        buffer.Unmap();
        pp::VarDictionary m;
        m.Set("type", "data");
        m.Set("id", req->params.id);
        m.Set("body", buffer);
        host_->PostMessageToJs(m);
        req->output.clear();
    }

    void CancelStreamOnConn(QuicStreamReq* req) {
        if (!req || !req->bound_to_stream) return;
        QuicConn* conn = FindConn(req->conn_id);
        if (conn) {
            conn->active_streams.erase(req->stream_id);
            if (conn->cnx && conn->state != QuicConn::Closing) {
                picoquic_stop_sending(conn->cnx, req->stream_id, H3ZERO_REQUEST_CANCELLED);
                picoquic_reset_stream(conn->cnx, req->stream_id, H3ZERO_REQUEST_CANCELLED);
                PumpSend();
            }
            MaybeRetireUnpooledConn(conn);
        }
        req->bound_to_stream = false;
        req->stream_id = UINT64_MAX;
    }

    void DetachReq(QuicStreamReq* req) {
        if (!req) return;
        pending_bind_.erase(
            std::remove(pending_bind_.begin(), pending_bind_.end(), req->token),
            pending_bind_.end());
        QuicConn* conn = FindConn(req->conn_id);
        if (conn) {
            conn->waiting_reqs.erase(
                std::remove(conn->waiting_reqs.begin(), conn->waiting_reqs.end(), req->token),
                conn->waiting_reqs.end());
        }
        CancelStreamOnConn(req);
        if (conn) MaybeRetireUnpooledConn(conn);
    }

    void HandleStreamPreHeaderOrMidFailure(const std::string& conn_key, QuicStreamReq* req, const std::string& error) {
        if (!req || req->done) return;
        const bool is_safe_method = (req->params.method == "GET" || req->params.method == "HEAD");
        if (!req->headers_done && !req->received && is_safe_method) {
            if (req->was_reused) {
                // Pooled connection went stale on an idempotent request; allow safe fresh retry without penalizing QUIC.
                FinishReq(req, error, true);
                return;
            }
            if (req->params.allow_tcp_fallback) {
                if (!conn_key.empty()) host_->OnQuicHostFailed(conn_key, error);
                FailOrFallbackReq(req, error, false, true);
                return;
            }
        }
        FinishReq(req, error, false);
    }

    void FailOrFallbackReq(QuicStreamReq* req, const std::string& error, bool cert_error, bool allow_fallback) {
        if (!req || req->done) return;
        // POST/PUT/PATCH/DELETE can only fall back before any request frames were sent on the wire.
        const bool safe_for_fallback =
            !cert_error && allow_fallback && req->params.allow_tcp_fallback &&
            (!req->request_sent ||
             (!req->headers_done && !req->received &&
              (req->params.method == "GET" || req->params.method == "HEAD")));

        if (safe_for_fallback && (!req->params.is_proxy || req->params.sink != NULL)) {
            QuicRequestParams handoff = req->params;
            handoff.allow_tcp_fallback = false;
            const int id = handoff.id;
            const bool is_proxy = handoff.is_proxy;
            req->done = true;
            req->params.sink = NULL;
            EraseReq(req->token);
            host_->OnQuicRequestFinished(id, is_proxy);
            host_->OnQuicFallbackToTcp(handoff, error);
            return;
        }
        FinishReq(req, error, false);
    }

    void FinishReq(QuicStreamReq* req, const std::string& error, bool retryable) {
        if (!req || req->done) return;
        req->done = true;
        const int id = req->params.id;
        const bool is_proxy = req->params.is_proxy;
        const int64_t token = req->token;

        if (is_proxy) {
            RequestSink* s = req->params.sink;
            req->params.sink = NULL;
            EraseReq(token);
            host_->OnQuicRequestFinished(id, true);
            if (s) s->OnFinish(error, retryable);
            return;
        }

        if (error.empty()) FlushOutput(req);
        pp::VarDictionary m;
        m.Set("type", error.empty() ? "done" : "error");
        m.Set("id", id);
        if (req->params.diagnostics) m.Set("diagnostic", req->Diagnostics());
        if (!error.empty()) {
            m.Set("error", error);
            m.Set("retryable", retryable);
        }
        EraseReq(token);
        host_->OnQuicRequestFinished(id, false);
        host_->PostMessageToJs(m);
    }

    void EraseReq(int64_t token) {
        auto it = reqs_.find(token);
        if (it == reqs_.end()) return;
        const std::pair<bool, int> lk = std::make_pair(it->second->params.is_proxy, it->second->params.id);
        auto lit = req_lookup_.find(lk);
        if (lit != req_lookup_.end() && lit->second == token) {
            req_lookup_.erase(lit);
        }
        reqs_.erase(it);
    }

    void CloseConn(QuicConn* conn, const std::string& error, bool cert_error, bool allow_fallback) {
        if (!conn || conn->state == QuicConn::Closing) return;
        conn->state = QuicConn::Closing;
        conn->pooled = false;

        if (conn->cnx) {
            picoquic_set_callback(conn->cnx, NULL, NULL);
            if (error.empty()) {
                picoquic_close(conn->cnx, 0);
                retired_needs_send_ = true;
            }
            retired_cnx_.push_back(conn->cnx);
            conn->cnx = NULL;
        }
        retired_conn_ids_.push_back(conn->conn_id);
        ScheduleFlushRetired();

        std::vector<int64_t> waiting;
        waiting.swap(conn->waiting_reqs);
        std::vector<int64_t> active;
        for (auto it = conn->active_streams.begin(); it != conn->active_streams.end(); ++it) {
            active.push_back(it->second);
        }
        conn->active_streams.clear();
        conn->server_uni.clear();

        const std::string conn_key = conn->key;
        const std::string err = error.empty() ? "QUIC connection closed" : error;
        for (size_t i = 0; i < waiting.size(); ++i) {
            QuicStreamReq* req = FindReq(waiting[i]);
            if (req && !req->done) {
                FailOrFallbackReq(req, err, cert_error, allow_fallback);
            }
        }
        for (size_t i = 0; i < active.size(); ++i) {
            QuicStreamReq* req = FindReq(active[i]);
            if (req && !req->done) {
                req->bound_to_stream = false;
                HandleStreamPreHeaderOrMidFailure(conn_key, req, err);
            }
        }
    }

    bool AbortRequest(int id, bool is_proxy) {
        auto lit = req_lookup_.find(std::make_pair(is_proxy, id));
        if (lit == req_lookup_.end()) return false;
        QuicStreamReq* req = FindReq(lit->second);
        if (!req) {
            req_lookup_.erase(lit);
            return false;
        }
        if (is_proxy) req->params.sink = NULL;
        DetachReq(req);
        FinishReq(req, "abort", false);
        return true;
    }

    bool HasRequest(int id, bool is_proxy) const {
        return req_lookup_.count(std::make_pair(is_proxy, id)) > 0;
    }

    size_t ActiveCount(bool is_proxy) const {
        size_t count = 0;
        for (auto it = reqs_.begin(); it != reqs_.end(); ++it) {
            if (it->second->params.is_proxy == is_proxy) ++count;
        }
        return count;
    }

    void DisableAllDiagnostics() {
        for (auto it = reqs_.begin(); it != reqs_.end(); ++it) {
            it->second->params.diagnostics = false;
        }
    }

    void CollectDiagnostics(pp::VarArray* out, uint32_t* next_index) const {
        for (auto it = reqs_.begin(); it != reqs_.end(); ++it) {
            if (!it->second->params.is_proxy) {
                out->Set((*next_index)++, it->second->Diagnostics());
            }
        }
    }

    void ClearIdleConnections() {
        std::vector<uint64_t> ids;
        for (auto it = conns_.begin(); it != conns_.end(); ++it) {
            QuicConn* c = it->second.get();
            if (c->state != QuicConn::Closing) {
                c->pooled = false;
                if (c->active_streams.empty() && c->waiting_reqs.empty()) {
                    ids.push_back(c->conn_id);
                }
            }
        }
        for (size_t i = 0; i < ids.size(); ++i) {
            QuicConn* c = FindConn(ids[i]);
            if (c) CloseConn(c, "", false, false);
        }
    }
};

QuicEngine::QuicEngine(QuicHost* host) : impl_(new Impl(host)) {}
QuicEngine::~QuicEngine() { delete impl_; }
bool QuicEngine::Init() { return impl_->Init(); }
void QuicEngine::Shutdown() { impl_->Shutdown(); }
bool QuicEngine::available() const { return impl_->available(); }
bool QuicEngine::ready() const { return impl_->udp_state_ == Impl::UdpReady; }
bool QuicEngine::StartRequest(const QuicRequestParams& params) { return impl_->StartRequest(params); }
bool QuicEngine::AbortRequest(int id, bool is_proxy) { return impl_->AbortRequest(id, is_proxy); }
bool QuicEngine::HasRequest(int id, bool is_proxy) const { return impl_->HasRequest(id, is_proxy); }
size_t QuicEngine::ActiveCount(bool is_proxy) const { return impl_->ActiveCount(is_proxy); }
void QuicEngine::DisableAllDiagnostics() { impl_->DisableAllDiagnostics(); }
void QuicEngine::CollectDiagnostics(pp::VarArray* out, uint32_t* next_index) const { impl_->CollectDiagnostics(out, next_index); }
void QuicEngine::ClearIdleConnections() { impl_->ClearIdleConnections(); }
