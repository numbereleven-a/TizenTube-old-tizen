#include <cassert>

#include "../native/src/youtube_server_name.h"

int main() {
    const std::string host = "www.youtube.com";
    assert(YouTubeServerName(host) == "WWW.YOUTUBE.COM");
    assert(host == "www.youtube.com");
    assert(YouTubeServerName("YouTube.com") == "YOUTUBE.COM");
    assert(YouTubeServerName("youtubei.googleapis.com") == "YOUTUBEI.GOOGLEAPIS.COM");
    assert(YouTubeServerName("i.ytimg.com") == "I.YTIMG.COM");
    assert(YouTubeServerName("yt3.ggpht.com") == "YT3.GGPHT.COM");
    assert(YouTubeServerName("yt3.googleusercontent.com") == "YT3.GOOGLEUSERCONTENT.COM");
    assert(YouTubeServerName("rr1---sn-test.googlevideo.com") == "RR1---SN-TEST.GOOGLEVIDEO.COM");
    for (const char* other : {"", "127.0.0.1", "notyoutube.com", "youtube.com.example.org",
                              "accounts.google.com", "other.googleapis.com", "VideoOtherGoogleVideo.com"}) {
        assert(YouTubeServerName(other) == other);
    }
}
