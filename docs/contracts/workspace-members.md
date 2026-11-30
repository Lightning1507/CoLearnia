# Thành viên Workspace — SCRUM-102

Implementation: `packages/contracts/src/workspace-members.ts`, `member-service.ts`, `member-routes.ts`. Một app process, shared coordinator/access policy/revocation của M1; không có policy/client authority hoặc runtime thứ hai. Consumer review: M4; M2 event/stream; PRIVATE/DM dùng metadata này nhưng kiểm lại ACL ở API đích. Xem [runbook và giới hạn evidence](../runbooks/workspace-members.md).

## API và quyền

Các đường dẫn dưới prefix `/api/v1`, cookie session HTTP hiện hành. PATCH/DELETE bắt buộc Origin +CSRF, body JSON giới hạn chung. Response `Cache-Control: no-store`, envelope `{data,requestId}`; lỗi `{error:{code,message},requestId}`. Actor không được gửi userId/role của mình để cấp quyền.

| API                                                   | Input                                                                                       | Output                                                                                                               |
| ----------------------------------------------------- | ------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------- |
| GET `/workspaces/:wid/members`                        | `after?`, limit mặc định 20, max 50                                                         | items +nextCursor; mỗi item userId, membershipId, incarnation, revision, displayName, role, canChangeRole, canRemove |
| PATCH `/workspaces/:wid/members/:uid`                 | operationId, expectedMembershipId, expectedIncarnation, expectedRevision, role ADMIN/MEMBER | MemberOperation; 200 khi completed                                                                                   |
| DELETE `/workspaces/:wid/members/:uid`                | Cùng target stamp, không có role                                                            | MemberOperation; 200 completed /202 pending                                                                          |
| GET `/workspaces/:wid/member-operations/:operationId` | Cùng actor/Workspace còn quyền quản trị                                                     | Receipt cuối/intent đã được actor này chấp nhận; không tự retry mutation                                             |

ACTIVE member xem list; OWNER đổi ADMIN/MEMBER hoặc loại người khác; ADMIN chỉ loại MEMBER; MEMBER không mutation. Cấm thao tác lên OWNER/chính mình. Role Workspace không là HOST của call. OWNER/admin quản trị không tự đọc PRIVATE/DM. List không trả email, passwordHash, auth/resume token, operation fingerprint hoặc metadata private. Avatar upload không thuộc task; UI dùng chữ cái tên.

Cursor HMAC domain member-list, bind Workspace/user/membership incarnation và vị trí `_id`; mỗi trang kiểm lại quyền, query bằng index Workspace/status/_id và batch Users, không N+1. List có thể thay đổi giữa các trang, không hứa snapshot toàn danh sách. UI dedupe membershipId, reload sau mutation, cursor sai scope/tamper trả VALIDATION_ERROR. Danh sách không là authorization cho lời mời/PRIVATE/DM.

Ví dụ PATCH:

```json
{
  "operationId": "b7d7b701-87dc-45d0-834a-4e6220102001",
  "expectedMembershipId": "000000000000000000000003",
  "expectedIncarnation": 1,
  "expectedRevision": 2,
  "role": "ADMIN"
}
```

Cookie không hợp lệ: AUTH_REQUIRED. Actor ngoài Workspace, REMOVED hoặc bị durable deny: NOT_FOUND. Actor đang trong Workspace nhưng không có quyền mutation: FORBIDDEN. Target stamp/revision cũ hoặc operationId khác payload: CONFLICT. Quá queue/operation budget: SERVER_BUSY; DB/provider/validator/index chưa sẵn: DEPENDENCY_UNAVAILABLE. Không tự lấy revision mới để ghi lại intent cũ. HTTP requestId là trace request, `operationId` UUID là identity nghiệp vụ ổn định khi replay; không dùng lẫn.

## Persistence và đối soát

Membership chứa tối đa **một** `memberOperation`: operationId unique còn lưu, fingerprint bind target/action/stamp/role, actorUserId, incarnation, revision lúc nhận, startedAt, action/role và state `PENDING/COMMITTED/SETTLED`. Không phải audit history hoặc ledger vô hạn. Chỉ operation cuối còn receipt cho GET; operation cũ bị thay thế trả NOT_FOUND. Caller không suy “không thấy receipt” là write chưa chạy; reload membership và giữ stale stamp, không tạo mutation thay thế mù.

