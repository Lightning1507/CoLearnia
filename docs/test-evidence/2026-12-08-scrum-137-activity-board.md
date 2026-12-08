# SCRUM-137 — ACTIVITY board và lifecycle

`source-s2-m5-05` · S2-M5-05 · [SCRUM-137](https://faker1652005.atlassian.net/browse/SCRUM-137).
Ngày kiểm 08/12/2026, Asia/Bangkok. Baseline `693c17a` (SCRUM-136 đã merge).
Nhánh `codex/feat/SCRUM-137-activity-board`, tạo bằng `git checkout -b`;
working tree ban đầu sạch, không tạo `.worktrees`.

## A–C. Khảo sát, dependencies và runtime reuse

Đọc prompt được cung cấp và canonical docs ở docs/README, technical-plan,
decision-status, FR, board/group modes/media policy, architecture, DB model/
lifecycle, contracts, workflow và runbook. Jira online không truy cập được;
`docs/planning/sprint-2-proposal.md` không có ở checkout này. Không suy trạng thái
Jira hoặc dùng proposal cũ ghi đè sản phẩm. Lần thử browser Jira chuyển tới
id.atlassian.com và bị automatic approval review chặn do vượt phạm vi đọc ticket;
không tiếp tục luồng xác thực hoặc tìm cách vượt cổng đó.

| Dependency      | Contract                                  | Implementation / mounted                                               | Integration / giới hạn                                                     |
| --------------- | ----------------------------------------- | ---------------------------------------------------------------------- | -------------------------------------------------------------------------- |
| S2-M5-04        | board-frame/intent DTO, discussion-frames | Shared board, capture, FRAME API, M2 provider, renderer đã mount       | DISCUSSION regression và ACTIVITY mở rộng kiểm bằng cùng API               |
| S2-M4-05        | activity-lifecycle                        | Draft/start/cancel/join/leave, atomic scope grant                      | Test M4 hiện có; test mới start hai nhóm, leave/rejoin, start lượt kế tiếp |
| S2-M4-06        | activity-deadline                         | Scheduler/expiry/round fencing/closers thật                            | Expiry lúc staged upload, deny commit/join cũ, giữ frame lượt mới          |
| S2-M3-02        | activity-media-client                     | SCREEN resolver theo group, media generation, source callbacks         | Native producer và hai nhóm; browser evidence ghi riêng bên dưới           |
| M2 FRAME / cold | board-frame-port, discussion-frames       | Upload/bind/read/release, durable allocation/ref, bootstrap và sweeper | Mongo test + object double; private R2/OS crash còn mở                     |

Không copy DISCUSSION thành engine thứ hai. Chỉ mở frame boundary cho ACTIVITY
với phase/deadline check, giữ UI board khi nguồn dừng và tách cache theo roundId.
Giữ runtime/sequence/undo/clear/CAS/budgets, media/controller/audio ownership và
M2 provider hiện có.

## D–H. Source, quyền, frame và round/host lifecycle

ACTIVITY chỉ resolve SCREEN PUBLISHING cùng group qua M3/share lease; không
fallback MAIN. M4 cấp context có roundId/deadline và chỉ cho host vào đúng help
target. Mỗi start sinh group UUID mới, không tái sử dụng groupId; boardId và
source generation/version giữ context riêng. Không thêm schema/epoch song song.

FRAME prepare/read/commit/resume recheck server context, group, call/audience/
policy, phase và deadline. Commit kiểm lại sau I/O. FROZEN vẫn giữ ảnh/nét khi
source dừng, source đổi không gán nét sang nguồn mới. Resume đóng đúng frame;
không có nguồn hiển thị no-source. MAIN vẫn LIVE only. Client round fence hủy
snapshot đang chờ và không phát lại write cũ sau đổi lượt.

API tests dùng hai ACTIVITY đồng thời: PNG riêng, peer cùng nhóm nhận cùng
frame; nhóm khác/host MAIN không GET được, không nhận ink; forged begin/commit
bị deny. Host help A → B thu GET A, leave help thu B; không xóa frame nhóm.
Owner tự về MAIN làm nguồn dừng nhưng shared frame còn; vào lại phải qua M4 và
GET mới. Hết lượt thu scope và reject staged commit/join, lượt sau có frame mới
không bị sweep cleanup lượt trước tác động.

Partial-start không cấp GROUP trước atomic commit; FRAME boundary deny STARTING/
ENDING/GUIDANCE của ACTIVITY. Cancellation/host transfer/election/restore dùng
M4 hiện có, không triển khai lại. Test board mới không tự chứng minh mọi race
host election hoặc partial-start cùng storage thật; cần review/tích hợp tiếp.

## I–K. Cleanup, cold invalidation và isolation

`main-runtime.cleanup.board` đã nối board.revoke, artifact closer, download
closer và FRAME cleanupPending vào revocation/reconnect/end adapters. Expiry
dùng lifecycle M4 thật, không tạo timer riêng. Actor-only revoke giữ shared ref;
scope close khóa dữ liệu rồi đánh dấu DELETE_PENDING cho sweeper. Physical bytes
pending không đồng nghĩa còn quyền GET hoặc ACK luôn pending.

Cold test chạy cho cả DISCUSSION và ACTIVITY: prepare/upload/bind vào Mongo,
đóng admission, chạy session bootstrap/reconciler, xác nhận readiness barrier,
allocation DELETE_PENDING, bind cũ rejected, GET deny, sweep dọn và canary giữ.
Đây là bootstrap/provider integration, **không phải kill/restart OS process hoặc
R2 thật**. Không đọc/in credentials, reset/seed/migrate DB người dùng.

## L–O. Files và kiểm tra

- Server board runtime: mở ACTIVITY FRAME với server phase/deadline gate.
- Web RoomShell/hook: giữ FROZEN khi source mất, no-source state, round cache fence;
  FRAME GET retry tối đa hai lần khi 503 trong một deadline, abort khi đổi scope/help.
- Unit board/hook: lifecycle hai mode, source/ACL/deadline/stale snapshot.
- Integration group-board: hai nhóm/API/help/leave/rejoin/expiry/cold bootstrap.
- Browser harness: thêm `COLEARNIA_BOARD_ACTIVITY=1` để chạy hai nguồn/frame riêng.
- Contracts/runbook: [ACTIVITY board](../contracts/activity-boards.md), link từ
  DISCUSSION FRAME và local runbook; không đổi biến môi trường production.

Môi trường: Windows, Node 26.13.1, pnpm 11.5.2. Mongo replica test riêng trên
port 27135; harness tạo tên DB UUID và chỉ dọn đúng DB nó sở hữu. Provider object
double dùng private fixture key/bytes, không thay production R2 adapter.

| Lệnh / loại kiểm                          | Kết quả                                                                                  |
| ----------------------------------------- | ---------------------------------------------------------------------------------------- |
| `pnpm install --frozen-lockfile`          | PASS, không đổi lockfile                                                                 |
| `pnpm exec node --version`, `pnpm doctor` | PASS; đúng runtime, Docker engine có sẵn                                                 |
| `pnpm typecheck`                          | PASS contracts/server/web/integration/browser                                            |
| `pnpm test`                               | PASS 145 files, 1698 tests; 2 skip chỉ ca ACTIVITY trong bảng DISCUSSION                 |
| `pnpm build`                              | PASS; Vite cảnh báo chunk lớn hơn 500 KiB                                                |
| `pnpm media:smoke`                        | PASS native worker/Router Opus/VP8; không chứng minh browser/TURN                        |
| `pnpm check`                              | FAIL ở format file runtime hook ngoài task; harness PASS 55, skip 1 Windows, 169 sources |
| `pnpm lint`                               | FAIL 4 unused-vars trong cùng file runtime hook ngoài task                               |

`vitest run --config vitest.database.config.ts apps/server/test/group-board.integration.ts`
qua Node/CLI local, `COLEARNIA_DB_TEST_PORT=27135`: **10/10 PASS** ở lượt cuối.
MAIN board, ACTIVITY lifecycle và deadline integration: ba file còn lại PASS
trong lượt kiểm bốn file. Lint các file TypeScript thay đổi và `git diff --check`
đều PASS. Build/typecheck đã chạy lại sau delta retry GET.

Lượt regression ban đầu gặp hai vấn đề fixture: cold sweep đã dọn byte/ref nhưng
metadata deletion chưa xong khi maintenance khác đang sở hữu pass, và native
transport không có browser handshake chạm deadline 10 giây khi chạy đồng thời
unit toàn repo. Cold test vẫn assert document bị xóa/canary còn, chuyển sang chờ
bounded completion 5 giây thay vì coi một sweep coalesced là ACK. Chạy riêng
integration cuối đạt 10/10; không đổi native deadline, quota hoặc required gate.

File ngoài task được giữ nguyên:
`.github/modernize/.runtime/agent-hooks/guardModernizeDelegation.mjs`.
Không sửa gate, thêm ignore hoặc eslint-disable để làm xanh.

## Browser và giới hạn acceptance

Browser fixture dùng Chrome 4 profile/tài khoản synthetic, production composition,
Mongo thật, synthetic video qua WebRTC/local direct và object double. Không có
bằng chứng thiết bị thật, hai mạng hoặc forced TURN. Lượt sandbox bị timeout
Page.enable. Ngoài sandbox tìm được GET 503 khi hai nhóm cùng chiếm FRAME slots;
thêm retry GET hữu hạn, không tăng slot/pool, không retry lỗi quyền/context.
Năm unit API kiểm busy recovery, deny 403/409, abort backoff và trần retry PASS.

**Browser lượt cuối: PASS 1, skip 1 MAIN case không thuộc filter, 39.83 giây.**

```powershell
$env:COLEARNIA_DB_TEST_PORT='27135'
$env:COLEARNIA_BOARD_ACTIVITY='1'
$env:COLEARNIA_BOARD_BROWSER='C:/Program Files/Google/Chrome/Application/chrome.exe'
pnpm exec vitest run --config vitest.database.config.ts tests/integration/main-board-browser.integration.ts -t 'syncs ACTIVITY' --maxWorkers=1
```

Đã kiểm bằng UI: ACTIVITY chưa share không lấy MAIN; hai SCREEN riêng freeze
đồng thời; Alice/Bob nhận cùng frame, Carol khác frame; ink A tới Bob nhưng
không tới Beta/MAIN; decoded video vẫn tiến khi FROZEN; dừng SCREEN A hoàn tất
vẫn giữ frame ở Alice/Bob; Bob resume thấy no-source, Beta vẫn FROZEN. Ảnh
[Alpha](assets/scrum137/alpha.png) và [Beta](assets/scrum137/beta.png) chỉ chứa
tài khoản/video synthetic, không cookie/token/private frame của người dùng.
Snapshot/sequence/frame assertions là bằng chứng chính, ảnh chỉ minh họa UI.

## P–S. Review, điểm mở và PR

M4 review chính authority/help/deadline/cancel; M3 review source/capture/media;
M2 review FRAME/ref/cold startup. Chưa có mapping GitHub account theo các vai trò,
không tự gán reviewer giả hoặc đánh dấu Jira Done. Bàn giao S2-M5-06 kèm contract
và các test trên; chưa đủ nghiệm thu toàn SCRUM-137 khi thiếu R2/crash/
combined-load evidence và required gate còn lỗi ngoài task.

User đã yêu cầu tạo PR; chuẩn bị Draft PR để review kết quả và giới hạn thực tế,
không merge/deploy. Không có danh tính Co-Authored-By của agent do môi trường
cung cấp nên không tự bịa email/model.

## Sửa review P2 — 09/12/2026

Review [WANNAREST](https://github.com/Lightning1507/CoLearnia/pull/218#discussion_r4844647697)
chỉ ra `Boolean(stage || stream || board)` đẩy camera sang rail khi ACTIVITY
chưa có nguồn, kể cả chưa từng freeze. Hai regression test RoomShell dùng hook/
subscription FRAME thật và transport fixture tái hiện lỗi trước sửa: không có
`.live-call-grid-layout` trước share và sau Resume về no-source.

Tách quyền giữ board mounted khỏi quyết định layout. Drawing layer báo trạng thái
FROZEN từ snapshot lên RoomShell, gắn board key theo session/call/audience/round.
Stage lớn chỉ có khi có stage/stream hoặc frame hiện hành. Không có nguồn/frame
thì stage ẩn nhưng board vẫn nhận snapshot/event; camera giữ grid. Resume xóa
frame đưa về grid, frame tiếp theo vẫn mở được stage mà không remount subscription.
Đổi scope không mang trạng thái FROZEN cũ về MAIN. Không sửa ACL/storage/quota.

Kiểm thực chạy:

- 5 suite RoomShell (cũ + regression), group board, FRAME retry và round cache:
  **40 PASS, 2 skip theo mode**. Test mới còn kiểm DOM video/stream camera giữ
  nguyên, không gọi track.stop, board canvas/subscription giữ nguyên qua Resume,
  và nhận frame tiếp theo sau no-source.
- Browser command ACTIVITY ở trên: **PASS 1, skip 1 MAIN case ngoài filter,
  30.72 giây**. Thêm assertion camera grid trước share/sau Resume; giữ nguyên
  assertions hai nhóm/frame/ink isolation, video tiếp tục và FROZEN sau source stop.
- `pnpm --filter @colearnia/web typecheck` và integration tsconfig: PASS.
- ESLint 5 file code/test thay đổi và `git diff --check`: PASS.
- `pnpm check`: harness PASS 55, skip 1 Windows, 170 sources; dừng ở format
  `.github/modernize/.runtime/agent-hooks/guardModernizeDelegation.mjs` (exit 1).
  Giữ nguyên file runtime hook ignored ngoài task và gate.

Không chạy lại R2 thật hoặc OS restart trong delta bố cục này. Review/CI trước
sửa của reviewer không được dùng làm kết quả CI cho commit sửa mới.
