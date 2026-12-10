# Giao diện thread TEXT — SCRUM-105

## Luồng và phạm vi

Trong kênh TEXT, mỗi tin gốc có nút **Trả lời trong thread** hoặc số trả lời hiện tại. Panel hiển thị tin gốc, các reply và composer riêng. Desktop chia vùng nội dung, mobile dùng panel phủ vùng kênh; Escape hoặc nút Đóng trả focus về nút mở. DIRECT và chat cuộc họp không có thao tác thread; reply không mở thread lồng.

`TextChannel` tái sử dụng `TextTimeline`, connection/synchronizer và attachment API hiện hành cho cả root và panel. Thread có controller, socket và memory riêng theo root. Đổi root/kênh/user hoặc thu quyền unmount panel, hủy send/upload/download và bỏ draft/outbox cũ; không ghi nội dung vào localStorage. Call controller không thay đổi.

## Contract dùng lại từ SCRUM-113

| Thao tác       | API/event                                                                                                              |
| -------------- | ---------------------------------------------------------------------------------------------------------------------- |
| Đọc reply      | `GET /api/v1/channels/:channelId/messages/:rootMessageId/replies` với query history/snapshot/catch-up hiện hành        |
| Gửi reply      | `POST /api/v1/channels/:channelId/messages`, body gồm `rootMessageId`, `clientMessageId`, text và attachmentIds khi có |
| Đăng ký        | `conversation.subscribe` với channelId/rootMessageId; root chính dùng null                                             |
| Nhận reply     | `message.created`, kiểm subscriptionId/channel/conversation/root                                                       |
| Count realtime | `thread.reply-count.updated`, giá trị tuyệt đối cùng revision                                                          |
| Bù count       | `POST /api/v1/channels/:channelId/thread-reply-counts`, mỗi batch tối đa 50 rootMessageIds                             |
| Tệp            | Upload/status/content qua endpoint kênh và ACL M2 hiện hành                                                            |

HTTP dùng cookie, no-store, CSRF cho POST; schema và scope được kiểm ở adapter/controller. Server tiếp tục quyết định quyền kênh, root hợp lệ, attachment scope và dedupe; UI không tự tạo quyền hoặc backend mới. TEXT vẫn yêu cầu text hợp lệ theo shared schema khi gửi kèm tệp.

## Đồng bộ, retry và giới hạn

Subscribe trước snapshot, buffer hữu hạn, cursor/checkpoint riêng cho từng root và catch-up sau reconnect. Giới hạn giữ theo TEXT: 500 message, 2 MB projection/buffer, 128 event, tối đa 64 trang/lượt và budget 12 giây. Reply history không nhập vào timeline chính hoặc tìm kiếm root của kênh.

Count được áp dụng theo revision, không cộng một vào mỗi event. Snapshot count được bù ở nền sau đồng bộ hoặc tải lịch sử cũ; event mới hơn thắng snapshot cũ. Count bận/lỗi mạng tạm không chặn timeline live hoặc xóa dữ liệu sẵn có: có một lượt đọc tại một thời điểm và tối đa ba retry nền 1/2,5/5 giây, hủy khi scope kết thúc. Lỗi AUTH_REQUIRED/FORBIDDEN/NOT_FOUND vẫn thu nội dung ngay. Cache count giữ các root đã tải và một cửa sổ metadata của root chưa tải, tối đa số message cộng số event; khi đầy loại metadata của root chưa tải. Overflow projection từ receipt hoặc event đều kích hoạt snapshot mới, không để composer gửi thành công rồi kẹt ở trạng thái chờ.

Receipt gửi được gộp vào projection hiện hành, không tạo lại subscription cho mỗi tin. Nếu kết quả gửi chưa rõ, người dùng thử lại cùng clientMessageId/payload/root; receipt khác root không xác nhận outbox. Response đến sau unmount/revoke không khôi phục dữ liệu. HTTP read snapshot/history/count gặp SERVER_BUSY có tối đa ba retry 100/250/500 ms trong deadline chung, hủy được theo scope; không tự retry POST gửi tin.

## Kiểm tra

`pnpm exec vitest run apps/web/src/features/text apps/web/src/features/direct` kiểm controller/adapter/composer và hồi quy DIRECT. `pnpm exec vitest run --config vitest.browser-thread.config.ts` kiểm hai browser context với MongoDB replica set và Chromium cài sẵn, qua proxy chặn health. Có thể đặt `COLEARNIA_BROWSER_EXECUTABLE` trỏ đến Edge/Chrome đã cài.

Fixture sở hữu DB ngẫu nhiên và scratch riêng, không seed/reset DB người dùng. File đi qua provider upload/bind/download thật nhưng storage browser fixture ở bộ nhớ, không thay bằng chứng Nginx/R2 staging. Kết quả và giới hạn tại [bằng chứng SCRUM-105](../test-evidence/2026-12-10-scrum-105-text-thread-ui.md).
