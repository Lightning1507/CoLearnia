# SCRUM-102 — Danh sách thành viên, đổi ADMIN và loại thành viên

Ngày chuẩn bị: 29/11/2026; Quân duyệt và giao triển khai ngày 30/11. **Đã triển khai và sửa bốn findings trước commit trên `feature/SCRUM-102-workspace-members`, còn reviewer/consumer xác nhận và bằng chứng theo [runbook](../runbooks/workspace-members.md); chưa Done.** Mã người dùng gõ SCRUMT-102 được hiểu là SCRUM-102 / S2-M1-03 theo nội dung đính kèm. High; M1 thực hiện; M4 reviewer, M2 review thu event/stream. Không sửa trạng thái Jira, commit/push hoặc schema DB người dùng trong lượt triển khai. API và delta so với đề xuất ở [contract](../contracts/workspace-members.md).

## 1. Đầu ra và hiện trạng đã kiểm

Một lát cắt thực chạy: mở danh sách thành viên đúng Workspace → OWNER cấp/gỡ ADMIN hoặc OWNER/ADMIN loại đúng đối tượng → dữ liệu/quyền/UI cập nhật → tài nguyên đang mở của người bị loại ngừng trong đúng Workspace. API, UI, contract, reconcile và kiểm tích hợp cùng task, không chia riêng card chỉ viết schema/tài liệu.

- Local main `115037cd357953b51e8ecb3ceb0fedf01655256d`; remote main đã đọc bằng GitHub API là `6aecd6b1441cf27a48172965874a0a636c10bf4d`. Delta gồm PR #163 sidebar và #164 Workspace departure guard, không thêm member API. Không tự checkout/merge trong lượt lập kế hoạch. Khi triển khai phải bắt đầu từ main mới, giữ các thay đổi planning có sẵn.
- Có Membership unique Workspace/user, ACTIVE/REMOVED, incarnation/revision; index phân trang `{workspaceId,status,_id}`. Policy `changeRole/removeMember` đã cấm tự thao tác và OWNER; ADMIN chỉ loại MEMBER. `requireWorkspacePermissionHeld` trả membership đích từ DB.
- Có shared coordinator, deny barrier, `WORKSPACE_MEMBERSHIP` revocation và ports prepare/commit/reconcile. `createApplicationMainRegistry` thực sự bind messaging +LIVE adapter trên cùng instance ở entry. Không lấy comment cũ “chưa bind” làm kết luận phải đợi M4.
- Router/UI hiện chưa có member list/role/kick. Audit hiện chỉ ghi tạo Workspace/kênh, **không là idempotency ledger**. Revocation ledger hiện trong RAM, không cung cấp phục hồi pending sau restart; business persistence/reconcile mới phải khép phần này, không gọi helper hiện tại là đủ.
- PR #165 / SCRUM-127 đang mở cho DISCUSSION lifecycle/eligibility; chưa coi đã merge hoặc nhóm đã chạy browser. PR #166 audio độc lập. SCRUM-102 phải công bố early interface để M4 nối revoke nhóm khi provider đó được bàn giao, không tạo runtime DISCUSSION thứ hai.
- Figma export có `WorkspacePeopleDialog` trong `docs/figma-ui/src/App.tsx`: tab Thành viên/Link mời, tên/role, cấp/gỡ Admin và xác nhận loại. Đây là prototype local-state, chưa có server ACL/reconcile. Chỉ lấy bố cục/hành vi tham khảo; UI ứng dụng dùng primitives/tokens hiện hành.

## 2. Quyền và ranh giới

| Actor                            | Xem danh sách | Cấp/gỡ ADMIN         | Loại MEMBER khác | Loại ADMIN khác | OWNER/tự loại |
| -------------------------------- | ------------- | -------------------- | ---------------- | --------------- | ------------- |
| OWNER còn ACTIVE                 | Có            | Có, chỉ MEMBER↔ADMIN | Có               | Có              | Không         |
| ADMIN còn ACTIVE                 | Có            | Không                | Có               | Không           | Không         |
| MEMBER còn ACTIVE                | Có            | Không                | Không            | Không           | Không         |
| Ngoài Workspace/REMOVED/mất auth | Không         | Không                | Không            | Không           | Không         |

