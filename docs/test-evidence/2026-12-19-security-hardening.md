# SEC-01–04 — kiểm trước commit

## Phiên bản và môi trường

- Base `e041fe152b31b8b207fe53cd741c045bb237bfe5`, nhánh
  `feature/security-hardening`, thay đổi chưa commit. Kết quả dưới đây áp dụng
  working tree SEC-01–04, không gán kết quả bản sửa cho SHA base.
- Ngày 19/12/2026 UTC; macOS arm64, Node 26.15.1, pnpm 11.5.2.
- Mongo Docker 8.0.16 replica rs0 local; fixture tạo DB ngẫu nhiên riêng và dọn
  đúng DB nó sở hữu. Không dùng/reset/seed DB người dùng hoặc staging.
- Nginx Linux arm64 container, Chrome headless profile riêng, synthetic content/cert.
  Không sử dụng cookie/tài khoản/credential staging.

## Phần đã đổi

| Gói    | Đầu ra                                                                                                                                                                       |
| ------ | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| SEC-01 | Mongoose 9.13.6 → MongoDB driver 7.9.1; semver 6.3.2, minimatch 11.0.18; bỏ ngoại lệ audit đã withdrawn, không thêm ignore/override                                          |
| SEC-02 | CSP enforced ở Nginx HTTP/HTTPS; anti-framing, nosniff, referrer/permissions policy, HSTS HTTPS một ngày; smoke thực được nối vào CI Docker                                  |
| SEC-03 | Bucket HTTP theo loại tải trước parser/DB; socket handshake trước DB, slot/account/process, command/recovery budget; IP proxy tin cậy và HTTP/proxy deadline                 |
| SEC-04 | Production yêu cầu HTTPS origin/authenticated Mongo/secret/private proxy; lỗi config không echo input; metadata log allowlist, security outcome sampling và runbook vận hành |

Không thay schema/migration hoặc quyền DB, không rotate secret, không deploy.
SEC-05 scanner/quarantine chưa triển khai theo quyết định PM.

## Lệnh và kết quả

- `pnpm install --frozen-lockfile`: đạt, không đổi lockfile khi cài lại.
- `pnpm audit --json`: 0 info/low/moderate/high/critical. Trước sửa: 1 low,
  2 moderate; MongoDB là runtime dependency, hai cảnh báo còn lại là dev tooling.
  Không kết luận ứng dụng đã dùng nhánh OIDC bị ảnh hưởng, và audit sạch không
  chứng minh không còn lỗ hổng khác.
- `pnpm check`: harness 56/56, format/lint/typecheck, unit/HTTP/socket test và
  build đều đạt; 176 test files, 1907 test đạt, 2 skip theo mode ACTIVITY/DISCUSSION
  có sẵn. Build còn cảnh báo kích thước chunk web >500 kB, không đổi threshold.
- Sau xử lý bốn findings review: focused regression
  4 files, 35 test đạt; server typecheck và lint/format liên quan đạt.
- `pnpm test:database`: 51 files đạt, 7 files skip; 504 test đạt, 30 skip.
  Skip gồm ca opt-in failpoint/trial, browser/manual, R2/native recorder tùy
  điều kiện. Không gọi các ca skip là đạt. Nhóm 10 suite trọng tâm cũng đạt
  149 test, 13 skip trước khi mở rộng toàn suite.
- `pnpm media:smoke`: native mediasoup worker/Router Opus/VP8 đạt.
- `node scripts/security-nginx-smoke.mjs --browser` (image Nginx local, image Node
  local, Chrome đã cài): Nginx `-t`, HTTP/HTTPS/SPA/API/403 headers, HSTS đúng
  profile và proxy overwrite X-Forwarded-For đạt; 1 browser test đạt.

## Image Linux arm64 và quét secret

- Build lại cả `apps/server/Dockerfile` và `apps/web/Dockerfile` sau sửa review:
  đạt, chưa push image hoặc deploy.
- `colearnia-security-server:local`:
  `sha256:2d7a4d96a41167c2448907bafd7016ebd409c4e3a6b01149a5b2e163cc3922cb`.
- `colearnia-security-web:local`:
  `sha256:6304d21ff523f517a3fac7274bc8833ef6b2eba41f6f33d398a070447db87f56`.
- Container server `--network none`: Node 26.15.1, UID 1000, Mongoose 9.13.6,
  driver thực cài 7.9.1; Argon2 hash/verify và mediasoup Router Opus/VP8 đạt.
- Chạy lại script Nginx HTTP/TLS + browser bằng chính hai image mới: đạt.
  Image chứa code runtime; evidence được bổ sung sau build không thay runtime.
- Gitleaks 8.30.1, binary macOS arm64 đã đối chiếu checksum release: quét snapshot
  tất cả file thay đổi tracked/untracked, loại ignored `.env`, bật redaction:
  exit 0, 0 findings. Đây là quét working tree thay đổi; CI vẫn phải quét history
  theo workflow, không dùng kết quả này thay CI sau commit.

## Regression đã kiểm

- 429 có Retry-After, retryAfterMs/requestId/no-store, chạy trước JSON parser;
  đọc/ghi/upload/download Range và recovery tách bucket, window reset và map đầy
  không evict counter cũ. Case/trailing slash không né guard trên Express route.
