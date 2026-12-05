#pragma once
#include <algorithm>
#include <cctype>
#include <cstdio>
#include <cstring>
#include <deque>
#include <map>
#include <memory>
#include <string>
#include <utility>
#include <vector>
#include <nacl/nacl_random.h>
#include "ppapi/c/pp_errors.h"
#include "ppapi/c/private/ppb_net_address_private.h"
#include "ppapi/c/private/ppb_tcp_server_socket_private.h"
#include "ppapi/c/private/ppb_tcp_socket_private.h"
#include "ppapi/cpp/core.h"
#include "ppapi/cpp/instance.h"
#include "ppapi/cpp/module.h"
#include "ppapi/cpp/var_dictionary.h"
#include "ppapi/utility/completion_callback_factory.h"

struct ProxyRequestSpec {
    int id;
    std::string method;
    std::string host;
    int port;
    std::string path;
    std::string headers;
    std::string mode;
    bool fresh;
    uint64_t max_bytes;
    int timeout_ms;
};

struct RequestSink {
    virtual ~RequestSink() {}
    virtual void OnTls(const std::string& tls, const std::string& cipher, bool verified, bool reused) = 0;
    virtual void OnHeaders(int status, const std::string& status_text,
                           const std::vector<std::pair<std::string, std::string> >& fields) = 0;
    virtual void OnData(const char* data, size_t length) = 0;
    virtual void OnFinish(const std::string& error, bool retryable) = 0;
};

struct ProxyHost {
    virtual ~ProxyHost() {}
    virtual pp::Instance* instance() = 0;
    virtual std::string proxy_mode() const = 0;
    virtual int StartProxyRequest(const ProxyRequestSpec& spec, RequestSink* sink) = 0;
    virtual void AbortProxyRequest(int id) = 0;
};

class LocalProxy {
public:
    static bool HasSuffix(const std::string& value, const char* suffix) {
        const size_t slen = strlen(suffix);
        return value.size() > slen && value.compare(value.size() - slen, slen, suffix) == 0;
    }

    static std::string ToLower(std::string s) {
        for (size_t i = 0; i < s.size(); ++i) s[i] = static_cast<char>(std::tolower(static_cast<unsigned char>(s[i])));
        return s;
    }

    static bool ValidHostChars(const std::string& host) {
        if (host.empty() || host.size() > 253 || host[0] == '.' || host[host.size() - 1] == '.') return false;
        bool prev_dot = false;
        for (size_t i = 0; i < host.size(); ++i) {
            const char c = host[i];
            if (c == '.') {
                if (prev_dot) return false;
                prev_dot = true;
            } else if ((c >= 'a' && c <= 'z') || (c >= '0' && c <= '9') || c == '-') {
                prev_dot = false;
            } else {
                return false;
            }
        }
        return true;
    }

    static bool ValidPath(const std::string& path) {
        if (path.empty() || path[0] != '/' || path.size() > 8192) return false;
        for (size_t i = 0; i < path.size(); ++i) {
            const unsigned char c = static_cast<unsigned char>(path[i]);
            if (c <= 0x20 || c >= 0x7f) return false;
        }
        return true;
    }

    static bool IsAllowedTarget(const std::string& host, const std::string& path) {
        if (!ValidHostChars(host) || !ValidPath(path)) return false;
        if (HasSuffix(host, ".ytimg.com") || HasSuffix(host, ".ggpht.com") ||
            HasSuffix(host, ".googleusercontent.com") || HasSuffix(host, ".gstatic.com") ||
            host == "dearrow-thumb.ajay.app") {
            return true;
        }
        if (host == "www.youtube.com" && path.compare(0, 3, "/s/") == 0) return true;
        return false;
    }

    static bool ConstantTimeEquals(const std::string& a, const std::string& b) {
        if (a.size() != b.size()) return false;
        unsigned char diff = 0;
        for (size_t i = 0; i < a.size(); ++i) diff |= static_cast<unsigned char>(a[i] ^ b[i]);
        return diff == 0;
    }