MVP không chuyển OWNER hoặc tự rời Workspace trong task này. Role Workspace khác HOST của cuộc họp: cấp ADMIN không thành HOST, hạ ADMIN không mất quyền mic/camera/chat hợp lệ. ADMIN quản trị không được xem nội dung PRIVATE/DM ngoài quyền. User được kick vẫn đăng nhập và dùng Workspace khác; không revoke toàn bộ authSessions.

## 3. Contract API đề xuất để chốt cùng consumer

Schema strict trong contracts, tài liệu API có ví dụ và envelope hiện hành. Actor lấy từ cookie session server; mutation kiểm Origin/CSRF. ID sai/đích không được biết trả NOT_FOUND, thành viên biết Workspace nhưng thiếu quyền thao tác trả FORBIDDEN; stale trả CONFLICT, quá queue trả SERVER_BUSY. Không lộ token/email/hash/internal authorization trong lỗi/list.

| Endpoint dự kiến                                      | Input                                                                   | Đầu ra/hành vi                                                                                                                |
| ----------------------------------------------------- | ----------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------- |
| GET `/workspaces/:wid/members`                        | `after?`, `limit` mặc định 20, tối đa 50                                | Trang ACTIVE: userId, membershipId, incarnation, revision, tên hiển thị, role; quyền thao tác hiện hành từ server; nextCursor |
| PATCH `/workspaces/:wid/members/:uid`                 | role ADMIN/MEMBER, requestId, expectedMembershipId/incarnation/revision | Đổi role CAS, receipt/outcome xác nhận; không nhận OWNER                                                                      |
| DELETE `/workspaces/:wid/members/:uid`                | requestId, expectedMembershipId/incarnation/revision                    | Kick đúng membership đời cũ, receipt/outcome và trạng thái cleanup                                                            |
| GET `/workspaces/:wid/member-operations/:operationId` | Identity +đúng scope                                                    | Read-back đúng operation; không tác động mutation mới; actor còn quyền quản trị phù hợp, không lộ operation của người khác    |

Đường dẫn/field chi tiết là đề xuất triển khai, không khẳng định đã là schema canonical. Phân biệt HTTP requestId truy vết từng request với operation/request identity ổn định khi retry. Có thể dùng một requestId nghiệp vụ nếu khớp convention nhưng không đổi identity giữa các lần đối soát.

List sắp `_id` ổn định theo index; cursor ký, ràng buộc Workspace +actor/lần membership +loại query. Mỗi trang kiểm lại auth/membership/barrier, truy vấn Users theo batch cho trang, không N+1 hoặc scan cả collection. Token không là quyền. List không phải snapshot bất biến qua nhiều trang; khi mutation/remove/rejoin, UI tải lại và dedupe membership identity. Không thêm count toàn bộ hoặc tìm kiếm không có index. Selector PRIVATE/DM dùng API/model này, vẫn phải revalidate ở mutation đích; danh sách Workspace không cấp quyền nội dung.

Avatar chỉ dùng field public đã có nếu model hiện hành cung cấp; mặc định chữ cái tên. Không mở task profile/upload, không trả email mặc định vì list/picker không cần.

## 4. Thiết kế mutation và đối soát

### Đổi ADMIN/MEMBER

1. Vào shared User/Workspace coordinator đúng thứ tự; đọc lại auth, role actor, target ACTIVE cùng Workspace. So expected membership id/incarnation/revision, xác nhận target không OWNER/không chính mình.
2. CAS/transaction đổi role, tăng revision và lưu receipt cần thiết. Cùng role tại revision hiện hành không đổi quyền nghiệp vụ nhưng vẫn tăng revision metadata để retire stamp/operation cũ; cùng operation khác payload trả CONFLICT. Request cũ không tự lấy revision mới để ghi tiếp.
3. Quyền quản trị sau hạ ADMIN bị từ chối ngay ở server. Cập nhật/invalidate role projection và cache UI liên quan; dữ liệu quyền cũ không cấp quyền vĩnh viễn. Không gọi membership-kick adapter để đóng toàn call/chat chỉ vì role đổi. Test LIVE authorization có stamp revision cũ và cơ chế refresh/recheck để tránh vô tình làm gián đoạn nội dung còn được phép.

