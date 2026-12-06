# SCRUM-118 — media ACTIVITY/help

S2-M3-02 theo brief người dùng ngày 06/12/2026. Nền main 06bcaad; nhánh feat/SCRUM-118-activity-help-media. Không tạo registry/Router/transport owner mới; không triển khai UI tổ chức ACTIVITY/help/countdown của SCRUM-121 hoặc gain/announcement của SCRUM-119.

## Nguồn và quyết định

[ACTIVITY lifecycle](../contracts/activity-lifecycle.md), [deadline](../contracts/activity-deadline.md), [host controls](../contracts/host-controls.md), [policy nhóm](../product/groups-media-policy.md), [DISCUSSION media](../contracts/discussion-lifecycle.md), [host transfer](../contracts/host-transfer.md), [host succession](../contracts/host-succession.md). Provider server đã mount; code/fixture không thay nghiệm thu browser/RTP/TURN.

Help chủ động giữ lựa chọn mic theo ACK preserve và projection đích còn hợp lệ; không tự bật mic đã tắt hoặc capture mới. Expiry/revoke/disconnect/đổi host không hồi mic. Về MAIN dùng policy camera đã bật tiếp tục bằng capture đang có, mic tắt; không cấp MAIN từ timer client. Cùng controller và graph hiện hành nhận nguồn từ snapshot server đã lọc.

## Các mốc triển khai

1. Interface command ACTIVITY/help dùng chung intent gate; nối lifecycle giữ/thu thiết bị vào composition thật cho consumer RoomShell.
2. Fence deadline và binding; proof/ICE refresh; chống callback/cleanup cũ; share lease độc lập qua scope.
3. Regression/fake clock, production integration/native và bằng chứng hành vi phù hợp. Ghi riêng phần chưa kiểm browser/hai mạng/TURN/năm người, không giả gate đạt.

Giữ GR2 và .review-artifacts; không reset/seed/migrate DB người dùng, không commit/push/deploy khi chưa được yêu cầu. Kết quả thực chạy và interface bàn giao sẽ cập nhật cùng task.

## Kết quả triển khai

Đã nối facade `resources.activity` và transition adapter vào `initializeMainMedia`, dùng chung command gate/controller/registry. Có deadline fence, mic continuation help chủ động, camera về MAIN và cleanup theo binding/attempt. Ca production promotion phát hiện fanout admission lỗi gây ngắt nhóm khác; sửa bounded retry metadata và discard media packet lỗi thời, giữ deny auth/access.

[Contract bàn giao](../contracts/activity-media-client.md), [evidence](../test-evidence/2026-12-06-scrum-118-activity-media.md). Runtime 254 test và integration 20 ca đạt; check toàn repo còn một lỗi installer Windows, không bypass. Browser/RTP/TURN/năm người, review M4/M5, checks xanh, merge và nghiệm thu vẫn còn, chưa chuyển Done.
