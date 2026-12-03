# SCRUM-103 — PRIVATE grant management

Ngày: 02/12/2026. Nhánh `feature/SCRUM-103-private-channel-access`, nền `origin/main` 18d5f0d. Working tree chưa commit/push/PR/deploy. Giữ nguyên thay đổi planning có sẵn.

## Đầu ra

- Contract/API/panel PRIVATE đã mount vào Workspace router/main và Quản lý kênh ứng dụng. OWNER/ADMIN quản lý độc lập quyền nội dung, thêm chính mình; server từ chối member/outsider, target incarnation/revision cũ và membership đang bị loại.
- Optional grant receipt bền, hai index, channel CAS, exact replay/read-back; shared durable PENDING deny qua restart, bounded recovery và retirement đúng capture. Internal cleanup UUID tách domain với operation client.
- TEXT/LIVE/active-upload fence dùng provider hiện có. Re-add không hồi tài nguyên hoặc STAGED cũ. privateGrantRevision giữ upload người khác hợp lệ khi channel revision thay đổi. READY history còn lưu theo ACL hiện hành. Cache/operation PRIVATE nằm trong lifecycle auth/Workspace và được dọn đúng scope.
- Script preflight/apply riêng cho operator; startup chỉ đọc. Chưa apply validator/index trên DB local/staging của người dùng.

## Kết quả cuối

| Kiểm                            | Kết quả / phạm vi                                                                                                                                                                                                                                   |
| ------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `pnpm check`                    | Exit 0: harness 55 tests /162 required source links và pins; prettier, eslint, types/build; 109 files /1348 unit và DOM tests đạt                                                                                                                   |
| Database integration            | 5 suites /48 đạt +1 ca R2 thật opt-in chưa chạy: private-access, private-access-runtime, attachment-upload, workspace-members-runtime, workspace-members                                                                                            |
| `pnpm media:smoke`              | Exit 0, native mediasoup worker/Router Opus/VP8; không chứng minh browser mic/camera/TURN                                                                                                                                                           |
| Chrome thật, web/API/DB fixture | Đăng nhập → Workspace → quản lý kênh PRIVATE khi chưa có grant → self-add → sidebar xuất hiện → dialog Hủy/Escape trả focus → gỡ → sidebar biến mất → re-add xuất hiện lại. Viewport 1414×820, không overflow ngang, kiểm bằng snapshot và ảnh thực |

DB test Mongo 8.0.16 replica set rs0, UUID database trên container không volume, loopback 27039; HTTP/Socket.IO/native media thật, storage object fixture. Một suite browser opt-in chạy riêng hoàn tất và tự dọn UUID DB; API 3107/web 5182. Không dùng MONGO_URI hoặc dữ liệu ứng dụng để seed/reset.

Các ca DB gồm: ACL/admin chưa có grant/self-add; stale membership; hai admin tranh revision; exact replay không gỡ grant mới; PENDING deny sau restart; recovery không phụ thuộc actor giữ role; completed+cleanupPending rồi re-add; capture watermark cũ không fence lại; cursor scope; mất response sau commit thật; provider chưa bind không nhận intent.

Ca consumer thật: thu PRIVATE LIVE đóng đúng native transport, subscription TEXT kênh khác còn nhận event; thu TEXT invalidates đúng subscription, auth/membership còn hiệu lực; re-add truy cập được. Upload/bind HTTP+DB: thay grant peer không phá bind, revoke chặn gửi, re-add không bind STAGED cũ, history đã bind đọc lại. Writer đang chạy bị upload fence abort, response 403, scratch dọn; DELETE_PENDING giữ quota khi chưa xác nhận xóa object, không lấy quyền đã thu làm bằng chứng byte đã xóa.

DOM regression gồm confirm/name, self-add/stamps, unknown response giữ operation/read-back không auto replay, completed+cleanupPending, hide list/actions sau confirmed denial và dọn cache PRIVATE/picker/operation khi mất Workspace, không dọn Workspace khác.

