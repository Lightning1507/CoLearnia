# SCRUM-119 — âm thanh nhóm, volume và announcement

Nhánh `feat/SCRUM-119-group-audio-announcement`, nền main `02efb80` ngày 07/12/2026. User giao S2-M3-03; không commit/push/deploy khi chưa yêu cầu. Giữ GR2 và .review-artifacts.

## Nguồn và phạm vi

[Audio graph](../product/live-session.md#84-audio-graph), [policy nhóm](../product/groups-media-policy.md), [host controls](../contracts/host-controls.md), [consumer ACTIVITY](../contracts/activity-media-client.md). SCRUM-117/118 và action announcement server đã có trên main. Tiếp tục cùng CallController/AudioGraph; không mở thêm quyền, không dùng gain=0 cách ly, không đổi recording hoặc UI tổ chức ACTIVITY SCRUM-121.

Đầu ra: playback các nguồn được phép MAIN/DISCUSSION/ACTIVITY; master/bus/người nói, preference local theo user/Workspace/participant (không Producer); announcement factor hữu hạn và autoplay recovery dùng entry thật. Chỉ thông báo của host hướng dẫn MAIN mới duck discussionBus; không duck host hoặc screen, không tự bật mic/rời help.

## Mốc và kiểm

1. Gain và preference có giới hạn trong graph hiện hành, giữ limiter/headroom và silent decoder primer; không loop mic local.
2. Ghép snapshot/projection vào routing/announcement, deadline và cleanup đúng scope/generation; commands dùng cùng gate/retry.
3. RoomShell volume/announcement UI và accessible loading/error/unknown; regression đổi Producer/scope/host, timeout/revoke, mute và autoplay.
4. Checks, browser/audio thật phù hợp và evidence; phân biệt synthetic audio/native/fixture với nghe mic người thật, TURN/hai mạng và gate năm người. Không tự báo gate đạt.

## Bàn giao working tree

Đã nối routing/gain/preference/announcement và control vào entry thật; cùng graph và command gate. Browser tìm ra race token hold trước notification đồng bộ, đã sửa và có regression. Xem [contract](../contracts/group-audio-client.md) và [evidence](../test-evidence/2026-12-07-scrum-119-group-audio.md) để biết lệnh/kết quả và ca chưa chạy. Chưa commit/push/review/merge/deploy; chưa coi Done hoặc nghiệm thu năm người/TURN.