    static bool ParseHttpsUrl(const std::string& raw, const std::string& cur_host, const std::string& cur_path,
                              std::string* out_host, std::string* out_path) {
        std::string url = raw;
        if (url.compare(0, 8, "https://") == 0) {
            url.erase(0, 8);
        } else if (url.compare(0, 2, "//") == 0) {
            url.erase(0, 2);
        } else if (!url.empty() && url[0] == '/') {
            *out_host = cur_host;
            *out_path = url;
            return IsAllowedTarget(*out_host, *out_path);
        } else if (!url.empty()) {
            // Reject any other URI scheme (such as data:, http:, blob:, javascript:) before treating as relative.
            for (size_t i = 0; i < url.size(); ++i) {
                const char c = url[i];
                if (c == ':') return false;
                if (c == '/' || c == '?' || c == '#') break;
            }
            const size_t q = cur_path.find('?');
            std::string dir = q == std::string::npos ? cur_path : cur_path.substr(0, q);
            const size_t slash = dir.rfind('/');
            dir = slash == std::string::npos ? "/" : dir.substr(0, slash + 1);
            *out_host = cur_host;
            *out_path = dir + url;
            const size_t frag = out_path->find('#');
            if (frag != std::string::npos) out_path->erase(frag);
            return IsAllowedTarget(*out_host, *out_path);
        } else {
            return false;
        }
        const size_t slash = url.find('/');
        const size_t query = url.find('?');
        const size_t hash = url.find('#');
        size_t host_end = url.size();
        if (slash != std::string::npos) host_end = std::min(host_end, slash);
        if (query != std::string::npos) host_end = std::min(host_end, query);
        if (hash != std::string::npos) host_end = std::min(host_end, hash);
        std::string authority = url.substr(0, host_end);
        if (authority.find('@') != std::string::npos) return false;
        const size_t colon = authority.find(':');
        if (colon != std::string::npos) {
            if (authority.substr(colon + 1) != "443") return false;
            authority.erase(colon);
        }
        *out_host = ToLower(authority);
        std::string rest = host_end < url.size() ? url.substr(host_end) : "/";
        const size_t frag = rest.find('#');
        if (frag != std::string::npos) rest.erase(frag);
        if (rest.empty()) rest = "/";
        else if (rest[0] != '/') rest = "/" + rest;
        *out_path = rest;
        return IsAllowedTarget(*out_host, *out_path);
    }

    explicit LocalProxy(ProxyHost* host)
        : host_(host),
          server_api_(static_cast<const PPB_TCPServerSocket_Private*>(
              pp::Module::Get()->GetBrowserInterface(PPB_TCPSERVERSOCKET_PRIVATE_INTERFACE))),
          socket_api_(static_cast<const PPB_TCPSocket_Private*>(
              pp::Module::Get()->GetBrowserInterface(PPB_TCPSOCKET_PRIVATE_INTERFACE))),
          address_api_(static_cast<const PPB_NetAddress_Private*>(
              pp::Module::Get()->GetBrowserInterface(PPB_NETADDRESS_PRIVATE_INTERFACE))),
          callbacks_(this),
          server_(0),
          accepted_(0),
          next_conn_(1),
          port_(0),
          active_upstream_(0),
          completed_(0),
          errors_(0) {}

    ~LocalProxy() { Stop(); }

    bool running() const { return server_ != 0; }

    void Start() {
        Stop();
        if (!server_api_ || !socket_api_ || !address_api_) {
            ReportReady(false, -100);
            return;
        }
        unsigned char bytes[16];
        size_t got = 0;
        while (got < sizeof(bytes)) {
            size_t n = 0;
            if (nacl_secure_random(bytes + got, sizeof(bytes) - got, &n) != 0 || !n) {
                ReportReady(false, -101);
                return;
            }
            got += n;
        }
        const char* hex = "0123456789abcdef";
        secret_.clear();
        for (size_t i = 0; i < sizeof(bytes); ++i) {
            secret_ += hex[bytes[i] >> 4];
            secret_ += hex[bytes[i] & 15];
        }
        server_ = server_api_->Create(host_->instance()->pp_instance());
        if (!server_) {
            ReportReady(false, -102);
            return;
        }
        uint8_t ip[4] = {127, 0, 0, 1};
        PP_NetAddress_Private addr;
        memset(&addr, 0, sizeof(addr));
        address_api_->CreateFromIPv4Address(ip, 0, &addr);
        auto cb = callbacks_.NewCallback(&LocalProxy::OnListen);
        cb.MayForce(server_api_->Listen(server_, &addr, 16, cb.pp_completion_callback()));
    }