Lượt đầu kiểm có lỗi format/type/dependency effect, đã sửa và cổng cuối đạt. Lượt DB chạy cùng fixture browser trùng native port 40188, đã dừng fixture và chạy lại đủ 5 suites đạt. Timeout của test runtime do fixture tạo subscription trùng rồi invalidation đồng thời kích hoạt backpressure guard; đã sửa fixture kiểm event trên subscription hiện có, không bỏ guard hoặc tăng timeout.

## Giới hạn / bàn giao

- Download/Range consumer chưa có trong checkout nền: chưa chứng minh đóng stream tải thật. M2 S2-M2-03 phải nối hot closer/cold invalidation, giữ channel/user/generation; không dùng subscription thay evidence stream.
- R2 private thật chưa chạy. Artifact byte WRITING/DELETE_PENDING cần lifecycle/reconcile của provider M2; receipt grant không là ledger cleanup kho vô hạn. Chưa nghiệm thu group/board artifact, hai browser nghe/nhìn nhau, mobile/contrast, staging/hai mạng/TURN từ các test trên. M4 S2-M4-08 kiểm build tích hợp.
- Browser thật đã kiểm luồng quản trị một tài khoản; hai tài khoản/ACL/event/native được kiểm qua HTTP/Socket.IO. Không gọi fixture storage là kho R2 thật hoặc native media là camera/mic browser thật.
- Web build vẫn có cảnh báo chunk >500 kB hiện hữu; không chỉnh ngưỡng để che cảnh báo. Không log nội dung private/credential. Container test, API/Vite fixture, tab browser và sentinel đã dọn; không dừng dev server người dùng.
- Chưa chuyển Jira Done: cần review M4/M2, áp dụng preflight có kiểm soát và evidence consumer còn thiếu, checks/merge theo workflow.

## Sửa sau review trước commit

ADD mới cho grant còn hiệu lực cùng incarnation trả CONFLICT trước ghi, giữ nguyên receipt, grantedAt, Channel.revision và issuance watermark; exact replay vẫn trả receipt cũ. UI nhận diện grant đang hiệu lực trong trang đã tải và báo thành viên đã có quyền. Re-add sau revoke hoặc đổi incarnation vẫn được phép theo CAS/ACL hiện hành.

Regression DB kiểm cả receipt hiện hành và grant legacy chưa có receipt; HTTP upload → ADD thừa trả 409 → gửi attachment vẫn 201. Ca revoke/re-add tiếp tục chặn STAGED cũ. DOM kiểm không gửi ADD mới cho thành viên đã có grant. Năm suite DB chạy lại đạt 48, một ca kho R2 thật vẫn chưa chạy. Container test riêng đã dọn, không áp dụng migration lên DB ứng dụng.

Lượt `pnpm check` đầu sau sửa bị sandbox chặn bind loopback (`EPERM`); chạy lại nguyên lệnh với quyền loopback phù hợp, không sửa test/guard để né lỗi môi trường.

## Sửa theo review M4 trên PR #180

Đối chiếu comment `discussion_r4768866704` tại nền `bf705a5`: CLI `check` trước đây in `not ready` nhưng thoát 0. Nay trả exit 1 nếu index hoặc validator chưa sẵn sàng; chỉ trả 0 khi cả hai đạt. Giữ nguyên tính chỉ đọc và nhánh `apply` có xác nhận operator. Runbook ghi rõ exit status để chặn rollout khi chưa đạt.

Regression mới `apps/server/test/private-access-preflight.integration.ts` gọi đúng CLI bằng subprocess, Mongo 8.0.16 replica set test riêng, database UUID và container không volume tại loopback 27039:

- Thiếu cả index/validator, chỉ thiếu validator, chỉ thiếu index: exit 1.
- Chạy CLI `apply` thật trong database test rồi `check`: exit 0.
- Mỗi lần `check` đối chiếu collection metadata, index và grant trước/sau để xác nhận không ghi; `apply` không đổi grant.

