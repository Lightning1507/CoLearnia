# SCRUM-126 — Host tạm và hoàn quyền

## Mục tiêu và nguồn

Triển khai [SCRUM-126](https://faker1652005.atlassian.net/browse/SCRUM-126) theo [vòng đời host](../product/live-session.md), nối vào MAIN registry/disconnect/resume/join hiện hành. UI chọn host và lifecycle help/announcement được bàn giao qua projection/cleanup, không mở thêm command phía client.

## Hướng triển khai

Tái sử dụng lifecycle chuyển host của SCRUM-125: cùng Workspace gate, cleanup HOST_ROLE/PARTICIPANT_SCOPE, metadata CAS/read-back và projection. Thao tác nội bộ chọn target từ authority hiện hành; không gọi command chuyển host bằng danh tính client giả. Không tạo registry hoặc chính sách quyền thứ hai.

Đích hoàn quyền giữ identity đăng nhập và membership gốc qua chuỗi host tạm. Official transfer thành công đổi đích; revoke/auth expiry xóa đích. Disconnect thu quyền ngay, reconnect grace chỉ giữ ownership. Không có người hợp lệ thì chưa cấp host; hết ownership grace và không còn người thì dùng end lifecycle hiện có.

## Các bước và kiểm chứng

1. Thêm regression registry cho bầu ngay, chuỗi A→B→C→A, reconnect/rejoin, revoke, official transfer và cleanup pending. Chạy để xác nhận lỗi trước khi triển khai.
2. Mở rộng host transfer bằng entry nội bộ cho election/restore; target đang nhóm về MAIN, cleanup scope trước grant. Giữ retry/CAS, không tác động generation mới hoặc member khác.
3. Nối disconnect/control expiry, resume/join và sweep; thu quyền cũ trước await, refresh authority khi chọn và commit. Serialize với transfer/end và đối soát write chưa rõ.
4. Kiểm runtime/socket/MongoDB và media thật phù hợp; kiểm ca không có ứng viên, race disconnect/reconnect/revoke/end, adapter chậm/lỗi và callback cũ.
5. Cập nhật contract, chỉ dẫn grace và bàn giao consumer. Chạy `pnpm check`, `pnpm media:smoke`, integration rồi commit/push và gửi review. Không chuyển Done trước review/merge.