- Direct port bỏ qua IP client tự khai; trusted socket proxy chỉ nhận một IP hợp lệ.
- Năm user dùng chung IP qua admission, cap user/process, release đúng một lần;
  command flood không lấy ngân sách leave/end/resume/resync/producer close.
  HTTP recovery gồm logout/revoke và đối soát receipt member/PRIVATE/invitation.
- Socket.IO thật: origin sai không gọi session reader; quá connection cap trả
  RATE_LIMITED; command quá hạn mức có error ACK và không tới handler; unsubscribe
  vẫn hoạt động, disconnect giải phóng slot để nối lại. Session reader fixture ở
  ca này là synthetic; DB/auth/quyền thật được kiểm riêng trong DB suite.
- Production thiếu config bị từ chối, multi-host/srv Mongo hợp lệ được chấp nhận;
  lỗi config JSON/URI/secret không in marker. Logger bỏ request/error/env và
  credential lồng sâu, giữ metadata được duyệt; audit có giới hạn và giữ prefix
  gốc khi response hoàn tất bên trong mounted router.
- Chrome/Nginx: script ngoài/inline và eval bị chặn, iframe không nhúng được;
  inline React style, ảnh blob, fetch/WebSocket cùng origin và video blob synthetic
  hoạt động. Permissions-Policy không chặn camera/mic/display-capture cùng origin.
  App bundle khởi tạo ở viewport desktop/mobile, theme sáng/tối; đây là kiểm asset
  dưới CSP, không phải đăng nhập/cuộc họp người thật.

## Đối soát bốn findings trước commit

Cả bốn điểm review đã được sửa; kiểm lại trên working tree chưa commit:

1. Namespace CONNECT không còn né admission trước DB: một lần thử/Engine.IO
   transport, counter namespace/IP/process riêng và cap pending auth 8/IP,
   64/process. Socket.IO/Engine.IO thật với cookie tổng hợp đúng định dạng:
   thử lại trên một transport chỉ gọi session reader một lần rồi đóng transport.
   Lookup còn chờ giữ permit dù client đóng; kết quả trễ không tạo socket xác thực;
   khi lookup settle thì kết nối mới dùng được. Dependency lỗi, không có session
   và CSRF sai đều trả permit; cùng Socket.IO client thử lại bằng transport mới
   vẫn kết nối được. Không dùng DB/staging session trong fixture này.
2. Limiter ACK kiểm connected/writable; client nghẽn bị đóng bằng Engine.IO
   discard, không xếp ACK hoặc gói ngắt namespace vào buffer. Regression bằng
   Socket.IO thật: sau quota thường, gửi năm lệnh lúc transport không writable;
   handler chỉ chạy một lần ban đầu, không có ACK từ chối đến client, buffer
   không tăng và socket đóng. Unit kiểm thêm socket đã disconnected.
3. `screen.release` và `recording.command` action STOP/CANCEL dùng recovery bucket.
   Regression parse payload bằng schema canonical, hết quota thường vẫn được
   admission; START không mượn quota cleanup, recovery cũng có cap riêng. Không
   thay schema, ACL hay generation fence của handler domain.
4. Browser test CSP dùng script JS thực từ origin loopback thứ hai và positive
   control không CSP chạy được nó; trang ứng dụng chặn đúng blockedURI/directive,
   không có marker thực thi. Không dùng port cấm hoặc lỗi tải làm bằng chứng CSP.
   Mutation trên bản sao config trong `/tmp` cho phép `http: https:`: browser test
   **thất bại đúng tại `loaded` khác `blocked`**; config repo không bị nới. Smoke
   HTTP/TLS của CI cũng được siết kiểm `script-src 'self'` là toàn bộ directive,
   không chỉ kiểm substring có thể cho qua policy bị mở rộng.

Focused suite sau cùng: 4 files, 35 test đạt (thêm 10 ca so với lượt 25 test trước
review). Audit chạy lại vẫn 0 ở cả năm mức độ. Native smoke đạt; image server
`--network none` kiểm thêm default cap pending auth 8/64 và chặn namespace lặp.
Nginx/browser chạy lại với hai image trên và Node pin qua `pnpm exec node`: đạt.

## Giới hạn và bước nghiệm thu sau

Chưa kiểm năm người dùng thật cùng NAT, TURN/hai mạng, R2 thật, ghi/phát bản ghi
thật hoặc toàn bộ browser auth → Workspace → media trên staging với policy mới.
Không thay các ca đó bằng worker smoke, DB suite hoặc synthetic CSP probe.

Trước rollout phải đối chiếu cấu hình production bằng tên biến, quyền DB/R2
và image/config cùng build; consumer M2/M3/M4/M5 kiểm workload hợp lệ và 429/CSP
violation theo [runbook](../runbooks/security-hardening.md#rollout-và-kiểm-sau-tích-hợp).
Không bypass review/CI để deploy, không tắt guard hoặc nới ACL để làm xanh demo.

## Tham chiếu advisory

- [MongoDB driver](https://github.com/advisories/GHSA-c5cf-gf4q-92vj).
- [semver](https://github.com/advisories/GHSA-rfgr-cjwv-66j6).
- [minimatch](https://github.com/advisories/GHSA-3924-r96c-gp9w).
- [Ngoại lệ picomatch đã withdrawn](https://github.com/advisories/GHSA-fc5q-39xc-vjpf).