Lệnh `COLEARNIA_DB_TEST_PORT=27039 pnpm exec vitest run --config vitest.database.config.ts apps/server/test/private-access-preflight.integration.ts apps/server/test/private-access.integration.ts tests/integration/private-access-runtime.integration.ts`: **3 suites /12 tests đạt**. Lượt đầu fixture mới có tên DB vượt giới hạn 63 ký tự, đã rút ngắn prefix và chạy lại đầy đủ; không đổi cổng kiểm hoặc bỏ assertion.

`pnpm check`: **exit 0**, harness 55 tests; format/lint/typecheck/build đạt, **109 files /1366 unit và DOM tests đạt**. Cảnh báo Vite chunk >500 kB vẫn còn. Container test đã dọn; không áp dụng provision lên DB local/staging của người dùng. Không sửa media runtime trong lượt này; kết quả không bổ sung bằng chứng R2/browser/TURN hoặc đóng các giới hạn consumer đã nêu ở trên.

## Sửa theo review M2 sau bản `ea5ca8a`

- `discussion_r4770964500` (P2): 503 vẫn giữ trạng thái chưa rõ; GET receipt 404 không tự xác nhận chưa commit. Thêm dialog **Bỏ theo dõi và tải lại** với lựa chọn tiếp tục theo dõi. Chỉ xóa attempt khỏi panel sau xác nhận chủ động và tải lại grant thành công trong cùng phiên; tải lại lỗi giữ attempt. Không hủy/replay lệnh cũ hay giả thu quyền thành công. Ý định mới lấy revision mới, giữ CAS/PENDING/ACL phía server.
- `discussion_r4770964520` (P3): REMOVE lấy stamp từ grant GRANTED đang hiển thị; picker chỉ phục vụ ADD. Picker lỗi hoặc chưa tải trang chứa member không khóa REMOVE. ADD tiếp tục bị khóa khi picker chưa sẵn sàng; list grant lỗi/stale vẫn khóa mutation.

`pnpm exec vitest run apps/web/src/features/channels/PrivateChannelAccess.test.ts`: **9/9 đạt**. Bốn regression mới kiểm REMOVE 503 → receipt 404 → tải lại thường vẫn khóa → hủy bỏ theo dõi vẫn khóa → xác nhận/tải lại thành công → ADD người khác với operation mới/revision mới; tải lại thất bại giữ attempt; phân trang grant/picker lệch; picker lỗi vẫn gỡ bằng đúng stamp grant. Không tự replay trong quá trình đối soát/bỏ theo dõi.

Lượt này chỉ sửa UI và mô tả contract; không thay server/DB/dependency/media. DOM dùng API mock, không là browser/API hoặc R2 thật. Các giới hạn tích hợp trước đó giữ nguyên; CI phải đối chiếu SHA mới sau push.

Kiểm toàn repo: `pnpm check` **exit 0**, 56 harness tests, **110 files /1371 tests đạt**, format/lint/typecheck/build đạt. `pnpm audit --audit-level=high` không báo vulnerability theo cấu hình audit hiện hành; `git diff --check` đạt. Lượt sandbox đầu bị `listen EPERM` tại loopback; chạy lại nguyên `pnpm check` với quyền phù hợp đạt, không sửa/bỏ test. Chưa chạy lại DB/browser/staging trong lượt UI này; CI tiếp tục chạy DB suite trên SHA mới.

## Resolve conflict với main ngày 03/12/2026

Merge `origin/main` tại `7cdab34` vào nhánh PR #180. Giữ cả PRIVATE service và invitation join ở entry/harness; dùng nguyên lockfile, override và patch mediasoup hiện hành từ main (`tar 8.0.5`, `ws 8.23.1`), không kéo lùi bản vá dependency. Không thay nghiệp vụ PRIVATE hoặc invitation.