- Role: transaction/CAS kiểm policy và stamp dưới gate, đổi role +tăng revision +receipt SETTLED cùng commit. Cùng role vẫn tăng **revision metadata** để retire operation/stamp cũ; không thay quyền nội dung hoặc gọi kick cleanup. Không tự đổi host call.
- Kick: persist PENDING đúng target trước tác động ngoài DB. AccessService và đường tạo kênh transactional dùng chung predicate PENDING như mất quyền nên restart không hồi quyền từ ACTIVE cũ, kể cả trước recovery cài fence RAM. Shared revocation cài runtime deny và fence messaging, LIVE invalidates pending/ticket và closes old media/resources. Adapter được chờ ngoài Workspace gate.
- Sau xác nhận thu quyền, CAS REMOVED/removedAt/revision+receipt COMMITTED cùng document write. Giữ grant PRIVATE cũ gắn incarnation cũ; resolver không chấp nhận nó khi rejoin incarnation mới. Không xóa lịch sử/file/user/authSession vì kick.
- Commit lỗi/unknown: shared persistence đọc lại đúng operation/fingerprint/incarnation trước repeat write. Không lấy REMOVED bất kỳ làm bằng chứng operation này đã commit. Không tự gỡ deny/cấp lại media. Recovery server không phụ thuộc tab/actor còn giữ ADMIN sau khi intent hợp lệ đã nhận.
- COMMITTED nghĩa thu quyền/commit đã xác nhận; SETTLED thêm xác nhận không còn cleanup phụ đang báo. Member persistence bật `commitAfterMandatoryRevocation:true` vì đã có durable intent/receipt và recovery; các caller cũ không bật giữ thứ tự commit bảo thủ, gồm logout/login replacement. `completed +cleanupPending:true` hợp lệ; không chặn điều hướng hoặc thế hệ membership mới chỉ vì byte/ref còn dọn. Watermark, incarnation và operation identity bảo vệ callback cũ. Receipt cũ vẫn mang incarnation cũ khi đã rejoin.
- Cleanup phụ được retry bằng operation/fence đã chụp, không ghi lại authority. Coordinator giữ và retry vòng tròn tối đa một membership cleanup mỗi sweep kể cả khi receipt cuối đã bị thao tác mới thay thế. Sau restart không có captured operation cũ thì không tạo fence mới lên incarnation đã rejoin; cleanup artifact bền vẫn cần cold invalidation của provider tương ứng, không suy receipt cuối là ledger vô hạn.
- Receipt ROLE: `permissionRevoked:false`, `pendingInvalidated:false`; đây là đổi quyền quản trị, không là membership revoke. REMOVE completed có hai cờ true. Pending không thông báo thành công.

Read-back/replay chỉ dành actor gốc hiện còn quyền quản trị trong Workspace. Khi actor mất quyền, foreground bị từ chối; background vẫn đối soát intent đã nhận. Một operation cũ không mở rộng mục tiêu sang incarnation mới. Consumer join/rejoin sau này phải serialize cùng Workspace gate và từ chối PENDING; re-add hợp lệ tăng incarnation, không tự hồi PRIVATE.

## Budget / runtime

Đối soát retirement không phụ thuộc việc đã gọi `retireMembership`: mọi record membership opt-in đã committed còn trong coordinator đều được chọn vòng tròn, kể cả cleanup đã xong. Vì vậy lỗi/mất ACK khi ghi COMMITTED → SETTLED ở foreground hoặc recovery không làm mất việc đối soát. Recovery cập nhật đúng membership/Workspace/user/operation/incarnation/revision rồi đọc lại majority; chỉ release khi receipt đó đã SETTLED hoặc receipt mới thuộc incarnation cao hơn hợp lệ. Update không match, thiếu document hoặc read-back lỗi không đủ để giải phóng fence. Không tăng revision lần hai, không gọi lại cleanup/fence đã xong, không đụng receipt hoặc tài nguyên thế hệ mới.

