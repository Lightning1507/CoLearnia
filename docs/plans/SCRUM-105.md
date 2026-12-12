# SCRUM-105 — Giao diện thread TEXT

## Hướng triển khai

Theo Jira SCRUM-105, product messaging và backend SCRUM-113 trên main. Panel chỉ mở từ tin gốc TEXT, giữ tin gốc trên đầu, history/reply độc lập với timeline chính. Dùng lại TextTimeline, attachment API và bộ đồng bộ TEXT; không mở thread cho DIRECT/cuộc họp hoặc tạo backend mới.

## Các bước và kiểm tra

1. Mở rộng adapter/synchronizer với rootMessageId tùy chọn, kiểm scope trên ACK/history/event/receipt. Test root khác, reply trùng, snapshot/reconnect và late ACK/abort; giữ test root TEXT hiện hành.
2. Đồng bộ số trả lời bằng snapshot count có revision và event tuyệt đối, không cộng theo số event. Test event trùng/đảo thứ tự, snapshot chậm và reconnect mất event.
3. Thêm thao tác mở panel, tin gốc, đóng/đổi root, history cursor riêng và composer dùng clientMessageId cũ khi retry. Panel sở hữu memory riêng; unmount hủy upload/send và bỏ draft khi đổi root/kênh/user/quyền. Không tác động call controller.
4. Browser hai context dùng backend Mongo/socket thật: hai chiều, phân trang reply riêng, count/reconnect, draft isolation và thu PRIVATE. File qua provider upload/download hiện hành; storage test và kho staging được ghi rõ theo bằng chứng thực có.
5. Chạy kiểm gần thay đổi, DB integration thread, browser responsive/light/dark và pnpm check. Commit/push, mở PR vào main, chỉ mời M2 WANNAREST; chưa merge/deploy.

## Giới hạn nghiệm thu

Không seed/reset DB người dùng, không tự cấp cấu hình kho private staging. Backend/file provider thật và ca đã chạy phải phân biệt với test storage. G09/MS2 chỉ kết luận theo bằng chứng tích hợp đầy đủ; PR merge không thay nghiệm thu kho staging.
