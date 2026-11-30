# SCRUM-102 — bàn giao implementation 30/11/2026

Working tree `feature/SCRUM-102-workspace-members`, base `6aecd6b1441cf27a48172965874a0a636c10bf4d`. Chưa commit/push, chưa gửi review/đổi Jira Done. Các thay đổi planning có sẵn được giữ nguyên. [Contract](../contracts/workspace-members.md), [runbook/provision](../runbooks/workspace-members.md), [plan](../plans/scrum-102-workspace-members.md).

## Đã triển khai

- Strict member list/role/remove/outcome schemas và routes cookie/Origin/CSRF; server policy hiện hành, cursor scope/limit, batch tên, capabilities. UI member panel ứng dụng có phân trang, role/kick confirm, read-back pending/unknown, stale, session/Workspace scoping và accessible labels.
- Membership embedded intent/receipt, CAS/transaction, unique operation và recovery index; runtime deny +durable PENDING deny trong access-service. Shared messaging/LIVE adapter thực, không tạo cặp coordinator/barrier mới. Role update không gọi membership cleanup, không đổi HOST.
- Reconciliation hữu hạn server-owned, cold admission kiểm validator/index, identity/incarnation/fingerprint cố định; cleanupPending khác completed. Script provision explicit có check/apply và xác nhận, không tự migrate trong bootstrap.
- Bàn giao metadata/picker/reconcile cho SCRUM-103/104/112; các consumer phải recheck ACL riêng. M4 nối thêm DISCUSSION từ SCRUM-127 khi được bàn giao; không nhân bản runtime nhóm.

## Kiểm thực chạy

| Lệnh/phạm vi                                                      | Kết quả                                                               | Giới hạn                                                                                                                                           |
| ----------------------------------------------------------------- | --------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------- |
| `pnpm check`                                                      | Exit 0; 92 files /1168 unit tests; lint, format, typecheck, build đạt | Harness 55 tests, 153 source/links; không thay DB/browser/media evidence. Build còn cảnh báo chunk web lớn >500 kB, không tăng giới hạn/ẩn warning |
| `pnpm media:smoke`                                                | Exit 0; native worker/Router Opus/VP8 đạt                             | Không chứng minh mic/camera/TURN hoặc nhóm                                                                                                         |
| DB suites member +runtime +auth/media +Workspace/channel creation | 5 files; 98 đạt, 1 skip                                               | Ca skip cũ của create-workspace cần `COLEARNIA_DB_TEST_FAILPOINTS=1`; không bật failpoints trong lượt này                                          |
| DOM member panel                                                  | 13 tests đạt, nằm trong pnpm check                                    | jsdom, API giả; không là browser/layout thật                                                                                                       |
| Manual browser fixture                                            | API test đã khởi động/dừng sạch                                       | Không hoàn thành thao tác UI: browser inventory báo local access unavailable, native Chrome timeout; không gọi là browser pass                     |

Lệnh DB đã chạy:

```bash
COLEARNIA_DB_TEST_PORT=27027 pnpm exec vitest run --config vitest.database.config.ts apps/server/test/workspace-members.integration.ts tests/integration/workspace-members-runtime.integration.ts tests/integration/main-auth-media.integration.ts apps/server/test/create-workspace.integration.ts apps/server/test/create-channel.integration.ts
```

Mongo `8.0.16`, replica set rs0, container `colearnia-scrum102-test` ở lượt đầu và `colearnia-scrum102-fix-test` ở lượt sửa, riêng cổng loopback 27027, không mount volume người dùng. Mỗi suite tự tạo/drop DB `colearnia_test_…UUID` được sở hữu; container tạm đã dừng/xóa sau kiểm. Không chạy reset/seed/migration trên DB ứng dụng hoặc staging. HTTP/Socket tests cần loopback; lần sandbox báo EPERM đã chạy lại có quyền phù hợp, không bỏ test. Typecheck/format lỗi trong quá trình làm đã sửa và cổng cuối đạt trên phiên bản bàn giao.

### Ca mới có bằng chứng

