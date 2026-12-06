# SCRUM-131 — Host hỗ trợ ACTIVITY và announcement

## Mục tiêu và nguồn

Theo Jira SCRUM-131, [policy nhóm](../product/groups-media-policy.md), [proposal M4](../proposals/m4-session-groups.md) và các lifecycle đã có trên main. Chỉ host hiện hành hỗ trợ ACTIVITY mở; announcement MAIN/DISCUSSION tối đa 30 giây. Không thêm đường đọc xuyên nhóm theo role.

## Triển khai và kiểm chứng

1. Bổ sung contract bốn lệnh help enter/leave, announcement start/stop và projection v2; giữ tương thích v1. Test từ chối payload/role/scope sai trước khi nối runtime.
2. Lifecycle dùng Workspace gate và SessionTransition: chặn scope cũ ngay, cleanup ngoài gate, kiểm lại host/epoch/generation/round trước cấp đích. Retry hội tụ, không mở đích khi provider chưa xác nhận thu quyền. Phân biệt quyền đã thu với byte cleanup.
3. Nối socket, maintenance, host transfer/disconnect/revoke và deadline ACTIVITY; thông báo host vào/rời qua projection đúng scope trước khi quyền hỗ trợ mở. Announcement không khôi phục help, không sửa volume preference.
4. Kiểm unit, production socket/native media, typecheck/build và pnpm check/media smoke. Ghi rõ phần phụ thuộc SCRUM-118/119/121: chuyển thiết bị giữ lựa chọn mic, gain/ramp âm thanh và panel. Không coi guard chat/board là consumer thật.
5. Cập nhật contract, commit/push và mở PR theo template; request M3 cùng các bên dùng contract review. Không merge/deploy hoặc chuyển Done trước nghiệm thu.

## Kết quả kiểm chứng ngày 03/12/2026

Trên Windows, Node 26.13.1, pnpm 11.5.2:

- `pnpm check` đạt: harness, format, lint, typecheck, 1.396 unit test và build; cảnh báo chunk web trên 500 kB vẫn còn.
- Bộ tích hợp host-controls, activity-deadline, host-transfer và host-succession đạt 8 test với MongoDB replica set local và native mediasoup; host-controls kiểm thêm hết lượt khi host đang hỗ trợ.
- `pnpm media:smoke` đạt. Review độc lập phát hiện pending help gặp expiry; đã có test tái hiện và sửa theo ownership generation/audience. Không bầu host tạm chỉ vì host đang chờ cleanup scope.

Chưa kiểm browser, TURN, staging hoặc gain/ramp/giữ lựa chọn thiết bị qua scope. Các phần đó bàn giao theo contract cho SCRUM-118/119/121; không báo tích hợp âm thanh/UI hoàn chỉnh. Không thay schema, seed hoặc deploy dữ liệu người dùng.