### Kick và retry

1. Prepare dưới gate: kiểm actor/target/revision hiện hành, chốt operationId +payload fingerprint +membership incarnation/revision bất biến. Ghi intent bền trước khi đi tới tác động ngoài DB; lớp access/admission xem intent đang thu quyền là deny. Lắp deny runtime trước cleanup; không để request đang chờ lọt vào bằng role cũ.
2. Dùng `accessRevocations.revoke` và ports hiện hành; không chờ adapter M4 khi đang giữ gate M4 cần lấy. Messaging fence chọn đúng watermark tài nguyên; LIVE invalidate pending ticket/join/ownership rồi đóng media/board/socket binding liên quan. Không disconnect socket dùng chung theo cả user nếu nó còn phục vụ Workspace khác; thu đúng subscriptions/call context.
3. Cleanup xác nhận tới mức cần cho thu quyền rồi commit CAS target REMOVED/removedAt/revision và vô hiệu PRIVATE cũ theo incarnation, lưu receipt trong cùng transaction thích hợp. Không xóa lịch sử TEXT/DM hoặc byte file vì một người bị kick. Rejoin tạo incarnation mới; grant PRIVATE cũ không dùng được.
4. Unknown commit: giữ deny, reconcile DB bằng operation identity/receipt trước repeat write. Cleanup lỗi: giữ deny, retry hữu hạn đúng operation/target, không tự mở media hay cấp lại quyền. Không dùng “target hiện đang REMOVED” làm bằng chứng chính operation này đã commit; không để callback cũ thu membership incarnation mới.
5. Read-back/retry tách khỏi route/màn đang mở, có giới hạn thời gian/số lần/backoff và nút kiểm lại; không giữ Workspace gate chờ vô hạn hoặc hứa tự retry mãi. Actor mất quyền giữa chừng thì không được gửi mutation mới; intent đã được server chấp nhận phải có đường reconciliation nội bộ tới kết quả an toàn, không tùy thuộc tab client còn mở.

### Persistence cần bổ sung trong task

Đề xuất lưu **một intent đang xử lý và receipt cuối có target/incarnation/operation fingerprint trên Membership**, cùng CAS cập nhật nghiệp vụ. Không tạo collection/ledger mới hoặc dùng auditEvents thay kho idempotency nếu chưa review. Receipt cuối không hứa lưu vô hạn mọi request; request ngoài cửa sổ chỉ được đọc lại/reject stale, không coi là mutation mới. Pending cũ được giải quyết trước khi cho operation khác thay thế hoặc rejoin tác động cùng target.

Trước code phụ thuộc, M1/M4 chốt field/validator, phạm vi dedupe, các trạng thái prepare/unknown/committed/reconciled và cách adapter đọc kết quả. Nếu mô hình embedded không đủ cho concurrency/budget đã nêu, ghi lý do để review lựa chọn khác trước khi thêm schema/collection. Cập nhật preflight/index/runbook/validator bằng thay đổi được review; **không tự migrate/reset DB người dùng trong lượt triển khai**.

Cold start phải phát hiện intent chưa kết luận trước admission/ready, dựng lại deny và đối soát theo cùng target. Không giữ RAM-only pending rồi sau restart cấp lại quyền chỉ vì DB membership còn ACTIVE. Quét theo batch/queue giới hạn, không tải mọi membership lên RAM. Thay đổi query/index nếu cần là delta cụ thể của task, kiểm DB test riêng trước hướng dẫn áp dụng. S2-M1-04 dùng lại reconciliation này; không viết helper riêng cho PRIVATE.

ACK công khai phân biệt **pending / completed** và các xác nhận thu quyền. `cleanupPending=true` chỉ nói tài nguyên phụ/byte/ref còn dọn theo contract; không tự suy toàn operation chưa completed. Chỉ báo thành công khi authority/commit và phần thu quyền bắt buộc đã được xác nhận; phần dọn phụ không giữ người dùng ở dialog vô hạn.

