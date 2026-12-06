# SCRUM-120 — RoomShell DISCUSSION và host

Task S2-M3-04, nguồn brief người dùng ngày 03/12/2026. Nhánh feat/SCRUM-120-discussion-host-ui; nền main 790b152. Không redesign v11, không mở ACTIVITY/help/countdown hoặc tự thêm metadata/ACL server.

## Phạm vi triển khai

- Nối picker LIVE xuyên scope từ session.eligibility vào tạo roster và chuyển host; join/leave/close/closeAll dùng command hiện hành.
- Trạng thái gửi/pending/chưa rõ/stale, đối soát projection thay vì dùng ACK cấp quyền; host hiện hành và phục hồi role theo snapshot.
- Giữ controller/stage qua panel; mount slot Chat/HostInbox/Board với lifetime và đích cặp bất biến, cleanup khi context đổi.

Interface bàn giao M2/M5 tại [RoomShell controls](../contracts/room-shell-controls.md). Không mở tài nguyên bền hoặc thay schema/index/env; provider chat/board thật tiếp tục do domain sở hữu và phải nối closer/ACL trước khi mở.

## Kiểm chứng và bàn giao

Kết quả lệnh và ca browser được ghi trong evidence khi thực chạy. Unit/fixture không chứng minh hai browser trao đổi mic/camera, cô lập RTP, TURN hoặc chat/board thật. Cần M4 review command/projection, M5 kiểm stage, M2 nối provider. Không đánh dấu Done chỉ từ code/check local; chưa commit/push/merge/deploy trong task này.

[Evidence ngày 03/12](../test-evidence/2026-12-03-scrum-120-room-shell.md): sau rà bug, pnpm check đạt 115 file/1460 test và media smoke chạy lại đạt. Browser UI fixture đã kiểm ở lượt triển khai; ca app/backend/media thật chưa nghiệm thu ghi riêng.
