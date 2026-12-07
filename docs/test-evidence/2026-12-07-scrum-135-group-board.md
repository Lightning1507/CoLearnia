# SCRUM-135 — board LIVE nhóm và freeze intent

`source-s2-m5-03` · [SCRUM-135](https://faker1652005.atlassian.net/browse/SCRUM-135).
Kết quả sau review PR #214 nằm trong [báo cáo bổ sung](2026-12-07-scrum-135-review.md);
các trạng thái browser/Git bên dưới là ghi nhận của lượt trước.
Ngày kiểm: 07/12/2026, Asia/Bangkok (UTC+7), Windows, Node 26.13.1.
Working tree trên nhánh `feat/SCRUM-135-group-board-intent-review`, tạo bằng
`git checkout -b`, không tạo `.worktrees`. Baseline HEAD
`290d92d51834843ad2ade201e5642fe3e5732f22` (origin/main). Board foundation là
`31e919c` (PR #202); commit recording #211 được kế thừa nguyên trạng, không sửa
các file recording. Người dùng xác nhận tiếp tục bản SCRUM-135 có sẵn và giữ
riêng thay đổi ngoài task; các delta ban đầu đều thuộc board/intent.

## Lượt kiểm tiếp ngày 07/12 — kết quả hiện hành

Các ghi chép ở phần M–N về lỗi sandbox/pnpm và phần browser Page.enable bên dưới
là lịch sử của lượt trước. Lượt tiếp theo chạy lệnh với quyền môi trường phù hợp:

- `pnpm install --frozen-lockfile`: đạt, lockfile không đổi.
- `pnpm exec node --version`: v26.13.1; pnpm 11.5.2.
- `pnpm doctor`: đạt, Docker engine 29.9.2.
- `pnpm check`: **PASS**. Harness 55 đạt/1 skip Windows; 166 required sources;
  format/lint/typecheck/build đạt; unit 138 file/1614 test đạt (38.83 giây).
  Vite cảnh báo chunk lớn hơn 500 KiB, không sửa gate để bỏ cảnh báo.
- `pnpm exec vitest run --config vitest.database.config.ts apps/server/test/group-board.integration.ts apps/server/test/main-board.integration.ts --maxWorkers=1`:
  **PASS 4/4**, hai file, 51.39 giây.
- `pnpm media:smoke`: **PASS** native worker/Router Opus/VP8.
- Browser Chrome đã qua Page.enable, host và ba member đăng nhập/join được;
  một lượt vào được cả hai DISCUSSION nhưng chưa đạt bước board nhóm. Các lượt
  khác gặp nguồn/board MAIN chưa mount hoặc join nhóm chưa hoàn tất; có
  SERVER_BUSY/CONFLICT và tự reconnect. **FAIL**, chưa có bằng chứng group ink,
  intent và video liên tục đạt trong browser. Giữ nguyên assertions nghiệp vụ.
- Đã thử đọc Jira online: chuyển tới trang đăng nhập Atlassian, chưa đọc được
  description hiện hành. Không đổi trạng thái/comment Jira hoặc gửi tin nhóm.

Thay đổi lượt tiếp: browser helper chờ `aria-disabled`, kiểm membership kể cả
khi details bị đóng; bổ sung log readiness/mã lỗi đã lọc và cấu hình TTL/runbook.
Không ghi token/cookie/payload board private. Những sửa đổi cuối được kiểm gần
thay đổi trước commit; xem kết quả cuối tại phần R.

## A–C. Repository, dependencies và runtime tái sử dụng

| Provider | Contract / implementation / mount                                                        | Evidence trong lần kiểm này                                                   |
| -------- | ---------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------- |
| S2-M5-02 | Có schema, runtime, signaling và MAIN composition thật                                   | MAIN board integration đạt; unit regression đạt                               |
| S2-M3-01 | Có descriptor source/generation/revision, stage content rect và renderer                 | Native SCREEN trong integration đạt; browser nhận/giải mã hình chưa kiểm được |
| S2-M4-03 | Có group authority, DISCUSSION/ACTIVITY/help, scope transition và cleanup trong registry | Các ca group/source/help/leave/close qua production composition đạt           |

Không coi thiết kế là bằng chứng runtime. Đối chiếu nguồn hiện hành ở
[board](../product/board-collaboration.md), [quyền nhóm](../product/groups-media-policy.md),
[group modes](../product/group-modes.md), [FR-06](../product/functional-requirements.md)
và [contract bàn giao](../contracts/group-board-intents.md). File planning
`docs/planning/sprint-2-proposal.md` không có ở baseline; không dựng URL/snapshot
giả. Description Jira online chưa được đọc trong phiên; dùng prompt được giao
và canonical documentation hiện có.

Giữ runtime/log/sequence/receipt/preview/renderer của SCRUM-133/134. Không tạo
group membership store, board service độc lập, renderer hoặc media Consumer mới.
Thay đổi ở M4 registry chỉ chuyển peer selector từ MAIN cố định sang cùng scope
của actor đã được resolve. Các file ngoài board chỉ nối config/composition,
transport và stage, không sửa nghiệp vụ nhóm/media khác.

## D–F. GROUP LIVE, source và authorization

- Board state tách theo session/epoch/scope; snapshot/mutation đối chiếu scope
  hiện hành, không tin groupId/role/source owner do client khai.
- DISCUSSION dùng MAIN SCREEN nhưng context/nét/intent riêng. ACTIVITY chỉ dùng
  SCREEN thuộc group, thiếu nguồn trả SOURCE_CHANGED, không fallback MAIN.
- Member nhóm cùng vẽ; MAIN vẫn chỉ host hiện hành ở MAIN/GUIDANCE được vẽ.
  Undo chỉ nét của actor. Clear kiểm source owner còn trong scope hoặc host
  đã được M4 cấp quyền context; UI có confirmation và server recheck.
- Fanout lấy recipient hiện còn quyền cùng scope dưới gate, stamp riêng từng
  người; không broadcast nội dung nhóm ra session. Revoke/return MAIN không giữ
  quyền hoặc cache private; test hook kiểm cả packet cũ và StrictMode.
- Nét LIVE nhóm có expiresAt theo cấu hình tường minh, được sweep dọn; nét thường
  MAIN không bị áp TTL nhóm. Không chọn thời gian/fade production mặc định.

## G–H. Reservation, CAS, idempotency và expiry

`board.freeze.command` hỗ trợ BEGIN/CANCEL. Chỉ context GROUP, source/version và
actor còn quyền mới được reserve. Mutation đồng bộ dưới gate M4, không chờ I/O.
Hai BEGIN cùng context chỉ một winner; các group độc lập dù kế thừa cùng MAIN.
Retry nguyên command trả receipt, không tạo intent/sequence mới hay kéo TTL.
Cancel/expiry/source change/revoke/close vô hiệu đúng đời intent; callback cũ
không hủy reservation mới. Resolver/cancel revalidate quyền hiện tại, không bị
kẹt chỉ vì policyRevision tăng do thay đổi không liên quan.

BEGIN/CANCEL mới có event INTENT và sequence/version; snapshot có reservation
hoặc null. Không có frameId, upload/bind, FROZEN hoặc resume trong delta này.
Expiry là một phần sweep hiện có, không timer riêng cho mỗi intent. Registry,
stroke log, receipt và admission có trần; unit kiểm hết slot và giải phóng scope.

## I–J. Resolver, hot closer và cold invalidation

Production composition trả `resolveBoardIntent: ResolveBoardIntent`; DTO ở
`@colearnia/contracts`. M2 đưa server auth/socket cùng intent/context/owner đầy đủ,
lookup recheck authority/source/expiry thay vì chỉ nhận intentId. Integration
kiểm lookup đúng actor và từ chối host ngoài group. Sau I/O vẫn phải revalidate;
lookup này chưa cấp quyền frame commit.

Closer board được gọi qua cleanup M4 thật. Một người rời chỉ vô hiệu intent của
người đó, giữ nét chung. Đóng group chỉ kết thúc context đích; source/media nhóm
khác và MAIN độc lập. Source ended kiểm identity đầy đủ; stale callback không
xóa replacement. Kill switch dùng chung, không gọi stop track hoặc close media.

`boardIntentInvalidationSchema` giữ stable intent/operation, source/context,
epoch, owner, time và reason cho consumer cold workflow. Chưa tạo artifact bền
nên không thêm DB/journal giả. M2/SCRUM-136 phải persist identity/ref/state/ACK
cùng artifact và dùng BoardFramePort khi allocation có frameId; không dựa vào
map RAM sau restart. ACK artifact cleanup hiện hành vẫn quyết định pending hoặc
completed; cleanupPending=true không tự biến completed thành pending.

## K–L. Frontend và browser

RoomShell nhóm mượn source/stream hiện hành; dùng cùng StageCanvasOverlay và
renderer. Hook có scope/source/audience fence, snapshot gap recovery, clear cache
khi scope đổi và cleanup listeners. UI phân biệt giữ chỗ với hình đã dừng, có
cancel cho owner; không hiển thị FROZEN giả. Board không sở hữu media tracks.

Kịch bản mới trong `tests/integration/main-board-browser.integration.ts` dùng
4 profile browser độc lập, production composition, fake-device/local direct
WebRTC: MAIN host, hai người ở DISCUSSION A, một người ở DISCUSSION B. Có thao tác
vẽ hai chiều, kiểm ink/sequence không leak, begin/cancel, return MAIN và source end.
Fake-device/local direct nếu chạy đạt vẫn không là bằng chứng thiết bị thật,
hai mạng hoặc TURN.

**Lượt trước: BLOCKED.** Chrome và Edge đều timeout ở `Page.enable` trước khi
điều hướng vào ứng dụng. Lượt đầu helper không có deadline chạm timeout toàn ca;
đã thêm deadline command để báo lỗi đúng điểm, giữ nguyên assertion/hành trình.
Chưa có PASS cho browser UI, video/audio/camera liên tục hoặc browser multi-user.
Không đưa cookie/token hoặc nội dung private vào log.

Binary đã kiểm phiên bản: Google Chrome 158.0.8127.108 và Microsoft Edge
158.0.4370.61. Chưa quan sát được UI ứng dụng trong các lượt tự động này.

## M–N. Lịch sử kiểm trước lượt tiếp

pnpm cài sẵn báo 11.3.0, repo pin 11.5.2. `pnpm exec node --version`, `pnpm doctor`,
`pnpm --filter @colearnia/contracts build` và `pnpm check` qua pnpm đều bị chặn ở
bước tải package manager (`fetch failed`, exit 1). Không sửa pin, lockfile,
package.json, test gate hoặc ignore để bỏ qua lỗi. Node 26.13.1 trong
`node_modules/.bin/node.EXE` đã có; dùng chính runtime và CLI local để kiểm các
bước tương ứng độc lập. Đây không phải PASS của `pnpm check`.

| Kiểm                                                           | Kết quả thực                                               |
| -------------------------------------------------------------- | ---------------------------------------------------------- |
| Unit suite toàn repo qua Vitest local                          | 138 file, 1614 test đạt; 71.26 giây ở lượt cuối            |
| Group board + MAIN production integration                      | 4/4 đạt ở 2 file; 49.45 giây                               |
| TypeScript contracts/server/web + integration/browser tsconfig | Đạt; contracts build trước consumer                        |
| ESLint toàn repo, max-warnings=0                               | Đạt                                                        |
| Prettier toàn repo                                             | Đạt                                                        |
| Harness tests                                                  | 55 đạt, 1 skip symlink trên Windows; không có failure      |
| Harness sources/runtime                                        | PASS: 166 required sources/links/runtime pins              |
| Server build / Vite production build                           | Đạt; Vite báo chunk JS lớn hơn 500 KiB                     |
| Native media smoke qua tsx local                               | PASS worker/Router Opus/VP8; không chứng minh browser/TURN |
| Doctor qua Node local                                          | Node đúng target; Docker unavailable trong sandbox         |
| git diff --check                                               | Đạt tại lần kiểm                                           |
| pnpm check nguyên lệnh                                         | BLOCKED: fetch failed, exit 1                              |
| Browser Chrome/Edge                                            | BLOCKED: Page.enable timeout trước ứng dụng                |
| Hai mạng / forced TURN / C-25/C-50                             | NOT TESTED                                                 |

Các lệnh kiểm local, chạy tại root:

```powershell
& .\node_modules\.bin\node.EXE .\node_modules\typescript\bin\tsc -p packages/contracts/tsconfig.json
& .\node_modules\.bin\node.EXE .\node_modules\typescript\bin\tsc -p apps/server/tsconfig.json --noEmit
& .\node_modules\.bin\node.EXE .\node_modules\typescript\bin\tsc -p apps/web/tsconfig.json --noEmit
& .\node_modules\.bin\node.EXE .\node_modules\typescript\bin\tsc -p tests/integration/tsconfig.json --noEmit
& .\node_modules\.bin\node.EXE .\node_modules\typescript\bin\tsc -p tests/browser/tsconfig.json --noEmit
& .\node_modules\.bin\node.EXE .\node_modules\vitest\vitest.mjs run --maxWorkers=2
& .\node_modules\.bin\node.EXE .\node_modules\vitest\vitest.mjs run --config vitest.database.config.ts apps/server/test/group-board.integration.ts apps/server/test/main-board.integration.ts --maxWorkers=1
& .\node_modules\.bin\node.EXE .\node_modules\eslint\bin\eslint.js . --max-warnings=0
& .\node_modules\.bin\node.EXE .\node_modules\prettier\bin\prettier.cjs --check .
& .\node_modules\.bin\node.EXE --test scripts/check-harness.test.mjs scripts/architecture.test.mjs
& .\node_modules\.bin\node.EXE scripts/check-harness.mjs
& .\node_modules\.bin\node.EXE ./apps/server/node_modules/tsx/dist/cli.mjs apps/server/scripts/media-smoke.ts
```

Native fixture không bắt tay browser ICE/DTLS, nên transport chưa kết nối tự hết
deadline 10 giây. Ca DISCUSSION dài ban đầu gặp SOURCE_CHANGED khi fixture nguồn
hết hạn. Đã tách ca đồng bộ/CAS/resolver và ca lifecycle, publish sau roster,
loại một lần đọc authority lặp không cần thiết; giữ toàn bộ assertion và deadline
production. Chạy lại cùng MAIN integration đạt 4/4. MongoDB test do harness tạo
DB tên ngẫu nhiên và dọn đúng DB đó, không reset/seed/migrate DB người dùng.

## O–P. Phạm vi file và giới hạn

- Contracts: main-board, board-intent và export/test; không đổi schema DB.
- Server: board runtime/signaling/intent manager, config, composition; peer scope
  selector M4 và option/export trong integration harness.
- Web: board hook/layer/test, stage binding RoomShell và transport method MainCall.
- Config/docs: `.env.example`, Compose chuyển hai config tường minh, contracts
  index/handoff và evidence; browser scenario ở bộ test board hiện có.

`GROUP_BOARD_CONFIG_JSON` và `BOARD_INTENT_CONFIG_JSON` mặc định rỗng, cần team
review TTL trước rollout. Kill switch chung `MAIN_BOARD_ENABLED=false` tắt board
mà không dừng media. Còn cần review M3 (source/stage), M4 (authority/lifecycle),
M2 (resolver/cold workflow), browser evidence và cổng pnpm đúng môi trường.

## Q–R. Acceptance và Git/PR

| Nhóm tiêu chí                                                         | Trạng thái                                                             |
| --------------------------------------------------------------------- | ---------------------------------------------------------------------- |
| Group source/ACL/isolation, stroke/undo/clear, retry                  | PASS automated/unit/native integration trong phạm vi trên              |
| CAS/intent idempotency/cancel/expiry, stale identity và bounded slots | PASS automated; không phải nghiệm thu frame/FROZEN                     |
| M2 resolver và M4 closer qua entry thật                               | PASS native integration cho các ca đã nêu; consumer M2 chưa review     |
| Client cache/scope/sequence/StrictMode                                | PASS hook tests; browser chưa kiểm được                                |
| Media không bị ảnh hưởng trong UI thật                                | NOT TESTED; native smoke/transport còn sống chỉ là bằng chứng giới hạn |
| Cold byte/ref cleanup thật                                            | Ngoài artifact scope SCRUM-135; phải nối khi SCRUM-136 tạo file        |
| pnpm check                                                            | PASS ở lượt tiếp; xem kết quả hiện hành đầu tài liệu                   |
| Browser integration                                                   | FAIL ở lượt tiếp; chưa có bằng chứng group LIVE hoàn chỉnh             |
| Review M2/M3/M4 và acceptance                                         | Chưa đủ nghiệm thu                                                     |

Không đánh dấu SCRUM-135 Done. Nhánh mới được tạo bằng `git checkout -b`,
không tạo `.worktrees`. Quyền Git đã được khôi phục ở lượt tiếp; Git remote
truy cập được và browser GitHub đã đăng nhập. Chuẩn bị Draft PR để thể hiện rõ
browser còn lỗi; không merge/deploy. M3 review chính, M4/M2 review
contract/lifecycle; chưa có mapping tài khoản để request reviewer theo vai trò.
Tiêu đề:
`feat(board): implement group LIVE boards and freeze intent reservations [SCRUM-135]`.