- `pnpm install --frozen-lockfile`: đạt.
- `pnpm check:prepush`: exit 0; 56 harness tests, 111 files /1396 unit và DOM tests đạt; format/lint/typecheck/build và audit đạt theo cấu hình hiện hành. Cảnh báo Vite chunk >500 kB giữ nguyên.
- `COLEARNIA_DB_TEST_PORT=27039 pnpm exec vitest run --config vitest.database.config.ts apps/server/test/private-access.integration.ts apps/server/test/private-access-preflight.integration.ts tests/integration/private-access-runtime.integration.ts apps/server/test/attachment-upload.integration.ts apps/server/test/invitation-join.integration.ts apps/server/test/member-preflight.integration.ts`: 6 suites đạt, 43 tests đạt /1 skip R2 thật. Mongo 8.0.16 replica set tạm, không volume, chỉ DB UUID test; không dùng DB ứng dụng/staging.
- `pnpm media:smoke`: native worker/Router Opus/VP8 đạt; không thay bằng chứng browser/TURN.
- `git diff --check`: đạt. Chưa kiểm lại browser/staging/R2 hoặc gọi hai tài khoản trong lượt resolve; CI phải đọc trên SHA sau push.

## Sửa mất ACK intent REMOVE theo review M2 ngày 03/12/2026

Review `discussion_r4779893667` tại `1d83c50`: transaction đã commit PENDING nhưng mất phản hồi khiến service trả 503 trước `drive()`, nên request mới bị deny nhưng tài nguyên đang mở chờ retry/sweep mới bị thu.

Service nay đọc lại receipt bằng majority, có giới hạn thời gian, sau khi coordinator đã nhả gate. Chỉ receipt REMOVE khớp Workspace/kênh/membership/incarnation, actor, operationId, fingerprint và cutoff của đúng intent mới đi tiếp vào `drive()` ngay. Không ghi lại intent hoặc báo completed từ việc đọc thấy PENDING; kết quả vẫn theo ACK adapter. Không có receipt khớp hoặc đọc lại lỗi giữ DEPENDENCY_UNAVAILABLE và cơ chế deny/recovery hiện có. Không đổi schema, index, cấu hình hay adapter contract.

Regression dùng MongoDB 8.0.16 replica set test không volume, DB UUID riêng. Fault được đặt sau transaction thật ghi intent (không nhầm transaction ACL trước đó); TEXT/LIVE adapter của ca fault là fixture. Kiểm cả mandatory cleanup đạt/chưa đạt: adapter được gọi trước khi mutate trả về, không gọi recovery để khởi phát; intent chỉ tăng channel revision một lần, retry giữ revision, re-add không bị recovery cũ cắt. Ca không commit không thu receipt ADD cũ; ca majority read lỗi giữ 503/PENDING deny và recovery tiếp tục được. Không dùng các ca này thay bằng chứng mất ACK trên media/R2 thật.

`COLEARNIA_DB_TEST_PORT=27039 pnpm exec vitest run --config vitest.database.config.ts apps/server/test/private-access.integration.ts tests/integration/private-access-runtime.integration.ts apps/server/test/attachment-upload.integration.ts`: **3 suites đạt, 29 tests đạt /1 skip R2 opt-in**. Typecheck server, ESLint hai file TS và `git diff --check` đạt. Container test đã dọn; không đọc/provision/reset DB ứng dụng hoặc staging. Giới hạn browser/R2/TURN và consumer M2/M4 phía trên giữ nguyên.

`pnpm check:prepush`: **exit 0**, 56 harness tests, **111 files /1396 unit/DOM tests đạt**, format/lint/typecheck/build đạt; audit không báo vulnerability theo cấu hình hiện hành. Cảnh báo Vite chunk >500 kB còn nguyên. CI cần đối chiếu SHA sau push, không lấy lượt xanh trước thay bản sửa này.
