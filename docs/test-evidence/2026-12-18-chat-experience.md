# CHAT-01/02 — gửi tin và ảnh

Snapshot: working tree `feature/chat-experience-fixes`, nền `91c024d`, 18/12/2026.
Chưa commit/push/deploy. Không đổi env, schema DB hoặc index.

## Thay đổi

- TEXT/general, DM và thread dùng cùng row pending/confirmed, key người gửi +
  clientMessageId; bố cục metadata và khoảng trạng thái ổn định. Nhãn chờ gửi
  chỉ hiện sau 500 ms, trạng thái vẫn được công bố cho accessibility ngay.
- Chat cuộc họp có outbox RAM tối đa 8 tin; tiếp tục soạn trong lúc gửi, tuần tự
  dispatch sau history đang chạy. Retry giữ mã, nội dung, ảnh, upload ID và đích.
  Kết quả chưa rõ không được coi là rollback. Có thể ẩn row chờ, thao tác này
  không hủy tin có thể đã commit. Context mới phải cùng phiên/epoch/scope và
  đích Host còn hợp lệ; server kiểm quyền hiện hành lần cuối.
- Event Everyone hợp scope merge trực tiếp; buffer hữu hạn bảo vệ race với
  snapshot đầu. Host inbox và recovery vẫn đọc history theo contract; poll dự
  phòng 4 giây được giữ. Không có cam kết mọi lượt Host riêng nhận tức thì.
- Receipt v2 thương lượng riêng cho ACK/history và event; client legacy nhận
  định dạng cũ. Xem contract meeting-chat-history.
- Ảnh inline lazy-load qua API có cookie; cùng file/API chia sẻ request và URL,
  tuần tự ảnh khác, giữ tối đa 20 MiB byte nén/API, nhả reference khi ra viewport
  hoặc mất scope. Kiểm MIME/byte receipt, hủy kết quả đến muộn. Có preview ảnh
  đã chọn, khung ảnh cố định, dialog phóng to/Escape và nút gửi đủ tương phản.

## Kiểm tự động

- `pnpm check`: harness, format, ESLint, typecheck consumer và test integration/
  browser ở mức TypeScript, toàn bộ unit suite và production build. Các ca skip
  theo điều kiện môi trường vẫn giữ nguyên theo suite; không đổi guard hoặc thêm ignore.
- `pnpm exec vitest run --config vitest.database.config.ts apps/server/test/main-runtime.integration.ts`:
  **27/27 đạt**, Mongo replica set test riêng ngẫu nhiên, HTTP/Socket.IO và runtime
  thật trong harness. Kiểm ACK/history v2, event v2, legacy không có trường mới,
  idempotency và quyền Everyone/Host. Test media native không là nghiệm thu mic.
- Regression UI gồm: hai tin khi history đang chờ; giữ DOM sau ACK; lost ACK rồi
  soạn tin khác và retry payload cũ; event sai audience; event trước snapshot;
  ảnh chụp bảng giữ receipt khi chọn nhầm tệp; reader chia sẻ/tuần tự/abort/MIME.

## Browser

`vitest.browser-thread.config.ts`, Chrome headless, hai profile/tài khoản test,
backend và Mongo thật, kho byte adapter RAM **không phải R2**. Đạt gửi/nhận và
lost ACK, thread, ảnh inline decode được, tải tệp thường, pagination, đổi kênh,
keyboard/focus và PRIVATE revoke. Native calls trong harness không thay cuộc gọi
thật. Artifact tại `test-results/thread-*.png` (không commit ảnh sinh tự động).

Ca có chủ động bỏ ACK sau commit ghi nhận lần paint đầu có tin trong **9,7 ms**,
row được giữ nguyên sau xác nhận. Đây là một mẫu local, không phải p95, phép đo
trước/sau cùng workload hoặc thời gian commit/ACK trên AWS. Dữ liệu phép đo nằm
ở `test-results/chat-feedback.json` và có thể đổi giữa các lượt chạy.

Fixture meeting-v3 local: kiểm composer có ảnh ở 1360 và 390 px, sáng/tối. Nút
send enabled có nền rgb(23,91,214), icon trắng, rộng 40/44 px, không tràn viewport;
thumbnail có mặt. Ảnh `test-results/chat-meeting-*.png`. Đây là kiểm layout với
provider fixture, không phải gửi ảnh qua cuộc họp thật.

## Giới hạn và kiểm tiếp

- Chưa có credential R2 local/test; chưa nghiệm thu upload/download với R2/proxy
  staging, chưa đo thời gian mở chat/ACK và workload kết hợp trên AWS.
- Chưa chạy hai browser qua call controller/media thật cho CHAT mới. Server
  integration và component regression chỉ chứng minh các lớp đã nêu.
- Pool tính byte ảnh nén, không đại diện tổng decoded RAM. Admission/pool/quota
  server không tăng; cần đo tải kết hợp theo capacity gate hiện hành.
- Build vẫn cảnh báo chunk web lớn hơn 500 kB; không hạ ngưỡng để giấu cảnh báo.
- Không deploy, không sửa dữ liệu người dùng hoặc staging. Các lượt bị sandbox
  chặn loopback đã được chạy lại với quyền phù hợp; browser chạy sau DB suite để
  tránh tranh cổng native test 40188.
