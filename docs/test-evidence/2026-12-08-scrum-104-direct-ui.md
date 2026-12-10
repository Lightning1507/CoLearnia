# SCRUM-104 — Kiểm giao diện DIRECT

## Môi trường và phạm vi

Ngày 08/12/2026, Windows, Node theo pin repo, pnpm 11.5.2, MongoDB replica set rs0 local và Microsoft Edge headless. Nền main `693c17a`; entry thật AuthBoundary → Workspace → DIRECT. Fixture dùng API/service M1/M2, Socket.IO, ledger và DB test riêng; không dùng mock thành viên/tin nhắn trong giao diện sản phẩm.

## Đã kiểm

- Hai browser context có cookie riêng chọn người từ picker, mở cùng cặp DIRECT, gửi và nhận text hai chiều. Đóng/mở lại giữ đúng conversationId và lịch sử; bản nháp cũ không tự xuất hiện trong lần mở mới. Không có nội dung DM trong localStorage.
- Admin/người thứ ba bị HTTP 404 khi gọi history của cặp khác. Thu membership qua service M1 làm nội dung/composer biến mất; restore membership trong DB test để kiểm cả hai hợp lệ thì đọc lại lịch sử còn lưu. Phần restore không thay nghiệm thu flow invitation của M1.
- Desktop 1280 px và mobile 390 px, light/dark không tràn ngang; đã mở ảnh chụp thực để kiểm bố cục, màu chữ và composer. Ảnh kiểm local nằm trong test-results đã gitignore.
- Unit kiểm buffer trong snapshot, checkpoint/catch-up, revoke trước ACK, late ACK sau stop, từ chối scope khác; receipt gửi không reset subscription. Composer kiểm DM chỉ tệp, mất ACK giữ ID, endpoint download đúng DM. TEXT vẫn dùng validation hiện hành.
- Bộ DB integration `direct-conversation` và `attachment-upload`: 21 test đạt, 1 ca skip theo điều kiện sẵn có. Storage của fixture có phần giả lập; không suy ra kho private staging đã được nghiệm thu.

## Giới hạn

Browser gate dùng backend DIRECT thật và storage test trong bộ nhớ cho tệp; chưa có bằng chứng browser upload/download với kho private staging. Cần M2 xác nhận cấu hình, validator/index và G09 trên build tích hợp trước kết luận MS2 đầy đủ. Không deploy, seed/reset DB người dùng hoặc đóng task Jira thay người phụ trách.

Lượt đầu browser/worker gặp thiếu bộ nhớ và timeout khởi động. Chạy một Chromium process với hai browser context độc lập, Vitest một worker khi cần; không giảm assertion hoặc tăng timeout nghiệp vụ để làm xanh.

## Bổ sung theo review ngày 09/12/2026

Đường capability chuyển sang API có auth; không mở `/health` trên Nginx. Unit tái hiện client cũ nhận 404 rồi kiểm đường API mới; runtime kiểm capability đóng trước preflight, khi DIRECT preflight thất bại hoặc hội thoại chưa ready. DB integration kiểm GET không cookie bị 401, ready true/false, đồng thời giữ các ca ACL người thứ ba và thu membership trên thao tác tệp.

Browser chạy Vite proxy với middleware mô phỏng ranh giới staging: `/health/uploads` trả 404, `/api` và socket chuyển tiếp tới backend thật. Với provider tệp bật, input đính kèm mở; chọn tệp qua DOM chạy XHR PUT đến DIRECT, backend spool/hash và ghi storage test; tin gửi kèm tệp xuất hiện ở browser nhận. Đây là phép kiểm hành vi proxy tương đương, không phải chạy Nginx hoặc R2 thật.