    void Stop() {
        callbacks_.CancelAll();
        waiting_.clear();
        connections_.clear();
        active_upstream_ = 0;
        if (server_) {
            server_api_->StopListening(server_);
            pp::Module::Get()->core()->ReleaseResource(server_);
            server_ = 0;
        }
        if (accepted_) {
            pp::Module::Get()->core()->ReleaseResource(accepted_);
            accepted_ = 0;
        }
        secret_.clear();
        port_ = 0;
    }

    std::string RewriteCss(const std::string& css, const std::string& origin_host, const std::string& origin_path) const {
        if (!port_ || secret_.empty()) return css;
        std::string out;
        out.reserve(css.size() + 256);
        size_t pos = 0;
        while (pos < css.size()) {
            size_t found = std::string::npos;
            for (size_t i = pos; i + 4 <= css.size(); ++i) {
                if ((css[i] == 'u' || css[i] == 'U') &&
                    (css[i + 1] == 'r' || css[i + 1] == 'R') &&
                    (css[i + 2] == 'l' || css[i + 2] == 'L') &&
                    css[i + 3] == '(') {
                    if (i == 0 || (!std::isalnum(static_cast<unsigned char>(css[i - 1])) && css[i - 1] != '-' && css[i - 1] != '_')) {
                        found = i;
                        break;
                    }
                }
            }
            if (found == std::string::npos) {
                out.append(css, pos, css.size() - pos);
                break;
            }
            out.append(css, pos, found - pos);
            size_t arg_start = found + 4;
            while (arg_start < css.size() && (css[arg_start] == ' ' || css[arg_start] == '\t' || css[arg_start] == '\r' || css[arg_start] == '\n')) ++arg_start;
            char quote = 0;
            if (arg_start < css.size() && (css[arg_start] == '\'' || css[arg_start] == '"')) {
                quote = css[arg_start++];
            }
            size_t arg_end = arg_start;
            if (quote) {
                while (arg_end < css.size() && css[arg_end] != quote) ++arg_end;
            } else {
                while (arg_end < css.size() && css[arg_end] != ')' && css[arg_end] != ' ' && css[arg_end] != '\t' && css[arg_end] != '\r' && css[arg_end] != '\n') ++arg_end;
            }
            size_t close_paren = arg_end;
            if (quote && close_paren < css.size() && css[close_paren] == quote) ++close_paren;
            while (close_paren < css.size() && (css[close_paren] == ' ' || css[close_paren] == '\t' || css[close_paren] == '\r' || css[close_paren] == '\n')) ++close_paren;
            if (close_paren >= css.size() || css[close_paren] != ')') {
                out.append(css, found, 4);
                pos = found + 4;
                continue;
            }
            const std::string raw_url = css.substr(arg_start, arg_end - arg_start);
            std::string target_host, target_path;
            if (ParseHttpsUrl(raw_url, origin_host, origin_path, &target_host, &target_path)) {
                out += "url(\"http://127.0.0.1:";
                char pbuf[16];
                snprintf(pbuf, sizeof(pbuf), "%u", static_cast<unsigned>(port_));
                out += pbuf;
                out += "/";
                out += secret_;
                out += "/https/";
                out += target_host;
                out += target_path;
                out += "\")";
            } else {
                out.append(css, found, close_paren - found + 1);
            }
            pos = close_paren + 1;
        }
        return out;
    }

private:
    static const size_t kMaxConnections = 48;
    static const size_t kMaxActiveUpstream = 3;
    static const uint64_t kMaxProxyBytes = 16 * 1024 * 1024;