- List phân trang đúng actor/Workspace/incarnation; cursor tamper/cross-actor bị từ chối, không auth field. OWNER role mutation, ADMIN/MEMBER bị chặn; admin kick MEMBER nhưng không OWNER/admin/self; receipt/replay/CAS và hai mutation cùng revision.
- Cleanup adapter giả lỗi giữ membership ACTIVE nhưng durable deny vẫn chặn qua instance service/coordinator mới; recovery bằng cùng target hoàn tất. Accepted kick tiếp tục khi actor bị hạ ADMIN; foreground read-back mất quyền bị chặn.
- Transaction callback lỗi thật rollback; lỗi được inject **sau real transaction commit** đọc đúng receipt, replay không tăng revision lần hai. Đây là lỗi phản hồi điều khiển, không tuyên bố đã tạo mất mạng thật hoặc chạy Mongo failpoint.
- Fresh validator absent/off làm member API unavailable. Provisioner check giữ nguyên schema cũ, apply chỉ validator/index trên DB test UUID, sau đó preflight đạt. Không thử script trên DB người dùng.
- HTTP cookie/CSRF thật: thiếu CSRF bị từ chối; kick invalidates TEXT subscription thật, closes native MAIN transport, chặn rejoin/resource mới, giữ peer ownership và auth session. Đổi ADMIN→MEMBER giữ transport cũ và cho media command mới với quyền hiện hành. Kick người đang làm HOST giữ participant còn lại, phân biệt voluntary end.
- Workspace khác vẫn mở được sau kick; membership tái nhập incarnation mới sống sau replay operation cũ. PRIVATE grant không được phục hồi bởi endpoint này; ACL incarnation hiện hành tiếp tục áp dụng.
- UI DOM: Hủy không POST, confirm giữ target/revision, không optimistic success, completed+cleanupPending không coi là pending, unknown response giữ operation để GET/read-back và conflict yêu cầu xác nhận mới.

## Còn kiểm/review trước Done

- M4 review contract, persistence/deny/recovery, role-vs-HOST và integration lifecycle; M2 review event/stream hooks. Reviewer/consumer chưa xác nhận chỉ vì code/test xanh.
- Browser thật: owner/admin/member, keyboard/focus/Escape, mobile/dark/light, stale/two tabs, navigate/logout và thiết bị thật. Công cụ chưa thực hiện được; unit/DOM không thay bằng chứng này.
- Stream file/Range/storage và group/board artifacts thật tiếp tục khi provider consumer được mở. TEXT subscription/native transport không chứng minh tất cả byte/ref của file/group đã dọn. Chưa kiểm TURN/hai mạng/năm người qua browser trong task này.
- Người có quyền review và áp validator/index lên môi trường chạy theo runbook; không downgrade build bỏ qua durable deny khi còn intent. Merge/commit/push khi được giao và checks/review hoàn tất; task chưa chuyển Done.

## Đối soát bốn findings trước commit

Cả bốn finding đã có regression thực chạy và đạt; chưa commit/push hoặc Done. Không thay đổi planning/Jira có sẵn, không apply DB ứng dụng.

1. **Mandatory revoke /cleanup phụ:** Member persistence opt-in commit sau hai xác nhận thu quyền và M2 fence/revoke completed; receipt COMMITTED trả completed+cleanupPending. Recovery dọn tiếp tới SETTLED, không ghi revision lần hai hoặc dựng fence mới lên incarnation đã rejoin. Coordinator giữ retry capture khi role operation mới thay receipt cuối; không hạ xác nhận thu quyền khi cleanup retry lỗi/timeout/đến muộn. Auth/logout/login replacement giữ thứ tự cũ, có unit và bộ MAIN auth/media 9 ca kiểm lại. Không đổi expectation cũ để ép pass.
2. **Target đã bị loại:** Server DB test xác nhận mutation stale trả NOT_FOUND và không ghi receipt/revision mới. UI xử lý mutation NOT_FOUND có contract như yêu cầu bị từ chối, tải lại targets và bỏ khóa thao tác; không tuyên bố yêu cầu trước đã hoàn tất. GET receipt 404 vẫn giữ unknown; proxy 404 không contract cũng giữ unknown. Retry mutation giữ nguyên identity/stamp.
3. **Polling lỗi tạm:** DOM kiểm 503/network giữ cùng component/input, không unmount connection owner hoặc xóa draft; có trạng thái thử lại, thành công sau đó bỏ thông báo. Không dùng lỗi mạng làm bằng chứng mất quyền.
4. **Confirmed scope loss:** DOM kiểm 403/404 sau khi Workspace đã mở về picker có thông báo; bỏ cache open/member/operation/channel và draft đúng scope, giữ auth/Workspace khác. URL lạ 404 ban đầu vẫn có trang lỗi; auth 401 đi theo session lifecycle, callback session cũ không điều hướng/xóa phiên mới.

Bổ sung sau review: 17 unit/DOM regression và 4 DB regression. `pnpm check` cuối exit 0: harness 55 +153 source/link pins, lint/format/typecheck/build và 1168 unit tests. DOM là API/component double, không phải browser. Mongo fault ACK có kiểm soát không phải outage mạng/DB thật. Shared runtime test dùng HTTP/Socket.IO/native media thật; các scope không mở artifact vẫn chưa nghiệm thu như giới hạn ở trên.