## 5. UI và tích hợp ứng dụng

- Điểm mở “Thành viên” trong menu Workspace/shell thật; member cũng mở được danh sách. Panel/dialog responsive theo design system và mẫu Figma; tên, vai trò tiếng Việt, nhãn “Bạn”, danh sách/tải thêm và reload. Không nhúng tab link mời giả; phối hợp slot cho SCRUM-100 khi provider sẵn.
- OWNER thấy Cấp/Gỡ quản trị viên trên đích hợp lệ. OWNER/ADMIN thấy Loại theo policy. Server luôn quyết định cuối; UI nhận capabilities để hiển thị và tải lại khi quyền thay đổi, không lấy role client làm ACL.
- Confirm kick ghi đúng tên/Workspace và hậu quả: mất nội dung/kênh/tệp/LIVE tại đây, Workspace khác không đổi, PRIVATE cần cấp lại nếu rejoin. Không giả vờ đây là host bấm kết thúc: kick host là access revoked, M4 xử lý host lifecycle hiện hành, không chuyển thành voluntary end toàn phiên.
- Loading/lỗi/retry/empty/409 có trạng thái riêng; không optimistic “đã loại” hoặc đổi role trước khi có kết quả commit. Mutation pending khóa đúng dòng/operation, không khóa toàn ứng dụng; read-back theo intent gốc. Đóng dialog không đồng nghĩa hủy mutation server.
- Thành viên bị kick: ngừng nhận event/file/LIVE trong scope đó; clear dữ liệu Workspace đã mất quyền, điều hướng về danh sách Workspace và thông báo phù hợp. Giữ auth và Workspace khác; không đưa về đăng nhập nếu auth vẫn hợp lệ. Browser cũ không tự hồi PRIVATE sau rejoin.
- Request/list/operation response gắn Workspace +membership +UI generation; chuyển Workspace A→B không bị response A đến muộn ghi đè. Tái sử dụng guard đã merge PR #164 khi chuyển Workspace trong lúc gọi.
- Keyboard/focus/Escape, accessible labels/status/error và mobile dùng primitives hiện hành. Không thêm UI library hoặc copy nguyên App.tsx prototype/mock vào app.

## 6. Ma trận kiểm bắt buộc

| Nhóm ca      | Kết quả phải kiểm                                                                                                                                                                     |
| ------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| List         | MEMBER/ADMIN/OWNER ACTIVE, 0/1/nhiều trang, cursor sai/tamper/khác Workspace/khác actor; target tên trùng; không PII/auth fields, không N+1                                           |
| Role ACL     | OWNER promote/demote; MEMBER/ADMIN bị chặn; OWNER/self/đích Workspace khác bị chặn; ADMIN không tự nâng quyền; reload vẫn đúng DB                                                     |
| Concurrency  | Hai tab role/kick cùng revision, actor bị hạ quyền khi confirm mở, role↔kick↔rejoin, replay cùng/khác payload; stale không ghi đè                                                     |
| Kick runtime | Hai tài khoản thật đang TEXT/LIVE: bị kick không nhận/gửi/join mới, track và transport/subscription cũ đóng; Workspace khác và auth còn dùng được                                     |
| PRIVATE/DM   | Grant incarnation cũ vô hiệu; rejoin không hồi PRIVATE; DM kiểm cả hai memberships; không xóa lịch sử hoặc cấp admin đọc DM                                                           |
| Fault        | Adapter thiếu/lỗi/treo/late result, timeout trước/sau DB commit, ACK mất, read-back, process restart giữa prepare/cleanup/commit; fail closed và operation cũ không ảnh hưởng đời mới |
| Host         | Kick host phân biệt voluntary end; role Workspace đổi không tự đổi HOST; M4 xác nhận đường thu host/group scope với consumer nhóm khi đã bàn giao                                     |
| UI           | Loading/empty/error/stale/pending/completed+cleanupPending; keyboard/mobile; đổi Workspace lúc request chạy; quyền bị thu khi dialog mở                                               |
| Budget       | Cursor/query giới hạn, queue/coordinator đầy trả lỗi hữu hạn, reconcile/adapters không nhân vô hạn tác vụ; deny pending không bị evict để né giới hạn                                 |

