# S2-M2-02 · Evidence gửi attachment qua TEXT

Ngày 30/11/2026 theo Asia/Bangkok. Bản source là commit chứa tài liệu này trên nền `b8a258b` đã nhận PR #167. Các ca chạy cục bộ trên Windows, Node/pnpm theo lockfile, MongoDB `8.0.16` replica set Docker trên loopback. Chưa deploy image từ nhánh này.

## Ca kiểm

- `pnpm exec vitest run --config vitest.database.config.ts apps/server/test/attachment-upload.integration.ts apps/server/test/text-send-ledger.integration.ts` dùng MongoDB test riêng, HTTP/auth/CSRF, Socket.IO, shared gate và ledger thật. Adapter kho mặc định là fixture. Upload PNG và TXT rồi gửi cùng tin, đối chiếu READY/binding, ACK, history, event và retry cùng `clientMessageId`. Bỏ qua ACK lần đầu ở test client rồi gửi lại nguyên intent. Đổi thứ tự ID bị từ chối. Hai lượt tranh một file chỉ có một tin thành công. Một file sai trong batch làm rollback cả file đã cập nhật trước đó, message và commit sequence. Scope sai và stamp đổi bị từ chối.
- `pnpm exec vitest run TextTimeline.attachments.test.ts text-messaging.test.ts text-api.test.ts text-intent.test.ts` kiểm UI trong jsdom với adapter giả. Tệp còn pending không gửi được, kiểm tra lại dùng cùng `uploadId`, retry ACK chưa rõ giữ đúng text, `clientMessageId` và `fileId`, tên tệp xuất hiện sau receipt thành công.

## Nghiệm thu còn mở

- Ca opt-in dùng `COLEARNIA_UPLOAD_TEST_BUCKET` chưa chạy vì môi trường chưa có bucket test và cấu hình privacy/R2. [Cấu hình và preflight S2-M2-01](../runbooks/staging-configuration.md#upload-tệp-đính-kèm-s2-m2-01).
- Trên build đã xác minh SHA/image, bật upload bằng preflight hiện có trong môi trường test. Dùng hai tài khoản hợp lệ và browser thật vào cùng TEXT, thử gửi PNG và TXT, quan sát progress, receipt, tin lịch sử và tên tệp từ tài khoản thứ hai. Chặn phản hồi upload hoặc gửi sau commit để thử đối soát cùng ID. Thử file quá giới hạn, rớt mạng, chuyển kênh khi pending và thu quyền sau upload. Đối chiếu số tin, trạng thái/binding và byte còn được giữ qua DB/kho test. Ghi browser, OS, mạng, thời gian/múi giờ, SHA/image, kết quả và ca thiếu. Che cookie, token và nội dung riêng tư trong bằng chứng.
- [Contract bàn giao](../contracts/text-messaging.md#đính-kèm-tệp-vào-tin-gốc-text-s2-m2-02) giữ `fileId` READY và binding MESSAGE cho consumer tải xuống S2-M2-03. Dọn tệp chưa bind dùng sweeper/preflight hiện hành. Ca browser với DB và R2 thật vẫn là điều kiện nghiệm thu.

## Cập nhật sau review M1 · SCRUM-107

Source được M1 review là `69ac6429822bf40f8b7cb59d32af1f76d4cbe25c`. Delta từ `1dc549b` đến SHA này không thay đổi phần bind, upload, TEXT service hay composer. PR #173 đang mở ở trạng thái ready for review. Chưa có image/backend test đã nghiệm thu browser cho SHA này. [Review M1](https://github.com/Lightning1507/CoLearnia/pull/173#issuecomment-7284691672).

- Tác giả chạy lại trên Windows, Node `26.13.1`, pnpm `11.5.2`. Bốn suite unit ở trên đạt 16/16 ca, gồm jsdom với adapter giả.
- Hai suite `attachment-upload` và `text-send-ledger` đạt 20 ca, skip một ca R2 thật. MongoDB `8.0.16` replica set và database test riêng, HTTP/auth/CSRF, Socket.IO và ledger thật. Kho dùng fixture có fault injection. Chưa đối chiếu object trên R2 hoặc chạy các ca browser trong bảng dưới.

**Blocker môi trường.** Máy kiểm tra chưa có bucket Cloudflare R2 test private được chỉ định qua `COLEARNIA_UPLOAD_TEST_BUCKET`. Cấu hình R2 tương ứng chưa có trong môi trường chạy. M2 thực hiện các ca và đối chiếu DB/kho. M4 phối hợp với người vận hành có quyền R2 để cấp bucket riêng và cấu hình test, rồi xác nhận build tích hợp. M1 kiểm lại evidence trước approve.

Trên môi trường test cần xác nhận admission TEXT qua `MESSAGING_BUDGET_JSON`, `TEXT_SYNC_LIMITS_JSON`, `TEXT_SEND_RECOVERY_JSON`, cùng `ATTACHMENT_UPLOAD_ENABLED` và `ATTACHMENT_UPLOAD_BUDGET_JSON`. Các biến kho gồm `R2_ACCOUNT_ID`, `R2_BUCKET`, `R2_ACCESS_KEY_ID`, `R2_SECRET_ACCESS_KEY`, `R2_PRIVACY_API_TOKEN`, `R2_TIMEOUT_MS`. Cần ghi kết quả `pnpm file:preflight` và `/health/uploads` nội bộ của build test. Các bước admission và preflight này chưa chạy với R2 thật trong lượt review.

| Ca nghiệm thu browser trên backend, MongoDB và R2 test thật                   | Trạng thái |
| ----------------------------------------------------------------------------- | ---------- |
| Hai tài khoản cùng TEXT, gửi PNG và TXT, thử đủ bốn tệp rồi reload/history    | Chưa chạy  |
| Mất phản hồi PUT sau khi upload được xử lý, kiểm tra lại bằng cùng `uploadId` | Chưa chạy  |
| Mất phản hồi gửi sau commit, thử lại cùng intent và đối chiếu tin/binding     | Chưa chạy  |
| Chuyển kênh khi panel còn được giữ và khi panel bị unmount trong lúc pending  | Chưa chạy  |
| Thu quyền trước gửi, hết hạn, tệp hỏng/quá giới hạn hoặc rớt mạng             | Chưa chạy  |
