# SCRUM-121 — RoomShell ACTIVITY

Nền main `b4bb9dc`, nhánh `feat/SCRUM-121-activity-room-controls`. Brief S2-M3-05 do user giao; giữ các file untracked có sẵn, không commit/push/deploy.

Nguồn: [group modes](../product/group-modes.md), [draft](../contracts/activity-draft.md), [lifecycle](../contracts/activity-lifecycle.md), [deadline](../contracts/activity-deadline.md), [host controls](../contracts/host-controls.md), [media consumer](../contracts/activity-media-client.md), [chat](../contracts/meeting-chat-history.md). Dùng cùng controller/command gate/eligibility/clock và slot Host; không xây backend chat/board, không host move, không kết thúc ACTIVITY thủ công.

1. Draft read/save vào runtime command hiện có, fence host/context/version, giữ requestId khi unknown; stale cần đọc và lưu lại, không tự start.
2. Editor random preview do server, manual edit, duration 1–120 phút, roster khác hiện diện; start cần bản đã lưu và còn hợp lệ.
3. Countdown đọc clock monotonic của projection, UI mọi scope/host MAIN; self-return/rejoin đúng nhóm, help A→B, thông báo trạng thái start/hủy và announcement dùng nguồn hiện hành.
4. Entry thật RoomShell + slot chat/board hiện có, regressions race/revoke/reconnect/deadline và browser hành trình thật; checks/evidence ghi giới hạn.

Đã nối entry/editor/shared clock/help và regression. Browser phát hiện thêm admission busy tại delivery proof; sửa bounded retry dưới cùng authority, giữ budget, có unit và Mongo/native fault regression. Kết quả và gate chưa nghiệm thu: [evidence local](../test-evidence/2026-12-07-scrum-121-activity-room.md). Không coi implementation hoặc native mock là Done sản phẩm.
