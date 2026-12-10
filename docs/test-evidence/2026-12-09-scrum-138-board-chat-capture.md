# SCRUM-138 — Capture board và meeting chat

`source-s2-m5-06` · S2-M5-06 · [SCRUM-138](https://faker1652005.atlassian.net/browse/SCRUM-138).
Ngày kiểm 09/12/2026, Asia/Bangkok. Nhánh
`codex/feat/SCRUM-138-board-chat-capture`, tạo bằng `git checkout -b`, working tree
ban đầu sạch; không tạo worktree. Baseline source ban đầu `fa748e7`, có cùng
tree với `origin/main` `139ba96` (SCRUM-137 đã merge qua PR #218).

## A–C. Repository, dependencies và reuse

Đọc prompt được cung cấp, docs/README và canonical product/architecture/DB/
contracts/workflow/runbook theo miền. Jira online chuyển tới trang đăng nhập,
không đọc được description hiện hành; dùng prompt được giao và không thay trạng
thái Jira. `docs/planning/sprint-2-proposal.md` không có trong checkout. GitHub
search SCRUM-138 không có PR riêng; kết quả tham chiếu nằm trong PR chat cũ.

| Dependency | Contract / code / mounted                                           | Bằng chứng và điểm còn mở                                                |
| ---------- | ------------------------------------------------------------------- | ------------------------------------------------------------------------ |
| S2-M5-05   | ACTIVITY board/source/round đã merge #218, dùng chung runtime       | Group integration + board hook regression; không dựng lại engine         |
| S2-M2-05   | Meeting chat upload/bind/GET, Everyone/Host, inbox thật             | Mongo + HTTP multipart + Socket.IO + bind transaction; object I/O double |
| S2-M2-06   | FRAME provider/ref/GET/retirement đã mount                          | Frame/attachment IDs riêng; host GET attachment không mở FRAME           |
| M3         | Stage stream, SCREEN resolver, mediasoup thật                       | Native smoke; browser synthetic source/thiết bị, chưa TURN/hai mạng      |
| M4         | Registry withContext, transition/closer, group/host/round authority | Mounted leave/close/expiry/cold tests, Host transfer giữa upload         |
| M2 cold    | Bootstrap/reconciler/sweeper durable metadata hiện có               | Hai group modes; không phải OS kill/restart hoặc private R2              |

Gap ban đầu: captureBoardFrame chỉ chụp nguồn cho freeze; chưa có composite/chat
entry hoặc board context fence ở meeting upload/send. Meeting send đã có audience,
transaction và stable clientMessageId; hook đã có sequence repair/context fences;
closer đã mount. Giữ các phần đó, chỉ mở consumer integration và ca kiểm còn thiếu.

## D–F. Capture, meeting chat và quyền

RoomShell capture bridge nối DrawingLayer với MeetingChatPanel. Chọn Everyone/
Host trước khi bấm chụp/gửi; PNG mới ghép source hoặc committed FROZEN image và
committed strokes còn hiệu lực. Kích thước intrinsic không gồm toolbar/letterbox,
không phụ thuộc CSS/DPR. Server vẫn inspect byte/mime/dimensions qua M2.

Optional `boardCapture: { board, frameId }` trên upload header/send gắn đúng
boardId/contextVersion/source và LIVE/null hoặc FRAME UUID. Upload và bind recheck
trong registry queue, cùng actor/session/call/audience/policy/scope và Host đã
chọn. Context/FRAME stale bị deny; không đổi người nhận hoặc lấy FRAME làm
attachment. Upload conversation/stamp và bind transaction giữ nguyên M2.

Integration mới kiểm Everyone chỉ Group A fanout/GET; Group B và MAIN deny GET.
Ảnh Host đọc được nhưng snapshot/FRAME riêng vẫn deny. FRAME ID và attachment
fileId khác nhau. Retry cùng clientMessageId chỉ một document message. Barrier
object put → host.transfer → release trả 409; staged send với stamp cũ cũng deny,
host mới không nhận ảnh/lịch sử riêng. Leave về MAIN chặn cả stamp cũ và cố gửi
board nhóm bằng stamp mới. Không tự cấp quyền/replay.

## G–I. Reconnect, clear/undo và cleanup

Reuse hook snapshot/sequence/gap, UUID ACK, context/source/round fences và filtered
resync; không thêm pending command replay. Test client mới chặn upload completion
sau context đổi; lost ACK retry giữ mã tin và upload receipt. Unregister cũ không
gỡ adapter mới, encoder trễ sau abort/context đổi không trả ảnh. Keyed chat panel
abort lifetime khi host/audience/call thay đổi; server là hàng rào ACL.

Undo/clear server policy giữ nguyên, test deny hiện có chạy lại. Sửa UI clear
FROZEN cho host đang có quyền context, phù hợp policy server; confirmation vẫn
gọi mutation có authorization/version mới nhất, không mang quyền dialog cũ.

Mounted M4 closer đã nối board/frame/download/M2; không thêm closer thứ hai.
Leave giữ shared FRAME cho peer; group close thu FRAME GET. Attachment Host đã
bind vẫn GET theo conversation hợp lệ sau board/group close. FRAME và chat refs
không đổi owner. Staged orphan dùng cleanup M2; permission revoke không đợi xóa
byte. Cold tests kiểm bootstrap metadata/readiness và sweeper, không reset/seed/
migrate DB người dùng, không chứng minh restart OS.

## J–L. Entry, budgets, diagnostics và files

Browser phát hiện layout hẹp ẩn stage khi mở chat làm image FROZEN unmount.
DrawingLayer giữ image đã tải cả khi content rectangle rỗng (kích thước hiển thị
0×0), để adapter vẫn chụp đúng FRAME; thêm regression giữ DOM image/subscription
và camera ownership. Không tạo ảnh placeholder hoặc chụp live thay FRAME.

Entry thật: RoomShell → MainBoardDrawingLayer adapter → MeetingChatPanel →
MainCall → M2 HTTP upload → meeting.chat.send → main-runtime board validation →
M2 bind transaction → authorized fanout/GET. Không dựng trang capture demo.

Admission: một composer operation, ≤4096 cạnh/4.194.304 pixels/10 MiB PNG, encode
5 giây; toàn send 120 giây, có cancel. Bitmap luôn giải phóng; Blob chờ retry bỏ
sau 120 giây không gửi hoặc khi discard/tab/unmount. Không stop media ownership.
M2 process/workspace upload gates, byte quota, pool, orphan và chat admission giữ
nguyên. Không cam kết capacity hoặc benchmark encode CPU.

`mainRuntime.inspectBoardCaptures()` trả counter kiểm accepted/rejected hữu hạn,
không label user/source/file IDs, không log nội dung ảnh. Chưa có metrics endpoint/
exporter hoặc bộ đo mọi phase; không coi hai counter này là telemetry đầy đủ.

Files chính: boardCaptureContext/captureBoardImage và tests; DrawingLayer;
MeetingChatPanel/MeetingChatCapture test; RoomShell; MainCall; contracts meeting-chat;
server board runtime/main-runtime/meeting-send; group-board và browser integration;
test harness meeting image pixel budget/index; product/contract/runbook hiện hành.
Không đổi schema DB, lockfile, quotas hoặc config production.

## M. Automated checks

Windows, pnpm 11.5.2, Node 26.13.1 qua pnpm; system Node 24.16 không dùng để kiểm.
`pnpm install --frozen-lockfile` PASS, lockfile không đổi. `pnpm doctor` lúc đầu
báo Docker chưa chạy; sau đó dùng `docker desktop start`, tạo container riêng
`colearnia-scrum138-mongo`, bind loopback port 27138, Mongo 8.0.16/rs0. Harness
chọn DB UUID riêng và chỉ drop DB nó sở hữu.

| Lệnh thực chạy                     | Kết quả                                                                                                                |
| ---------------------------------- | ---------------------------------------------------------------------------------------------------------------------- |
| `pnpm typecheck`                   | PASS contracts/server/web và integration/browser tsconfig                                                              |
| `pnpm test`                        | PASS 149 files, 1710 tests; 2 mode-specific skips                                                                      |
| `pnpm build`                       | PASS; Vite cảnh báo chunk >500 KiB                                                                                     |
| `pnpm media:smoke`                 | PASS native worker/Router Opus/VP8; không là TURN/browser acceptance                                                   |
| ESLint các file code/test thay đổi | PASS                                                                                                                   |
| `git diff --check`                 | PASS                                                                                                                   |
| `pnpm check`                       | FAIL format của `.github/modernize/.runtime/agent-hooks/guardModernizeDelegation.mjs` ngoài task; giữ nguyên file/gate |
| Harness trong `pnpm check`         | PASS 55, skip 1 Windows; 171 required sources trước khi thêm evidence này                                              |

Integration command, sau khi đặt `COLEARNIA_DB_TEST_PORT=27138`:

```powershell
pnpm exec vitest run --config vitest.database.config.ts apps/server/test/group-board.integration.ts apps/server/test/main-runtime.integration.ts
```

PASS **38 tests** ở lượt cuối (group-board 11 + main-runtime 27), exit 0.
Gồm cold/bootstrap/ref, expiry, host lifecycle, chat images/history và race mới.
Không chạy integration native song song vì shared fixture media port 40188.

Các lượt phát triển thất bại được phân loại: fixture HTTP dư requestId/mode trong
strict context (400), thiếu index meeting history (503), hai harness tranh media
port (address in use). Sửa fixture theo contract/index thật; không hạ validation,
quota hoặc timeout production. Test barrier sau đó trả đúng 409, sửa fixture không
đọc data của response lỗi. Browser assertion sửa đúng pixel dot nhỏ và selector
history, không nới ACL hoặc bỏ negative test.

## N. Browser / storage evidence

Browser harness dùng Chrome local, 4 profile synthetic, app entry và media/Socket.IO/
HTTP/Mongo thật. Source screen 640×360/thiết bị synthetic; storage là object double.
Ảnh receiver kiểm kích thước, pixel nguồn và dot ink; Host riêng kiểm GET/decode,
không có frame riêng; source video phải tiếp tục chạy. Screenshot/JSON local ghi
ở `test-results/scrum138-board-chat` (đã xem screenshot receiver/Host).

Đặt `COLEARNIA_DB_TEST_PORT=27138`,
`COLEARNIA_BOARD_BROWSER=C:/Program Files/Google/Chrome/Application/chrome.exe`,
`COLEARNIA_BOARD_CHAT=1`, chạy cùng browser integration file:

- `-t 'syncs DISCUSSION'`: PASS 1, skip 1, 44.82 giây; LIVE và FROZEN đều gửi
  Everyone/Host, kiểm GET/decode, không lộ ảnh ra nhóm khác/MAIN, media tiếp tục.
- Thêm `COLEARNIA_BOARD_ACTIVITY=1`, `-t 'syncs ACTIVITY'`: PASS 1, skip 1,
  33.36 giây; hai nhóm FRAME riêng, capture/chat/isolation và resume/source stop.
- `-t 'captures the current MAIN'`: PASS 1, skip 2, 15.59 giây; participant MAIN
  chụp nguồn+nét host đã commit, gửi Everyone, Host GET/decode/pixel và video
  tiếp tục. Ca này độc lập với ca reconnect cũ, không thay hoặc bỏ ca đang fail.
- Composite nhận được 640×360, red ink 4 pixels, green source 230388 pixels.
  Fixture vẽ dot radius 1.44 pixels; không yêu cầu >10 red pixels như assertion
  thử đầu. Chờ đúng message mới và retry GET khi history reader đang giữ slot;
  không tự gửi lại message để làm test qua.

Ca cũ `-t 'syncs MAIN'` FAIL ở stroke sau observer disconnect/resume, trước bước
capture: host/member còn sequence 0. Đã stash toàn bộ SCRUM-138, chạy lại trên
**source main 139ba96 sạch** với contracts build và cùng Chrome/Mongo: cũng FAIL
`Member did not paint the same stroke` (25.02 giây). Sau đó khôi phục đủ thay đổi,
không giữ stash hoặc đổi assertion để che lỗi. Đây là lỗi baseline đã tái hiện;
chưa xác định nguyên nhân. Cần M3/M5 kiểm source/context/draft qua transition;
không coi reconnect browser MAIN đã PASS chỉ vì unit/integration đạt.

Private R2 bucket integration, proxy HTTPS, thiết bị thật/TURN/hai mạng, OS crash/
restart và profile tải kết hợp 25/50: **NOT TESTED**. Không dùng storage double
làm evidence R2, không dùng credential production.

## O–Q. Handoff, acceptance và blockers

M3 review composite/media; M2 review optional wire field, bind/ref/GET/orphans;
M4 review withContext, Host/scope/revoke/closer; S2-M4-08 nhận consumer integration
và [runbook](../runbooks/local-development.md). Chưa tự gán reviewer GitHub vì
prompt chỉ cung cấp role, không cung cấp account mapping; không chuyển Jira Done.

| Acceptance                                         | Trạng thái                                               |
| -------------------------------------------------- | -------------------------------------------------------- |
| Code entry/composite/upload/bind mới               | PASS local checks; browser cuối ghi ở mục N              |
| Scope/Host/frame fences, private GET, idempotency  | PASS mounted integration + client tests                  |
| Existing reconnect/sequence/undo/clear/closer/cold | PASS regression trong phạm vi fixture; OS restart còn mở |
| Private R2 thực, tải kết hợp và TURN               | NOT TESTED — cần môi trường test được team cấp           |
| `pnpm check` toàn bộ                               | BLOCKED bởi format hook ngoài task                       |
| Review M3/M2/M4, merge, consumer ACK               | Chưa thực hiện                                           |

## R. Git / PR

Blocker bổ sung: browser MAIN reconnect giữ draft qua observer resume FAIL cả
baseline main 139ba96; cần review M3/M5 trước gate S2-M4-08. Chỉ mở PR draft,
không báo đầy đủ acceptance hoặc thay required checks/review.

User đã yêu cầu mở PR. AGENTS.md yêu cầu AI commit dùng danh tính attribution
được môi trường cung cấp, không bịa email/model. Môi trường xác định tên agent là
Codex nhưng không cung cấp email AI; dùng trailer `Co-Authored-By: Codex` để ghi
nhận đóng góp mà không bịa email. Trailer dạng tên không gắn thêm GitHub coauthor
account. Nhánh sẽ đặt trên main đã merge SCRUM-137, giữ diff chỉ SCRUM-138.
PR title:
`feat(board): integrate canvas capture with meeting chat [SCRUM-138]`.
PR phải ghi giới hạn R2/check/review, không tuyên bố task end-to-end Done.

## Review follow-up 10/12/2026 — WANNAREST

Baseline review `655c646`: fast-forward nhánh để giữ nguyên merge SCRUM-104, không
rebase/amend commit của người khác. Sửa hai nhận xét P2:

- Composer chỉ bỏ metadata capture khi thực sự thay/bỏ file. MIME sai, file rỗng
  hoặc quá byte budget giữ nguyên file board, receipt và clientMessageId đang chờ
  ACK. Sáu regression bổ sung kiểm ba loại file sai khi context còn hợp lệ/stale:
  context hợp lệ retry cùng payload/receipt, stale không phát thêm send.
- Upload lưu identity capture đã qua gate vào `files.scope.meetingCapture`.
  Upload/status retry không được gỡ/thay identity. Binder đọc receipt trong cùng
  transaction, yêu cầu identity request khớp metadata rồi revalidate identity đã
  lưu bằng callback dưới registry.withContext trước READY/message commit. Thiếu
  hoặc lệch context bị CONFLICT; ảnh thường không có metadata giữ flow hiện hành.

Integration mới dùng HTTP staging/Socket.IO/FRAME Resume thật với Mongo test:
receipt có marker; bỏ context hoặc thay bằng context LIVE mới sau Resume đều bị
deny, trong khi policyRevision/audienceEpoch giữ nguyên. Receipt còn STAGED,
binding null, không tạo message. Kiểm cùng lúc ca bind capture hợp lệ/idempotency
và ảnh thường Host pair trong main-runtime integration. Không chạy migration
hoặc sửa validator/index của DB người dùng; contract ghi rõ giới hạn receipt cũ
chưa có marker, không tự phân loại ảnh cũ từ bytes.

Kiểm thực chạy ở lượt sửa review:

- Bốn suite composer/capture/group board: PASS 44, skip 2.
- `pnpm test`: PASS 152 files, 1733 tests, skip 2.
- ESLint các file sửa; server/web typecheck; `git diff --check`: PASS.
- `pnpm build`: PASS, còn cảnh báo Vite chunk >500 KiB.
- Integration mục tiêu (hai file, filter capture binding/ordinary image): PASS 3,
  skip 36. Full `group-board.integration.ts` + `main-runtime.integration.ts`:
  PASS 39/39, 165.83 giây. Browser `captures the current MAIN`: PASS 1, skip 2,
  22.56 giây, kiểm upload/bind/GET/composite qua entry thật với metadata mới.
- Sau khi bổ sung receipt ảnh thường không được nhận identity capture và gửi
  bình thường vẫn thành công, chạy lại ca `staged capture identity`: PASS 1,
  skip 11, 9.72 giây. Không tạo message cho receipt capture bị từ chối.
- `pnpm check`: FAIL ở format hook ignored ngoài task
  `.github/modernize/.runtime/agent-hooks/guardModernizeDelegation.mjs`; harness
  PASS 55, skip 1 Windows, 172 required sources. Giữ nguyên hook và gate.

Chưa chạy lại private R2 hoặc OS restart trong lượt sửa review này. Không dùng
object double để thay bằng chứng kho thật và không bỏ các blocker đã ghi ở trên.
