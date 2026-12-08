# SCRUM-136 — provider FRAME và DISCUSSION Freeze/Resume

`source-s2-m5-04` · [SCRUM-136](https://faker1652005.atlassian.net/browse/SCRUM-136).
Ngày 08/12/2026, Asia/Bangkok, Windows; Node 26.13.1, pnpm 11.5.2.
Nhánh `codex/feat/SCRUM-136-discussion-freeze` tạo bằng `git checkout -b`,
không tạo .worktrees. Baseline sau lượt người dùng pull:
`8f9081c31299bed6133d135d5820c1b80dc8bc2a`.

## Phạm vi hiện hành

Lượt đầu xác nhận main/SCRUM-111 mới có retirement policy, chưa có FRAME I/O.
Người dùng sau đó cho phép thực hiện provider để tiếp tục task. Lượt này bổ sung
FRAME vào upload runtime M2 hiện có, tái sử dụng private R2 adapter, scratch
parser, SHA-256 và Sharp; không dựng bucket/provider object-storage thay thế.
Giữ nguyên code recording và các thay đổi ngoài task; không chạy schema/index
mutation trên DB người dùng, không deploy/merge hoặc đổi Jira Done.

Đã nối prepare → decoded capture → upload → bind/publication → FRAME chung →
vẽ/undo/clear → resume vào RoomShell. Source đổi trong upload bị từ chối;
FROZEN giữ ảnh khi source kết thúc. Member leave không rút group ref; GET/upload
kiểm lại auth/socket/group/version và có transfer abort. Resume có mutation
fence và journal retry cho ACK chưa rõ. UI giữ video bên dưới ảnh; không đổi
track/Consumer/transport/AudioGraph ownership.

[Contract, cấu hình và provision](../contracts/discussion-frames.md) ghi chi tiết.
BOARD_FRAME_CONFIG_JSON mặc định rỗng; thiếu budget/index/validator/private
preflight thì fail closed. Rollout cần review schema/quota M2/M3/M4.

## Dependency matrix sau triển khai

| Dependency | Trạng thái / giới hạn                                                                                                                                                                  |
| ---------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| M5-03      | CONTRACT READY / IMPLEMENTED / MOUNTED; tái sử dụng runtime/intent/signaling, thêm FRAME state và resume.                                                                              |
| M2-06      | IMPLEMENTED / MOUNTED; FRAME service/BoardFramePort/API dùng chung upload runtime; Mongo/object-double integration đã kiểm, R2 thật chưa kiểm.                                         |
| M2-04      | IMPLEMENTED / MOUNTED; startup reconciler và barrier hiện có, thêm consumer sweep FRAME. Kiểm bootstrap với frame đã upload/bind thật vào Mongo; chưa kill/restart OS process cùng R2. |
| M3         | IMPLEMENTED / MOUNTED; capture HTMLVideoElement decode, intrinsic dimensions, frame + ink cùng content rectangle; browser dùng video synthetic qua WebRTC.                             |
| M4         | IMPLEMENTED / MOUNTED / LOCAL INTEGRATION VERIFIED; current authority/closer, leave isolation, source race, scoped GET, cleanup. Cần review owner miền.                                |

## Kiểm tra

- `pnpm install --frozen-lockfile`: PASS, lockfile không đổi.
- `pnpm exec node --version`, `pnpm doctor`: PASS; Node 26.13.1, Docker 29.10.1.
- Capture boundary: PASS 25 unit, gồm readiness, source/context đổi khi encode,
  hủy/timeout, callback muộn, MIME/byte/pixel và canvas cleanup. jsdom fixture
  không thay browser capture thật.
- `pnpm test`: PASS 141 file / 1654 test (35.76 giây).
- `pnpm typecheck`, `pnpm build`: PASS (gồm integration/browser tsconfig); Vite còn cảnh báo chunk >500 KiB. Lint đúng các file TypeScript/TSX task PASS. Server typecheck chạy lại sau chỉnh cuối PASS.
- `pnpm media:smoke`: PASS native worker/Router Opus/VP8; không chứng minh TURN.
- `pnpm check`: FAIL ở format file ignored ngoài task
  `.github/modernize/.runtime/agent-hooks/guardModernizeDelegation.mjs`.
  `pnpm lint` cũng báo 4 unused symbol trong chính file đó. Giữ nguyên file;
  không thêm ignore/disable hoặc sửa gate. Harness PASS 55, skip 1 Windows,
  168 sources/links/runtime pins. Một lượt format còn bắt main-runtime của task;
  đã format lại file này, kiểm gần thay đổi được ghi ở kết quả cuối.

Integration MongoDB dùng replica test có sẵn cổng 27135; harness tạo/dọn đúng DB
random, không reset DB người dùng. Lượt ban đầu ở 27017 lỗi ECONNREFUSED được
chạy lại đúng cổng. Lệnh:

`pnpm exec vitest run --config vitest.database.config.ts apps/server/test/group-board.integration.ts apps/server/test/main-board.integration.ts --maxWorkers=1`

Lượt 8/8 đã PASS: upload PNG thật/API mount, frame cùng nhóm, isolation, stroke
frameId, owner leave, source ended, resume/no source/idempotency; source đổi giữa
object PUT dùng Promise barrier; MIME/dimension deny; mất ACK sau BIND/RELEASE;
bootstrap thu quyền frame đã ghi Mongo và không đụng canary. Lượt cuối sau bổ sung
flush/compensation PASS 8/8 (28.71 giây). Storage của bộ test này là explicit double.
Cold test đóng admission và gọi bootstrap thật; không phải OS kill/restart.

Browser:

`COLEARNIA_DB_TEST_PORT=27135 COLEARNIA_BOARD_BROWSER=<Chrome.exe> COLEARNIA_BOARD_FRAMES=1 pnpm exec vitest run --config vitest.database.config.ts tests/integration/main-board-browser.integration.ts -t 'syncs DISCUSSION' --maxWorkers=1`

Có lượt PASS (47.88 giây): bốn profile synthetic, hai DISCUSSION, video WebRTC
được giải mã/capture PNG, hai client tải cùng frameId, ink hai chiều, nhóm khác/
MAIN không nhận, live video vẫn tiến, member leave, source stop giữ frame và
resume bỏ ảnh. Đã xem screenshot local test-results/scrum136-frame-browser/frozen.png;
không commit ảnh private/media. Một lượt trước sửa assertion cuối để chấp nhận
stage no-source unmount canvas hoặc giữ canvas ẩn (đều không còn frame). Lượt
chạy dưới tải unit/lint sau đó FAIL ở Alpha source/board missing, trước freeze;
không bỏ assertion hoặc tăng deadline để làm xanh. Lượt chạy riêng cuối PASS (33.85 giây), cùng assertions; không đổi deadline.

## Giới hạn nghiệm thu và bàn giao

### Bổ sung xử lý review WANNAREST trên baseline 23ebab2

- Resume: mốc repair giữ cả boardId và sequence. Snapshot của board thay thế
  xóa mốc của board cũ và timer retry; yêu cầu repair cho board khác đến trong
  lúc snapshot đang chờ vẫn được giữ. Regression dùng fake timer kiểm không đọc
  thêm trong 14.999 giây sau Resume khi MAIN còn share, rồi đọc đúng nhịp 15 giây.
- Startup: lỗi index/validator FRAME được bắt riêng, framesReady=false và log
  đúng miền. Test thực thi orchestration/timer/path checks, mô phỏng DB/storage:
  attachment upload/download vẫn ready, refresh sau 60 giây vẫn chạy và recording
  finalization worker được khởi tạo/sweep. Có ca thành công để kiểm FRAME vẫn bật
  khi preflight hợp lệ. Không dùng các unit double này làm bằng chứng Mongo/R2.
- Đã chạy regression trên source HEAD 23ebab2 trước sửa: bốn ca mới tái hiện lỗi
  (poll 16 lần thay vì 2; bỏ repair mới; hai lỗi FRAME đóng readiness chung).
  Sau đó phục hồi source đã sửa và chạy gần thay đổi: 4 file / 16 test PASS.
- Lint bốn file code/test thay đổi và typecheck toàn repo PASS. Unit toàn repo
  lượt cuối: 142 file / 1659 test PASS (36.50 giây), gồm cả regression race
  snapshot. Media smoke PASS. pnpm check vẫn dừng ở
  format runtime hook ignored ngoài task, đã giữ nguyên file và gate.

### Ghép main 6a5c3c1 sau SCRUM-123

- Resolve ba conflict, giữ FRAME và recording inspector/readiness trong upload
  runtime; giữ cả cấu hình FRAME/recording trong harness, await runtime close
  trước khi dừng provider; export board-frame, recording và recording-playback.
- Cập nhật test startup với double cho recording inspector mới, kiểm inspector
  được gọi và recordingReady vẫn true khi preflight FRAME lỗi.
- `pnpm typecheck`, ESLint/Prettier bốn file code liên quan và
  `git diff --check`: PASS. Test tập trung: 31/31 PASS; `pnpm test`:
  144 file / 1686 test PASS. `pnpm media:smoke`: PASS native Opus/VP8.
- `COLEARNIA_DB_TEST_PORT=27135 pnpm exec vitest run --config
vitest.database.config.ts apps/server/test/group-board.integration.ts`:
  7/7 PASS trên Mongo replica test, gồm FRAME PNG/ACL/source race/cleanup;
  object storage là double. Không chạy lại browser hoặc R2 thật trong lượt này.
- `pnpm check`: harness PASS 55, skip 1 Windows, 169 nguồn; dừng ở format
  `.github/modernize/.runtime/agent-hooks/guardModernizeDelegation.mjs` ngoài
  task như trước. Giữ nguyên file đó và các gate.

### Phần acceptance còn mở

**Chưa đủ nghiệm thu SCRUM-136 Done.** Chưa có test private R2 bucket thật,
kill/restart process cùng DB/R2 tại các crash point, thiết bị thật/hai mạng/
forced TURN, hoặc C-25/C-50. Không dùng object double/smoke thay các bằng chứng này.
Server kiểm identity/quyền/format/dimensions, không chứng thực ảnh đúng từng pixel
với nguồn từ metadata client. ACTIVITY adaptation giữ cho S2-M5-05.

Chuẩn bị Draft PR để M2 review provider/schema/ref, M3 review source/media,
M4 review authority/cold lifecycle; không giả mapping GitHub account theo vai trò.
Cần bổ sung R2/crash evidence và xử lý check ngoài task trước khi nghiệm thu.
