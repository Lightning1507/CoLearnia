# S2-M2-02 · Evidence gửi attachment qua TEXT

Ngày 30/11/2026 theo Asia/Bangkok. Bản source là commit chứa tài liệu này trên nền `b8a258b` đã nhận PR #167. Các ca chạy cục bộ trên Windows, Node/pnpm theo lockfile, MongoDB `8.0.16` replica set Docker trên loopback. Chưa deploy image từ nhánh này.

## Ca kiểm

- `pnpm exec vitest run --config vitest.database.config.ts apps/server/test/attachment-upload.integration.ts apps/server/test/text-send-ledger.integration.ts` dùng MongoDB test riêng, HTTP/auth/CSRF, Socket.IO, shared gate và ledger thật. Adapter kho mặc định là fixture. Upload PNG và TXT rồi gửi cùng tin, đối chiếu READY/binding, ACK, history, event và retry cùng `clientMessageId`. Bỏ qua ACK lần đầu ở test client rồi gửi lại nguyên intent. Đổi thứ tự ID bị từ chối. Hai lượt tranh một file chỉ có một tin thành công. Một file sai trong batch làm rollback cả file đã cập nhật trước đó, message và commit sequence. Scope sai và stamp đổi bị từ chối.
- `pnpm exec vitest run TextTimeline.attachments.test.ts text-messaging.test.ts text-api.test.ts text-intent.test.ts` kiểm UI trong jsdom với adapter giả. Tệp còn pending không gửi được, kiểm tra lại dùng cùng `uploadId`, retry ACK chưa rõ giữ đúng text, `clientMessageId` và `fileId`, tên tệp xuất hiện sau receipt thành công.

## Nghiệm thu còn mở

- Ca opt-in dùng `COLEARNIA_UPLOAD_TEST_BUCKET` chưa chạy vì môi trường chưa có bucket test và cấu hình privacy/R2. [Cấu hình và preflight S2-M2-01](../runbooks/staging-configuration.md#upload-tệp-đính-kèm-s2-m2-01).
- Trên build đã xác minh SHA/image, bật upload bằng preflight hiện có trong môi trường test. Dùng hai tài khoản hợp lệ và browser thật vào cùng TEXT, thử gửi PNG và TXT, quan sát progress, receipt, tin lịch sử và tên tệp từ tài khoản thứ hai. Chặn phản hồi upload hoặc gửi sau commit để thử đối soát cùng ID. Thử file quá giới hạn, rớt mạng, chuyển kênh khi pending và thu quyền sau upload. Đối chiếu số tin, trạng thái/binding và byte còn được giữ qua DB/kho test. Ghi browser, OS, mạng, thời gian/múi giờ, SHA/image, kết quả và ca thiếu. Che cookie, token và nội dung riêng tư trong bằng chứng.
- [Contract bàn giao](../contracts/text-messaging.md#đính-kèm-tệp-vào-tin-gốc-text-s2-m2-02) giữ `fileId` READY và binding MESSAGE cho consumer tải xuống S2-M2-03. Dọn tệp chưa bind dùng sweeper/preflight hiện hành. Ca browser với DB và R2 thật vẫn là điều kiện nghiệm thu.