    class Connection : public RequestSink {
    public:
        Connection(LocalProxy* owner, int id, PP_Resource socket)
            : owner_(owner),
              id_(id),
              socket_(socket),
              callbacks_(this),
              upstream_id_(0),
              has_slot_(false),
              closed_(false),
              head_(false),
              is_redirect_(false),
              is_css_(false),
              status_(0),
              retries_(0),
              redirects_(0),
              written_(0) {}

        ~Connection() {
            closed_ = true;
            callbacks_.CancelAll();
            if (upstream_id_) {
                owner_->host_->AbortProxyRequest(upstream_id_);
                upstream_id_ = 0;
            }
            ReleaseSlot();
            if (socket_) {
                owner_->socket_api_->Disconnect(socket_);
                pp::Module::Get()->core()->ReleaseResource(socket_);
                socket_ = 0;
            }
        }

        void Begin() {
            pp::Module::Get()->core()->CallOnMainThread(30000, callbacks_.NewCallback(&Connection::OnTimeout));
            ReadClient();
        }

        void StartQueuedUpstream() {
            if (closed_ || has_slot_) return;
            has_slot_ = true;
            ++owner_->active_upstream_;
            LaunchUpstream(false);
        }

    private:
        LocalProxy* owner_;
        int id_;
        PP_Resource socket_;
        pp::CompletionCallbackFactory<Connection> callbacks_;
        int upstream_id_;
        bool has_slot_;
        bool closed_;
        bool head_;
        bool is_redirect_;
        bool is_css_;
        int status_;
        int retries_;
        int redirects_;
        size_t written_;
        char input_[8192];
        std::string req_;
        std::string method_;
        std::string target_host_;
        std::string target_path_;
        std::string forward_headers_;
        std::string status_text_;
        std::string content_type_;
        std::string cache_control_;
        std::string location_;
        std::string body_;
        std::string response_;

        void ReleaseSlot() {
            if (!has_slot_) return;
            has_slot_ = false;
            if (owner_->active_upstream_ > 0) --owner_->active_upstream_;
            owner_->PumpQueue();
        }

        void OnTimeout(int32_t) {
            if (closed_) return;
            if (upstream_id_) {
                owner_->host_->AbortProxyRequest(upstream_id_);
                upstream_id_ = 0;
            }
            ReleaseSlot();
            owner_->RecordResult(false, "");
            SendSimpleError(504, "Gateway Timeout");
        }

        void ReadClient() {
            auto cb = callbacks_.NewCallback(&Connection::OnReadClient);
            cb.MayForce(owner_->socket_api_->Read(socket_, input_, sizeof(input_), cb.pp_completion_callback()));
        }

        static std::string SanitizeHeaderValue(const std::string& v) {
            std::string out;
            out.reserve(v.size());
            for (size_t i = 0; i < v.size(); ++i) {
                const unsigned char c = static_cast<unsigned char>(v[i]);
                if (c >= 0x20 && c < 0x7f) out += static_cast<char>(c);
            }
            return out;
        }

