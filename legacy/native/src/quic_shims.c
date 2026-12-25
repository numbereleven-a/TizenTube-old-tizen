#include <stddef.h>
#include <stdint.h>
#include <string.h>
#include <stdio.h>
#include <errno.h>
#include <time.h>
#include <pthread.h>
#include <sys/socket.h>
#include <netinet/in.h>
#include <arpa/inet.h>

/* mbedtls_ms_time and mbedtls_hardware_poll are provided by client.cc. */

struct tm* mbedtls_platform_gmtime_r(const time_t* tt, struct tm* tm_buf) {
    struct tm* lt = gmtime(tt);
    if (!lt) return NULL;
    memcpy(tm_buf, lt, sizeof(struct tm));
    return tm_buf;
}

/* No-op minicrypto loader: mbedTLS provides all TLS 1.3 and QUIC crypto. */
void picoquic_ptls_minicrypto_load(int unload) {
    (void)unload;
}

/* Missing symbols in arm-nacl newlib libc/libpthread. */
const struct in6_addr in6addr_any = {{{0}}};

int pthread_cancel(pthread_t t) {
    (void)t;
    return 0;
}

uint16_t htons(uint16_t x) {
    return (uint16_t)((x >> 8) | (x << 8));
}

uint16_t ntohs(uint16_t x) {
    return (uint16_t)((x >> 8) | (x << 8));
}

uint32_t htonl(uint32_t x) {
    return ((x & 0x000000FFu) << 24) |
           ((x & 0x0000FF00u) << 8) |
           ((x & 0x00FF0000u) >> 8) |
           ((x & 0xFF000000u) >> 24);
}

uint32_t ntohl(uint32_t x) {
    return htonl(x);
}

const char* inet_ntop(int af, const void* src, char* dst, socklen_t size) {
    if (af == AF_INET) {
        const uint8_t* b = (const uint8_t*)src;
        int n = snprintf(dst, (size_t)size, "%u.%u.%u.%u", b[0], b[1], b[2], b[3]);
        if (n < 0 || (socklen_t)n >= size) { errno = ENOSPC; return NULL; }
        return dst;
    } else if (af == AF_INET6) {
        const uint8_t* b = (const uint8_t*)src;
        int n = snprintf(dst, (size_t)size,
                         "%x:%x:%x:%x:%x:%x:%x:%x",
                         (b[0] << 8) | b[1], (b[2] << 8) | b[3], (b[4] << 8) | b[5], (b[6] << 8) | b[7],
                         (b[8] << 8) | b[9], (b[10] << 8) | b[11], (b[12] << 8) | b[13], (b[14] << 8) | b[15]);
        if (n < 0 || (socklen_t)n >= size) { errno = ENOSPC; return NULL; }
        return dst;
    }
    errno = EAFNOSUPPORT;
    return NULL;
}

int inet_pton(int af, const char* src, void* dst) {
    if (af == AF_INET) {
        unsigned a, b, c, d;
        char trail;
        if (sscanf(src, "%u.%u.%u.%u%c", &a, &b, &c, &d, &trail) != 4) return 0;
        if (a > 255 || b > 255 || c > 255 || d > 255) return 0;
        uint8_t* out = (uint8_t*)dst;
        out[0] = (uint8_t)a; out[1] = (uint8_t)b; out[2] = (uint8_t)c; out[3] = (uint8_t)d;
        return 1;
    }
    return 0;
}
