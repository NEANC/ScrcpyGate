// One complete RGB24 frame in, one BE32 length + Annex B access unit out.
// Build: cc -O3 -Wall -I/usr/local/include/rockchip framebus-mpp.c -L/usr/local/lib -lrockchip_mpp -o framebus-mpp
#include <arpa/inet.h>
#include <errno.h>
#include <stdio.h>
#include <stdlib.h>
#include <unistd.h>
#include <rk_mpi.h>
#include <rk_venc_cfg.h>

static int number(const char *s, int low, int high)
{
    char *end;
    long n = strtol(s, &end, 10);
    return *end || n < low || n > high ? 0 : (int)n;
}

// Short pipe reads need not coincide with scanline or frame boundaries.
static int read_frame(unsigned char *dst, int bytes, int stride, int height)
{
    if (stride == bytes) {
        bytes *= height;
        height = 1;
    }
    for (int y = 0; y < height; y++, dst += stride) {
        int off = 0;
        while (off < bytes) {
            ssize_t n = read(STDIN_FILENO, dst + off, bytes - off);
            if (n < 0 && errno == EINTR) continue;
            if (n == 0 && !off && !y) return 0;
            if (n <= 0) return -1;
            off += n;
        }
    }
    return 1;
}

#define CHECK(expr) do { int rc_ = (expr); if (rc_) { \
    fprintf(stderr, "framebus-mpp: %s failed (%d)\n", #expr, rc_); \
    goto cleanup; } } while (0)
#define SET(key, value) CHECK(mpp_enc_cfg_set_s32(cfg, key, value))

int main(int argc, char **argv)
{
    int width, height, fps, bitrate;
    if (argc != 5 || !(width = number(argv[1], 64, 4096)) || width % 2 ||
        !(height = number(argv[2], 64, 4096)) || height % 2 ||
        !(fps = number(argv[3], 1, 120)) || !(bitrate = number(argv[4], 10000, 100000000))) {
        fprintf(stderr, "usage: framebus-mpp WIDTH HEIGHT FPS BITRATE\n");
        return 2;
    }
    int status = 1;
    int stride = ((width + 15) & ~15) * 3;
    int rows = (height + 15) & ~15;
    MppFrameFormat format = MPP_FMT_RGB888;
    MppCtx ctx = NULL;
    MppApi *api = NULL;
    MppEncCfg cfg = NULL;
    MppBufferGroup group = NULL;
    MppBuffer buffer = NULL;
    MppFrame frame = NULL;
    MppPacket packet = NULL;
    MppEncHeaderMode headers = MPP_ENC_HEADER_MODE_EACH_IDR;
    RK_S64 timeout = 2000;

    CHECK(mpp_create(&ctx, &api));
    CHECK(api->control(ctx, MPP_SET_OUTPUT_TIMEOUT, &timeout));
    CHECK(mpp_init(ctx, MPP_CTX_ENC, MPP_VIDEO_CodingAVC));
    CHECK(mpp_enc_cfg_init(&cfg));
    CHECK(api->control(ctx, MPP_ENC_GET_CFG, cfg));
    SET("prep:width", width);
    SET("prep:height", height);
    SET("prep:hor_stride", stride);
    SET("prep:ver_stride", rows);
    SET("prep:format", format);
    SET("rc:mode", MPP_ENC_RC_MODE_CBR);
    SET("rc:bps_target", bitrate);
    SET("rc:bps_max", bitrate + bitrate / 16);
    SET("rc:bps_min", bitrate - bitrate / 16);
    SET("rc:fps_in_flex", 0);
    SET("rc:fps_in_num", fps);
    SET("rc:fps_in_denom", 1);
    SET("rc:fps_out_flex", 0);
    SET("rc:fps_out_num", fps);
    SET("rc:fps_out_denom", 1);
    SET("rc:gop", fps);
    SET("rc:drop_mode", MPP_ENC_RC_DROP_FRM_DISABLED);
    SET("h264:profile", 66);
    SET("h264:cabac_en", 0);
    SET("h264:trans8x8", 0);
    CHECK(api->control(ctx, MPP_ENC_SET_CFG, cfg));
    CHECK(api->control(ctx, MPP_ENC_SET_HEADER_MODE, &headers));
    CHECK(mpp_buffer_group_get_internal(&group, MPP_BUFFER_TYPE_DRM | MPP_BUFFER_FLAGS_CACHABLE));
    CHECK(mpp_buffer_get(group, &buffer, stride * rows));
    unsigned char *dst = mpp_buffer_get_ptr(buffer);
    CHECK(!dst);
    CHECK(mpp_frame_init(&frame));
    mpp_frame_set_width(frame, width);
    mpp_frame_set_height(frame, height);
    mpp_frame_set_hor_stride(frame, stride);
    mpp_frame_set_ver_stride(frame, rows);
    mpp_frame_set_fmt(frame, format);
    mpp_frame_set_buffer(frame, buffer);

    for (RK_S64 pts = 0; ; pts++) {
        CHECK(mpp_buffer_sync_begin(buffer));
        int got = read_frame(dst, width * 3, stride, height);
        CHECK(mpp_buffer_sync_end(buffer));
        if (!got) break;
        CHECK(got < 0);
        mpp_frame_set_pts(frame, pts);
        CHECK(api->encode_put_frame(ctx, frame));
        CHECK(api->encode_get_packet(ctx, &packet));
        CHECK(!packet);
        size_t n = mpp_packet_get_length(packet);
        CHECK(!n || n > UINT32_MAX);
        uint32_t length = htonl(n);
        CHECK(fwrite(&length, sizeof length, 1, stdout) != 1 ||
              fwrite(mpp_packet_get_pos(packet), 1, n, stdout) != n ||
              fflush(stdout));
        mpp_packet_deinit(&packet);
    }
    status = 0;
cleanup:
    if (packet) mpp_packet_deinit(&packet);
    if (ctx) mpp_destroy(ctx);
    if (frame) mpp_frame_deinit(&frame);
    if (buffer) mpp_buffer_put(buffer);
    if (group) mpp_buffer_group_put(group);
    if (cfg) mpp_enc_cfg_deinit(cfg);
    return status;
}