        void OnReadClient(int32_t code) {
            if (closed_) return;
            if (code <= 0) {
                owner_->Retire(id_);
                return;
            }
            req_.append(input_, code);
            if (req_.size() > 16384) {
                SendSimpleError(414, "URI Too Long");
                return;
            }
            const size_t header_end = req_.find("\r\n\r\n");
            if (header_end == std::string::npos) {
                ReadClient();
                return;
            }
            const size_t line_end = req_.find("\r\n");
            if (line_end == std::string::npos) {
                SendSimpleError(400, "Bad Request");
                return;
            }
            const std::string line = req_.substr(0, line_end);
            const size_t sp1 = line.find(' ');
            const size_t sp2 = sp1 == std::string::npos ? std::string::npos : line.find(' ', sp1 + 1);
            if (sp1 == std::string::npos || sp2 == std::string::npos || line.compare(sp2, 6, " HTTP/") != 0) {
                SendSimpleError(400, "Bad Request");
                return;
            }
            method_ = line.substr(0, sp1);
            if (method_ != "GET" && method_ != "HEAD") {
                SendSimpleError(405, "Method Not Allowed");
                return;
            }
            head_ = (method_ == "HEAD");
            const std::string req_path = line.substr(sp1 + 1, sp2 - sp1 - 1);
            const std::string prefix = "/" + owner_->secret_ + "/https/";
            if (req_path.size() <= prefix.size() || !ConstantTimeEquals(req_path.substr(0, prefix.size()), prefix)) {
                SendSimpleError(403, "Forbidden");
                return;
            }
            const std::string tail = req_path.substr(prefix.size());
            const size_t slash = tail.find('/');
            target_host_ = ToLower(slash == std::string::npos ? tail : tail.substr(0, slash));
            target_path_ = slash == std::string::npos ? "/" : tail.substr(slash);
            if (!IsAllowedTarget(target_host_, target_path_)) {
                SendSimpleError(403, "Forbidden");
                return;
            }
            // Forward only safe, non-credential headers.
            size_t at = line_end + 2;
            while (at < header_end) {
                size_t next = req_.find("\r\n", at);
                if (next == std::string::npos || next > header_end) break;
                size_t colon = req_.find(':', at);
                if (colon != std::string::npos && colon < next) {
                    const std::string name = ToLower(req_.substr(at, colon - at));
                    if (name == "user-agent" || name == "accept" || name == "accept-language") {
                        size_t vs = colon + 1;
                        while (vs < next && (req_[vs] == ' ' || req_[vs] == '\t')) ++vs;
                        const std::string val = SanitizeHeaderValue(req_.substr(vs, next - vs));
                        if (!val.empty() && val.size() < 512) {
                            forward_headers_ += name + ": " + val + "\r\n";
                        }
                    }
                }
                at = next + 2;
            }
            req_.clear();
            owner_->EnqueueUpstream(id_);
        }

        void LaunchUpstream(bool fresh) {
            if (closed_) return;
            is_redirect_ = false;
            is_css_ = false;
            status_ = 0;
            status_text_.clear();
            content_type_.clear();
            cache_control_.clear();
            location_.clear();
            body_.clear();

            ProxyRequestSpec spec;
            spec.id = 0;
            spec.method = method_;
            spec.host = target_host_;
            spec.port = 443;
            spec.path = target_path_;
            spec.headers = forward_headers_;
            spec.mode = owner_->host_->proxy_mode();
            spec.fresh = fresh;
            spec.max_bytes = kMaxProxyBytes;
            spec.timeout_ms = 20000;
            upstream_id_ = owner_->host_->StartProxyRequest(spec, this);
            if (!upstream_id_) {
                ReleaseSlot();
                owner_->RecordResult(false, "");
                SendSimpleError(502, "Bad Gateway");
            }
        }

        void OnTls(const std::string& tls, const std::string&, bool verified, bool) override {
            if (verified && !tls.empty()) owner_->NoteTls(tls);
        }

        void OnHeaders(int status, const std::string& status_text,
                       const std::vector<std::pair<std::string, std::string> >& fields) override {
            if (closed_) return;
            status_ = status;
            status_text_ = SanitizeHeaderValue(status_text);
            if (status_text_.empty()) status_text_ = "OK";
            for (size_t i = 0; i < fields.size(); ++i) {
                const std::string& name = fields[i].first;
                const std::string& value = fields[i].second;
                if (name == "content-type") content_type_ = SanitizeHeaderValue(value);
                else if (name == "cache-control") cache_control_ = SanitizeHeaderValue(value);
                else if (name == "location") location_ = SanitizeHeaderValue(value);
            }
            is_redirect_ = !location_.empty() &&
                           (status == 301 || status == 302 || status == 303 || status == 307 || status == 308);
            const std::string lower_ct = ToLower(content_type_);
            is_css_ = !is_redirect_ && (lower_ct.compare(0, 8, "text/css") == 0);
        }