Log local: `/tmp/colearnia-scrum102-fixes-check-final.log`, `/tmp/colearnia-scrum102-fixes-database-final.log`. `pnpm media:smoke` native worker/Router Opus/VP8 đạt; lượt sandbox đầu bị EPERM IPC của tsx đã chạy lại có quyền phù hợp. Browser inventory vẫn báo unavailable; native Chrome timeout, không xác nhận layout/thiết bị/TURN. Container test tạm đã dừng/xóa. `git diff --check` đạt.

## Xử lý review M2/M4 trên PR #168 — 30/11/2026

Nguồn góp ý: M2 [durable deny](https://github.com/Lightning1507/CoLearnia/pull/168#discussion_r4735779389), [slot/fence](https://github.com/Lightning1507/CoLearnia/pull/168#discussion_r4735779398); M4 [admission thiếu adapter](https://github.com/Lightning1507/CoLearnia/pull/168#discussion_r4735784922).

- Tạo kênh TEXT/LIVE dùng chung predicate durable PENDING với ACL đọc; fresh coordinator chưa có RAM fence vẫn từ chối ADMIN bị kick trước khi ghi channel/conversation.
- Retirement nội bộ chỉ giải phóng membership record và đúng TEXT fence/send watermark sau durable completion và mọi cleanup/task kết thúc. Giữ unresolved, auth, provider thiếu release và thế hệ mới; retirement lỗi được retry bounded.
- REMOVE mới thiếu adapter TEXT/LIVE trả DEPENDENCY_UNAVAILABLE trước khi ghi intent; list/role vẫn dùng được, intent cũ giữ deny và recover khi bind provider.
- Thêm 4 unit regression, 3 DB regression; mở rộng ca DB send-ledger kiểm release đúng watermark, stale revoke bị blocked và pending send thế hệ mới vẫn commit. Mongo test giới hạn một slot/fence chạy bốn kick/rejoin tuần tự, replay không tạo fence lại và auth revoke kế tiếp thành công. Test lỗi adapter dùng fault có kiểm soát, không phải provider thật bị outage.

Kết quả thực chạy:

Hai suite DB member/send-ledger kiểm lại trên source cuối đạt 27 test. `pnpm media:smoke` đạt native worker/Router Opus/VP8; không thay bằng chứng thiết bị/TURN. Container test đã dừng và tự xóa sau kiểm. Harness kiểm lại sau cập nhật tài liệu đạt 55 tests, 153 source/link pins.

| Kiểm                                              | Kết quả                                                                                                    |
| ------------------------------------------------- | ---------------------------------------------------------------------------------------------------------- |
| `pnpm check`                                      | Exit 0; 92 files, 1172 unit tests; format/lint/typecheck/build, harness 55 tests +153 source/link pins đạt |
| `COLEARNIA_DB_TEST_PORT=27027 pnpm test:database` | Exit 0; 369 pass, 17 skip theo điều kiện hiện có; 29 files (27 pass, 2 skip)                               |
| `git diff --check`                                | Đạt                                                                                                        |

Lượt check đầu trong sandbox bị listen EPERM trên loopback; đã chạy lại với quyền mở cổng local, giữ nguyên test/guard. Build vẫn cảnh báo chunk web >500 kB. Log local: `/tmp/colearnia-pr168-review-check-final.log`, `/tmp/colearnia-pr168-review-full-db.log`. Mongo chỉ dùng container disposable `colearnia-scrum102-review-fixes`, không volume, DB UUID test tại 27027; không provision DB ứng dụng/staging. Không bổ sung bằng chứng browser, thiết bị/TURN hoặc file/board/group provider thật. M2 cần giữ `release` khi mở rộng wrapper revocation, M4 kiểm lại admission và cleanup contract; kết quả local không thay reviewer approval/CI của commit mới.

## Review bổ sung: mất phản hồi khi ghi SETTLED

M4 [phát hiện nhánh mất ACK SETTLED](https://github.com/Lightning1507/CoLearnia/pull/168#discussion_r4735938006): write đã thành công nhưng lỗi phản hồi khiến code chưa gọi retirement; record sạch không còn được recovery chọn. Đã sửa selector giữ mọi committed membership opt-in trong diện đối soát cho tới khi owner xác nhận settlement. Recovery đọc lại majority theo đúng target/operation/stamp trước release; chỉ chấp nhận SETTLED hoặc receipt mới thuộc incarnation cao hơn hợp lệ, không coi zero-match là bằng chứng hoàn tất.

Thêm 1 unit regression giữ clean record qua nhiều sweep khi owner chưa xác nhận. Thêm 2 Mongo regression cho foreground và recovery: write SETTLED thật rồi ném lỗi; xác nhận DB REMOVED/revision 1/SETTLED nhưng slot còn giữ; lỗi majority read tiếp tục giữ slot; khôi phục read rồi recovery tự giải phóng, không gọi lại LIVE cleanup, không cần browser replay; kick incarnation mới chạy tiếp trong budget một slot/fence. Kiểm gần thay đổi: 65 unit và 21 member DB tests đạt. Test double chỉ inject lỗi sau write thật hoặc chặn read, không là mô phỏng outage Mongo thực.

Kết quả lượt này: `pnpm check` exit 0, 92 files/1173 tests; full `COLEARNIA_DB_TEST_PORT=27027 pnpm test:database` exit 0, 371 pass/17 skip theo điều kiện hiện có (27 files pass/2 skip); `pnpm media:smoke` native Opus/VP8 đạt; `git diff --check` đạt. Log local: `/tmp/colearnia-pr168-settlement-check.log`, `/tmp/colearnia-pr168-settlement-full-db.log`, `/tmp/colearnia-pr168-settlement-db.log`. Không sửa schema, không provision DB ứng dụng/staging, không thêm bằng chứng browser/TURN. Các kết quả CI/366 tests bên dưới thuộc lượt sửa fixture trước đó.

## Resolve conflict với main `002d41b`

Hợp nhất main chứa DISCUSSION, ACTIVITY draft và audio mix vào nhánh SCRUM-102. Hai conflict tại `packages/contracts/src/index.ts` và `docs/contracts/README.md` được resolve bằng cách giữ đủ export/mục tài liệu của cả hai phía. Fixture auth/media tự hợp nhất vẫn giữ validator Membership canonical; không sửa business policy hoặc bỏ test. Planning có sẵn vẫn unstaged, không đưa vào merge commit.

`pnpm check` đạt 96 files/1250 tests, harness 55 tests/155 source-link pins, format/lint/typecheck/build đạt; native media smoke Opus/VP8 đạt. Full database/runtime đạt 376 test, 17 skip theo điều kiện hiện có (31 files: 29 pass, 2 skip). Build còn warning chunk web >500 kB, không thay ngưỡng. Không có thêm bằng chứng browser/TURN; không provision DB ứng dụng/staging. Log local `/tmp/colearnia-pr168-merge-main-check.log`, `/tmp/colearnia-pr168-merge-main-db.log`, `/tmp/colearnia-pr168-merge-main-media.log`.

## Main tiếp tục nhận PR #167 trong lúc resolve

Sau commit đồng bộ `002d41b`, main tiến lên `b8a258b` với upload riêng tư. Hợp nhất tiếp main mới, resolve hai file `main.ts` và mục lục contract bằng cách giữ cả member service/recovery và upload runtime/fence/start/stop. Export file-upload cùng workspace-members/DISCUSSION/ACTIVITY được giữ đầy đủ. Dùng `pnpm install --frozen-lockfile` theo lockfile mới; không đổi phiên bản dependency để xử lý conflict.

Thêm regression phối hợp: khi upload fence còn chờ writer drain, messaging revoke/persistence commit chưa chạy, membership record chưa được retire; sau drain mới commit rồi retire trong budget một slot, không gọi upload fence lần hai. Bộ access-revocation đạt 66 tests. Đây là unit với drain giả có kiểm soát; không thay bằng chứng R2/public HTTPS. Full `pnpm check` trên base mới đạt 97 files/1255 tests, harness 55 tests/156 source-link pins; native media smoke đạt. Lượt full DB chạy song song gặp 4 lỗi ACTIVITY fixture (socket disconnect/timeout/SERVER_BUSY), 382 pass/18 skip; không ghi là pass. Ca ACTIVITY kiểm riêng đạt; lượt full DB chạy riêng đang đối soát, log `/tmp/colearnia-pr168-merge-upload-db-final.log`. Không sửa timeout/assertion/guard để làm xanh.

## Sửa CI main-entry sau PR #168

Full CI database phát hiện fixture `main-entry.integration.ts` tạo index nhưng chưa áp validator Membership mới nên readiness đúng thiết kế vẫn 503. Fixture nay áp validator canonical với strict/error chỉ trên DB test được sở hữu, trước khi spawn entry thật; kiểm thêm GET members qua chính process đó cho cả send=false/true. Không sửa readiness production, tăng timeout, bỏ assertion hoặc tự provision trong startup.

Hai ca main-entry kiểm riêng đạt. Toàn bộ `COLEARNIA_DB_TEST_PORT=27027 pnpm test:database` chạy lại đạt: 366 pass, 17 skip theo điều kiện hiện hành (29 files: 27 pass, 2 skip). ESLint file thay đổi, server typecheck và git diff --check đạt. Log local: `/tmp/colearnia-scrum102-ci-database.log`. Các giới hạn browser/storage/provider đã nêu vẫn giữ nguyên.