Unit/contract/route kiểm input/ACL/identity/replay/late callbacks. Mongo replica set test riêng kiểm transaction/CAS/unknown commit/incarnation và startup recovery. Browser +backend thật kiểm member list/role/kick; TEXT event/hot closer và MAIN media dùng adapter thật hiện có. M2 bàn giao stream thật mới kiểm tải đang mở/Range bằng storage provider thật; khi stream/nhóm/board chưa được mở ở entry thì ghi consumer/ca chưa kiểm, không nhận fixture là bằng chứng. Không tuyên bố thu stream/group chưa tồn tại đã được nghiệm thu.

Lệnh dự kiến: build contracts trước consumer nếu đổi; Vitest gần thay đổi, DB integration config; typecheck packages; `pnpm check`; thay media/revocation runtime cần `pnpm media:smoke` và hành vi thật tương ứng. Native smoke không thay browser/TURN. Lượt hiện tại mới review/plan, chưa chạy các kiểm triển khai hoặc thay DB.

## 7. Trình tự và bàn giao

1. Từ main mới: chốt API/outcome/persistence và bảng ACL, nêu contract sớm cho M4/M2; giữ nhánh/working tree có sẵn. Nhánh đề xuất `feature/SCRUM-102-workspace-members` khi được giao triển khai.
2. List +cursor +UI thật; target/capabilities làm đầu ra dùng chung.
3. Role CAS +receipt +refresh quyền quản trị, hồi quy call/chat không bị ngắt khi vẫn được phép.
4. Kick intent/deny/cleanup/commit/reconcile/cold recovery; mount route và adapters tại entry, kiểm fault trước happy-path demo.
5. Nối UI outcome/target bị kick, chạy ma trận DB/browser/adapter thật, review M4/M2, bàn giao consumer. Có thể tách vài commit/PR dễ review khi được giao, không chia thành task Jira vụn.

Blocks theo kế hoạch: SCRUM-103 / S2-M1-04 PRIVATE; SCRUM-104 / S2-M1-05 DM UI; SCRUM-112 / S2-M2-07 DM API. Bàn giao selector/current membership incarnation, role capability, operation read-back/reconcile và revoke hook. Invitation/PRIVATE/DM phải kiểm quyền ở API riêng sau chọn người, không dùng cached member list làm authority. Gate SCRUM-132 tiêu thụ hành vi kick qua chuỗi tích hợp, không tự thêm dependency ngược.

Done sau AC/test/review/checks/merge và consumer xác nhận đầu ra phù hợp; ghi commit/build/môi trường/steps/result/chưa kiểm. Không đổi estimate/due date, không tính giờ WBS cũ thành remaining. Nền Sprint 1 được tái sử dụng, không đổi kết luận goal đã đạt.

## 8. Nguồn đã đọc và giới hạn

- Nội dung ticket người dùng đính kèm / S2-M1-03; [FR-02-06–07](../product/functional-requirements.md), [Workspace](../product/workspace-channels.md), [messaging](../product/messaging.md), [quyết định](../decision-status.md), [proposal M1](../proposals/m1-workspace-auth.md) mục API/ACL/ordering/thu quyền; endpoint proposal chưa là schema executable.
- [Architecture](../architecture.md), [model](../database/model.md), [lifecycle](../database/lifecycle.md), [API conventions](../contracts/api-conventions.md), [contracts](../contracts/README.md), [workflow](../ai/workflow.md), [brief](../ai/task-template.md).
- [Frontend standards](../design-system/frontend/README.md), [components](../design-system/frontend/components.md), [handoff Figma](../ui/figma-handoff.md), export WorkspacePeopleDialog. Không sửa prototype/Figma hoặc gọi là thiết kế đã publish mới.
- Đã đọc remote main SHA/delta và PR #165 bằng GitHub API chỉ đọc. Chưa đọc Jira có xác thực/status live, chưa merge main, chưa kiểm browser/DB/media runtime cho task này. Phần schema/persistence/outcome còn phải chốt theo đề xuất trên trước code phụ thuộc; approval kế hoạch không tự chứng minh runtime.
