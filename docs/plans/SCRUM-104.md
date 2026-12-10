# SCRUM-104 — Giao diện DM

## Nguồn và hướng triển khai

Theo description SCRUM-104 được cung cấp ngày 08/12/2026, product messaging, contract DIRECT của SCRUM-112 và API thành viên SCRUM-102. Backend DIRECT đã mount; không tạo thêm service hoặc thay ACL. Dùng nhánh riêng từ main, tái sử dụng shell, timeline/composer và upload/download của M2.

## Các bước

1. Adapter REST/Socket.IO DIRECT validate scope, ACK và event, không dùng channel authority. Controller subscribe trước snapshot, buffer hữu hạn, catch-up theo commitSeq sau ACK, phân trang và dedupe; abort/late ACK phải unsubscribe.
2. List/picker phân trang theo Workspace/user, mở route DM bằng conversationId, xác minh route qua danh sách được phép. Không gửi draft sang người khác; cache chỉ trong bộ nhớ, dọn theo scope/phiên và revoke.
3. Timeline dùng clientMessageId cố định cho retry/mất ACK, nối upload/file DIRECT hiện hành; composer hỗ trợ chỉ ảnh/file theo schema DIRECT. Đổi route không tác động call controller.
4. Test thành công/từ chối, event qua snapshot, reconnect, mất ACK, abort, đổi user/Workspace và recipient membership. Kiểm desktop/mobile/light/dark/keyboard, hai client thật và tải file trên môi trường test riêng khi khả dụng; không seed/reset DB người dùng.
5. Chạy pnpm check và kiểm gần thay đổi, ghi evidence/giới hạn, commit/push và mở PR theo template. Reviewer M2; không merge/deploy, Jira chỉ cập nhật khi kết nối đúng site được cấp lại.
