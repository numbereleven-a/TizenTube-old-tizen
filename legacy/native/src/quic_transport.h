#pragma once
#include <cstdint>
#include <string>
#include <utility>
#include <vector>
#include "mbedtls/x509_crt.h"
#include "ppapi/cpp/instance.h"
#include "ppapi/cpp/net_address.h"
#include "ppapi/cpp/var_array.h"
#include "ppapi/cpp/var_dictionary.h"
#include "local_proxy.h"

struct QuicRequestParams {
    int id;
    bool is_proxy;
    RequestSink* sink;
    std::string method;
    std::string host;
    int port;
    std::string path;
    std::vector<std::pair<std::string, std::string> > headers;
    std::string body;
    std::string mode;
    bool fresh;
    bool allow_tcp_fallback;
    uint64_t max_bytes;
    int timeout_ms;
    bool diagnostics;
    int rid;
    int itag;
    std::string track;
    std::string endpoint;

    QuicRequestParams()
        : id(0),
          is_proxy(false),
          sink(NULL),
          port(443),
          fresh(false),
          allow_tcp_fallback(false),
          max_bytes(64 * 1024 * 1024),
          timeout_ms(120000),
          diagnostics(false),
          rid(0),
          itag(0) {}
};

struct QuicHost {
    virtual ~QuicHost() {}
    virtual pp::Instance* instance() = 0;
    virtual mbedtls_x509_crt* roots() = 0;
    virtual pp::NetAddress LookupDns(const std::string& key) = 0;
    virtual void RememberDns(const std::string& key, const pp::NetAddress& address) = 0;
    virtual void ForgetDns(const std::string& key) = 0;
    virtual void PostMessageToJs(const pp::VarDictionary& msg) = 0;
    virtual void OnQuicHostFailed(const std::string& host_key, const std::string& reason) = 0;
    virtual void OnQuicHostSucceeded(const std::string& host_key) = 0;
    virtual void OnQuicFallbackToTcp(const QuicRequestParams& params, const std::string& reason) = 0;
    virtual void OnQuicRequestFinished(int id, bool is_proxy) = 0;
};

class QuicEngine {
public:
    explicit QuicEngine(QuicHost* host);
    ~QuicEngine();

    bool Init();
    void Shutdown();
    bool available() const;
    bool ready() const;

    bool StartRequest(const QuicRequestParams& params);
    bool AbortRequest(int id, bool is_proxy);
    bool HasRequest(int id, bool is_proxy) const;
    size_t ActiveCount(bool is_proxy) const;
    void DisableAllDiagnostics();
    void CollectDiagnostics(pp::VarArray* out, uint32_t* next_index) const;
    void ClearIdleConnections();

private:
    struct Impl;
    Impl* impl_;
};