        void OnData(const char* data, size_t length) override {
            if (closed_ || is_redirect_ || head_ || !length) return;
            if (body_.size() + length > kMaxProxyBytes) return;
            body_.append(data, length);
        }

        void OnRetryUpstream(int32_t) {
            if (!closed_) LaunchUpstream(true);
        }

        void OnFinish(const std::string& error, bool retryable) override {
            upstream_id_ = 0;
            if (closed_) return;
            if (!error.empty()) {
                if (retryable && retries_ < 2) {
                    ++retries_;
                    pp::Module::Get()->core()->CallOnMainThread(
                        retries_ == 1 ? 200 : 600,
                        callbacks_.NewCallback(&Connection::OnRetryUpstream));
                    return;
                }
                ReleaseSlot();
                owner_->RecordResult(false, "");
                SendSimpleError(502, "Bad Gateway");
                return;
            }
            if (is_redirect_) {
                if (redirects_ < 3) {
                    std::string next_host, next_path;
                    if (ParseHttpsUrl(location_, target_host_, target_path_, &next_host, &next_path)) {
                        ++redirects_;
                        target_host_ = next_host;
                        target_path_ = next_path;
                        LaunchUpstream(false);
                        return;
                    }
                }
                ReleaseSlot();
                owner_->RecordResult(false, "");
                SendSimpleError(502, "Bad Gateway");
                return;
            }
            ReleaseSlot();
            owner_->RecordResult(true, "");
            if (is_css_ && !body_.empty()) {
                body_ = owner_->RewriteCss(body_, target_host_, target_path_);
            }
            if (content_type_.empty()) content_type_ = "application/octet-stream";
            if (cache_control_.empty()) cache_control_ = (status_ == 200) ? "public, max-age=300" : "no-store";
            char hdr[1024];
            int n = snprintf(hdr, sizeof(hdr),
                             "HTTP/1.1 %d %s\r\n"
                             "Content-Type: %s\r\n"
                             "Content-Length: %u\r\n"
                             "Cache-Control: %s\r\n"
                             "Access-Control-Allow-Origin: *\r\n"
                             "Connection: close\r\n\r\n",
                             status_ ? status_ : 200,
                             status_text_.c_str(),
                             content_type_.c_str(),
                             static_cast<unsigned>(head_ ? 0 : body_.size()),
                             cache_control_.c_str());
            if (n <= 0 || static_cast<size_t>(n) >= sizeof(hdr)) {
                SendSimpleError(502, "Bad Gateway");
                return;
            }
            response_.assign(hdr, n);
            if (!head_ && !body_.empty()) response_.append(body_);
            body_.clear();
            written_ = 0;
            WriteClient();
        }

        void SendSimpleError(int code, const char* text) {
            if (closed_) return;
            char hdr[256];
            int n = snprintf(hdr, sizeof(hdr),
                             "HTTP/1.1 %d %s\r\n"
                             "Content-Type: text/plain\r\n"
                             "Content-Length: 0\r\n"
                             "Cache-Control: no-store\r\n"
                             "Access-Control-Allow-Origin: *\r\n"
                             "Connection: close\r\n\r\n",
                             code, text);
            if (n <= 0 || static_cast<size_t>(n) >= sizeof(hdr)) {
                owner_->Retire(id_);
                return;
            }
            response_.assign(hdr, n);
            written_ = 0;
            WriteClient();
        }

        void WriteClient() {
            if (closed_) return;
            if (written_ >= response_.size()) {
                owner_->Retire(id_);
                return;
            }
            const size_t chunk = std::min<size_t>(response_.size() - written_, 65536);
            auto cb = callbacks_.NewCallback(&Connection::OnWriteClient);
            cb.MayForce(owner_->socket_api_->Write(socket_, response_.data() + written_,
                                                   static_cast<int32_t>(chunk), cb.pp_completion_callback()));
        }

