#ifndef COMPAT_NETINET_UDP_H
#define COMPAT_NETINET_UDP_H
#include <stdint.h>
struct udphdr {
  uint16_t uh_sport;
  uint16_t uh_dport;
  uint16_t uh_ulen;
  uint16_t uh_sum;
};
#endif
