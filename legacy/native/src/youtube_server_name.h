#pragma once

#include <string>

// DNS names are case-insensitive (RFC 6066 section 3). Keep the original
// authority for DNS, HTTP and connection pooling. Only change the TLS spelling.
inline std::string YouTubeServerName(const std::string& host) {
    std::string name = host;
    for (char& ch : name) {
        if (ch >= 'a' && ch <= 'z') ch = static_cast<char>(ch - 'a' + 'A');
    }
    if (name == "YOUTUBEI.GOOGLEAPIS.COM" || name == "YT3.GOOGLEUSERCONTENT.COM") return name;
    const char* const domains[] = {"YOUTUBE.COM", "GOOGLEVIDEO.COM", "YTIMG.COM", "GGPHT.COM"};
    for (const char* domain : domains) {
        const size_t length = std::char_traits<char>::length(domain);
        if (name == domain) return name;
        if (name.size() <= length + 1) continue;
        const size_t start = name.size() - length;
        if (name[start - 1] == '.' && name.compare(start, length, domain) == 0) return name;
    }
    return host;
}