        void OnWriteClient(int32_t code) {
            if (closed_) return;
            if (code <= 0) {
                owner_->Retire(id_);
                return;
            }
            written_ += static_cast<size_t>(code);
            WriteClient();
        }
    };

    ProxyHost* host_;
    const PPB_TCPServerSocket_Private* server_api_;
    const PPB_TCPSocket_Private* socket_api_;
    const PPB_NetAddress_Private* address_api_;
    pp::CompletionCallbackFactory<LocalProxy> callbacks_;
    PP_Resource server_;
    PP_Resource accepted_;
    int next_conn_;
    uint16_t port_;
    size_t active_upstream_;
    int completed_;
    int errors_;
    std::string secret_;
    std::string last_tls_;
    std::deque<int> waiting_;
    std::map<int, std::unique_ptr<Connection> > connections_;

    void ReportReady(bool ok, int32_t code) {
        pp::VarDictionary m;
        m.Set("type", "proxy-ready");
        m.Set("ok", ok);
        m.Set("code", code);
        if (ok) {
            m.Set("port", static_cast<int>(port_));
            m.Set("secret", secret_);
        }
        host_->instance()->PostMessage(m);
    }

    void NoteTls(const std::string& tls) {
        if (tls == last_tls_) return;
        last_tls_ = tls;
        ReportStats();
    }

    void RecordResult(bool ok, const std::string&) {
        if (ok) ++completed_; else ++errors_;
        if (completed_ == 1 || !ok || (completed_ % 10) == 0) ReportStats();
    }

    void ReportStats() {
        pp::VarDictionary m;
        m.Set("type", "proxy-stats");
        m.Set("completed", completed_);
        m.Set("errors", errors_);
        m.Set("tls", last_tls_);
        host_->instance()->PostMessage(m);
    }

    void OnListen(int32_t code) {
        if (code != PP_OK) {
            ReportReady(false, code);
            return;
        }
        PP_NetAddress_Private addr;
        memset(&addr, 0, sizeof(addr));
        if (server_api_->GetLocalAddress(server_, &addr) != PP_OK) {
            ReportReady(false, -103);
            return;
        }
        port_ = address_api_->GetPort(&addr);
        if (!port_) {
            ReportReady(false, -104);
            return;
        }
        ReportReady(true, PP_OK);
        Accept();
    }

    void Accept() {
        if (!server_) return;
        auto cb = callbacks_.NewCallback(&LocalProxy::OnAccept);
        cb.MayForce(server_api_->Accept(server_, &accepted_, cb.pp_completion_callback()));
    }

    void OnRetryAccept(int32_t) { Accept(); }

    void OnAccept(int32_t code) {
        if (code != PP_OK) {
            if (server_ && code != PP_ERROR_ABORTED) {
                pp::Module::Get()->core()->CallOnMainThread(100, callbacks_.NewCallback(&LocalProxy::OnRetryAccept));
            }
            return;
        }
        PP_Resource sock = accepted_;
        accepted_ = 0;
        if (connections_.size() >= kMaxConnections) {
            socket_api_->Disconnect(sock);
            pp::Module::Get()->core()->ReleaseResource(sock);
        } else {
            const int id = next_conn_++;
            std::unique_ptr<Connection> conn(new Connection(this, id, sock));
            Connection* raw = conn.get();
            connections_[id] = std::move(conn);
            raw->Begin();
        }
        Accept();
    }

    void EnqueueUpstream(int conn_id) {
        waiting_.push_back(conn_id);
        PumpQueue();
    }

    void PumpQueue() {
        while (active_upstream_ < kMaxActiveUpstream && !waiting_.empty()) {
            const int id = waiting_.front();
            waiting_.pop_front();
            auto it = connections_.find(id);
            if (it == connections_.end()) continue;
            it->second->StartQueuedUpstream();
        }
    }

    void Retire(int id) {
        pp::Module::Get()->core()->CallOnMainThread(0, callbacks_.NewCallback(&LocalProxy::Remove, id));
    }

    void Remove(int32_t, int id) {
        connections_.erase(id);
        PumpQueue();
    }
};
