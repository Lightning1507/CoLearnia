# CAP-01/02 — bàn giao khi tạm dừng

> Đã tiếp tục theo yêu cầu ngày 21/12/2026. Trạng thái mới nhất ở
> [evidence local](../test-evidence/2026-12-21-capacity-local.md) và
> [runbook](../runbooks/capacity-local.md). Nội dung dưới đây là bản ghi lịch sử
> lúc tạm dừng; lỗi import web/typecheck đã được xử lý, không dùng trạng thái cũ
> để thay kết quả kiểm mới.

Người dùng yêu cầu tạm dừng ngày 2026-12-20 (UTC), tiếp tục ngày mai.
Không tiếp tục triển khai hoặc chạy tải trong lượt tạm dừng.

## Phạm vi được phép

- Triển khai CAP-01 và harness CAP-02 trên local/test riêng.
- Chưa chạy tải staging; chưa commit/push/PR/deploy.
- Skill đã áp dụng: /Users/quanjp/.codex/skills/performance-engineer/SKILL.md.
- Nhánh feature/capacity-local-harness; nền e3b6a723517022b77017e6783d868994919c9d5d.
- Giữ nguyên mọi thay đổi chưa commit; không sửa checkout khác.

## Đã làm

- Harness tại apps/server/scripts/capacity, lệnh pnpm capacity:local.
- App entry thật chạy child loopback, env tổng hợp trong RAM, không đọc .env.
- DB UUID mới, marker nonce/runId; chỉ dọn đúng DB mình sở hữu.
- Bộ đo riêng qua IPC: app/DB pool/coordinator/socket/native worker và generator.
- HTTP/Socket.IO thật: auth, đăng ký, Workspace/invitation accept race, TEXT/DM/thread,
  MAIN join/Everyone/Host poll/leave; đối soát DB, retry/ACL, open arrival schedule.
- Report JSON/Markdown và numeric time series trong test-results/capacity/run-*.
- Runbook docs/runbooks/capacity-local.md.
- R2 byte thật BLOCKED do chưa có bucket test riêng; browser/RTP/TURN/tải kết hợp chưa chạy.
- Không tắt ACL/rate limit hoặc nâng pool để làm xanh; không chứng nhận 25/50 người.

## Kiểm đã thực chạy — phân biệt phiên bản

Trước thay đổi catch-up DM cuối cùng:

- pnpm check đạt: 178 file test, 1923 tests passed, 2 skipped; harness guards 56 passed.
  Log /tmp/colearnia-capacity-check.log.
- pnpm test:database đạt: 507 passed, 30 skipped, 52 files passed/7 skipped.
  Log /tmp/colearnia-capacity-db.log.
- Sau sửa làm tròn telemetry >=90% và cleanup idempotent:
  17 unit passed, server typecheck đạt; DB fixture focused 3 passed.
  Log /tmp/colearnia-capacity-fixture-final.log.
- pnpm media:smoke đạt native worker/Router; không chứng minh browser/TURN.
  Log /tmp/colearnia-capacity-native-final.log.
- Các kết quả trên KHÔNG chứng minh working tree cuối đang xanh.

## Benchmark đã lưu — không xóa/đổi FAIL thành PASS

1. run-01BGCC: 5 actors / 45s / 5 arrivals/s / 10000 history / 128 chars.
   FAIL: socket/ACK/delivery timeout, generator drops, leave FORBIDDEN.
   Partial report; chưa xác định nguyên nhân socket. Cleanup server/DB true.
2. run-IQASIz: cùng profile, thêm timeline disconnect:
   FAIL vì directDelivery: 25 attempts, 16 OK, 9 timeout.
   225 arrivals dispatched, 0 drops; elapsed ~49s gồm drain.
   Không disconnect lần này; mọi ACK 25/25 cho từng op; confirmedMissing=0,
   duplicateCommitted=0, forbiddenEvents=0; thiếu 9 delivery event DM.
   TEXT/meeting deliveries đủ; MAIN ENDED confirmed; sockets/routers/pending cuối bằng 0.
   Cleanup server/DB true; 49/49 steady telemetry samples.
   p95 ms: metadata20.63, history25.17, TEXT HTTP37.72/socket31.38,
   DM ACK43.95, thread41.12, meeting ACK40.76; DM delivery5002.33 (FAIL).
   Working-tree fingerprint trong report, không gán số đo cho SHA nền.