Giữ shared gate mặc định queue 64/key, wait 5s, process operations 1024. Member query maxTimeMS 5s, page ≤50; member cleanup work ≤16 in-flight. Shared revocation ledger/adapter có budget riêng, không evict deny unresolved để tăng capacity. Recovery mỗi sweep tối đa một cleanup đã capture rồi 16 rows DB, dừng giữa các row sau ngân sách 5s; một operation có thể dùng timeout bounded của adapter/DB riêng. Cursor recovery tiến qua các sweep, không bỏ đói rows phía sau; timer ứng dụng 15s, không tạo sweep chồng.

Đọc pending DB luôn chặn trước admission, kể cả trước khi adapter bind/recovery chạy. Bootstrap check membership validator/index trước mở member API/readiness. Trước khi ghi intent REMOVE mới, service kiểm cả cặp cleanup adapter TEXT/LIVE đã bind; thiếu provider trả DEPENDENCY_UNAVAILABLE, không ghi PENDING, không thu quyền bằng intent treo. List/đổi role vẫn dùng được theo quyền hiện hành; intent đã nhận trước đó vẫn được recovery sau bind. Adapter bound là điều kiện admission, không chứng minh provider đang khỏe hoặc cleanup thực tế đã hoàn tất.

Sau khi receipt SETTLED bền vững và mọi cleanup task đã kết thúc, member service gọi retirement cho đúng operation. Shared coordinator kiểm committed/opt-in/no-active/no-pending, yêu cầu messaging release đúng target/watermark rồi mới xóa record. TEXT sync giải phóng fence; send ledger wrapper giải phóng watermark tương ứng. Durable ACL vẫn từ chối người REMOVED; replay receipt SETTLED không tạo fence lại. Cleanup phụ hoặc retirement chưa xong giữ record và được retry bounded, kể cả receipt đã bị thay thế; không evict theo TTL hoặc áp dụng cơ chế này cho AUTH_SESSION. Port release optional để tương thích provider cũ; provider thiếu release giữ record fail closed ở capacity, cần triển khai retirement trước vận hành kick lâu dài. Khi thay adapter M2 phải giữ release của cả sync và send-ledger wrapper, không bỏ watermark bảo vệ thế hệ mới. Recovery không giữ gate trong lúc đợi browser hoặc stream byte. Shutdown ngừng sweep mới; unresolved intent còn DB cho restart.

UI list/Workspace quyền tự refresh mỗi 15s khi mounted; server ACL/fence áp dụng ngay, không đợi polling. Không hứa mọi control ở tab cũ phản ánh role mới trong cùng millisecond. UI giữ operation trong QueryClient scope user/expiry/Workspace, tự GET hữu hạn bốn lượt và cho kiểm lại; không lưu credential/call vào localStorage. Mutation không auto replay; “Gửi lại đúng yêu cầu” giữ operation và target stamp. Clear cache theo auth lifecycle hiện hành. Đổi route không hủy tác động đã commit ở server.

GET receipt 404 vẫn là kết quả chưa rõ, không tự xóa intent. Mutation/replay được server trả 404 thì dừng yêu cầu bị từ chối và tải lại targets; UI không tuyên bố thao tác trước đó đã hoàn tất hoặc chưa từng ghi. Không khóa vô hạn mọi thao tác vì một target đã bị người khác loại. Lỗi kiểm lại Workspace 5xx/network giữ component/query đã tải và báo thử lại; confirmed 403/404 trên Workspace đã mở dọn đúng cache/text scope, về picker với thông báo, giữ auth và Workspace khác. URL lạ trả 404 ban đầu vẫn có trang lỗi; auth 401 đi theo lifecycle phiên. Response của session cũ không điều hướng hoặc xóa cache phiên mới.

## Tích hợp tiếp

- SCRUM-103 tái dùng persistence/outcome/recovery pattern và shared deny; cần schema PRIVATE riêng, không dùng member REMOVE để gỡ một kênh.
- SCRUM-104/112 dùng member metadata/capabilities làm picker; DM vẫn recheck cả hai active memberships, không dựa role ADMIN hoặc call generation.
- M4/SCRUM-127 nối group revoke vào registry adapter đang dùng; chưa nghiệm thu nhóm chỉ vì MAIN integration đạt. M2 tải file/Range cần hot closer stream thực khi mở consumer; không lấy TEXT subscription làm bằng chứng stream thật đã đóng.