3. run-NEvKDm: login-burst25 trên cùng IP:
   3 OK,15 RATE_LIMITED/429,7 DEPENDENCY_UNAVAILABLE/503.
   FAIL, không che 503 thành expected success. Cleanup true.
   Log /tmp/colearnia-capacity-login-burst.log.

Các artifact trên ở test-results/capacity/<run>/report.json và report.md, ignored.
Không có lần chạy staging. Không có timed workload đang chạy khi tạm dừng.

## Điểm đang dở — cần xử lý đầu tiên

Đối soát docs/contracts/README.md mục DIRECT cho thấy DM có RESYNC_REQUIRED
và tải bù bằng subscription through + history mode=catch-up.
Harness ban đầu chỉ nghe event, chưa hồi phục nhánh này; vì vậy CHƯA kết luận
9 timeout là mất tin DB hoặc lỗi sản phẩm. Cần đo cả delivery sau tải bù,
giữ latency/recovery counts và ngưỡng đã chốt, không nới ngưỡng.

Đã thêm direct-consumer.ts và sửa workload.ts để thử tái sử dụng pure direct-sync
của web. CÁCH IMPORT NÀY KHÔNG HỢP LỆ:

- server typecheck TS6059: web file ngoài rootDir server.
- ESLint architecture/boundaries: Server cannot import web internals.
- Lần check cuối exit1; unit trong chuỗi && chưa chạy.
- KHÔNG thêm ignore/eslint-disable, không mở rộng rootDir/guard chỉ để làm xanh,
  không dynamic-import để lách boundary.

Hướng phù hợp để tiếp tục: adapter protocol test riêng trong harness,
dùng schema canonical/contract DIRECT; bounded subscribe/retry/catch-up và
scope/subscription fence, có cancellation/cleanup, không import web internals.
Chỉ extract shared code nếu có lý do kiến trúc được review, không tự mở scope.

Các thay đổi đang chờ kiểm:

- Deliveries.reconcile trong client.ts cho catch-up, chống đếm trùng:
  catchupOnly map cho phép live event đầu tiên đến sau row tải bù.
- Regression trong harness.test.ts cho reconcile, telemetry >=90%.
- process.ts fingerprint hiện thêm web/direct-sync.ts vì phương án import đang sai;
  bỏ phần không còn dùng sau khi thay adapter.
- workload.ts có disconnect timeline (actor index/time/reason allowlist), DM payload
  theo messageChars, login-burst giữ HTTP error status.
- Exception snapshot đã thêm arrival/disconnects; có thể giữ thêm reconciliation
  đã tính nếu leave thất bại, hiện chưa hoàn thiện điểm đó.
- direct-consumer.ts đang import web; chưa phải bản bàn giao.

## Tiếp tục sau khi người dùng yêu cầu

1. Đọc ghi chú, git status; giữ changes. Sửa boundary bằng adapter protocol đúng.
2. Kiểm schema/lease/RESYNC_REQUIRED/catch-up thật, regression tải bù và dedupe;
   giữ report thất bại cũ; không giả missing event = mất dữ liệu DB.
3. Unit/eslint/server typecheck trước. Rerun kiểm cần thiết sau thay đổi;
   pnpm check trước khi bàn giao/PR. Không chạy compiler/test cùng timed benchmark.
4. Chạy lại bounded local control sau khi harness đúng protocol; burst chỉ cần
   chạy lại khi có thay đổi liên quan. Không stress staging.
5. Viết evidence cuối với trạng thái thật, commit/base+dirty fingerprint, cấu hình,
   số đo, limits và các ca chưa kiểm; không cam kết capacity media.
6. Báo user rõ harness đã hoàn thiện đến đâu, baseline đạt/chưa đạt và bước sau.
   Chỉ commit/push/deploy khi được yêu cầu.
