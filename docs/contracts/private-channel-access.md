# PRIVATE channel access — SCRUM-103

Nguồn nghiệp vụ: [messaging](../product/messaging.md#kênh-private-và-quyền-quản-lý--chốt-ngày-01112026). Implementation: `packages/contracts/src/private-channel-access.ts`, `private-access-service.ts`, `private-access-routes.ts`. Dùng shared Workspace coordinator, ACL, revocation và adapter M2/M4. Reviewer: M4; M2 cho upload/bind/download. [Provision và evidence](../runbooks/private-channel-access.md).

## HTTP và quyền

Prefix `/api/v1/workspaces/:workspaceId/channels/:channelId`, cookie session; PUT/DELETE kiểm Origin/CSRF. Tất cả response no-store, envelope API chung. Actor lấy từ verified session.

| Endpoint                              | Nội dung                                                                                                 |
| ------------------------------------- | -------------------------------------------------------------------------------------------------------- |
| GET `/access-grants?limit=20&after=…` | Metadata grant, channelRevision, nextCursor; limit ≤50                                                   |
| PUT `/access-grants/:membershipId`    | Thêm/cấp lại, body operationId +expectedIncarnation +expectedMembershipRevision +expectedChannelRevision |
| DELETE `/access-grants/:membershipId` | Gỡ, cùng body; 200 completed hoặc 202 pending                                                            |
| GET `/access-operations/:operationId` | Receipt cuối của actor đã gửi, hiện còn quyền quản trị; chỉ đọc                                          |

OWNER/ADMIN quản lý PRIVATE dù không có quyền nội dung; có thể thêm/gỡ chính mình. MEMBER, host thường và người ngoài không được quản lý. WORKSPACE channel không có mutation grant. Quản trị không cấp quyền đọc/gửi/event/file/LIVE. List chỉ trả membership/user ID, tên, incarnation/revision và GRANTED/REVOKING/REVOKED/STALE; không trả nội dung, email, fingerprint, token hoặc document DB nguyên bản. Cursor HMAC tách domain member-list, bind Workspace/channel/actor/membership incarnation; phân trang theo membershipId qua unique channel/membership index, không hứa snapshot. Mỗi page kiểm quyền lại; UI tải lại nếu các trang khác revision.

Membership đích phải ACTIVE, removedAt null, không có member REMOVE pending và đúng incarnation/revision. Stamp là CAS, không là authority client. Không hồi PRIVATE khi Workspace rejoin. Add/re-add cho đọc lịch sử CHANNEL còn lưu, không mở lại meeting/group đã đóng hay media/subscription cũ. Gỡ không xóa membership, tin nhắn hoặc file đã bind.

AUTH_REQUIRED theo auth lifecycle; thiếu quản trị FORBIDDEN, actor không còn membership hoặc kênh không hợp lệ NOT_FOUND. Stamp cũ/payload khác cùng operationId/PENDING trước đó trả CONFLICT. Không có runtime cleanup provider cho REMOVE mới trả DEPENDENCY_UNAVAILABLE trước ghi intent. Quá budget trả SERVER_BUSY. DB lỗi đã nhận diện trả DEPENDENCY_UNAVAILABLE; lỗi lập trình không đổi thành thành công.

## Commit, fence và recovery

Giữ unique grant `{channelId,membershipId}`. Grant bổ sung một optional `grantOperation`, gồm operationId unique trong collection, revocationId nội bộ UUIDv8 suy dẫn theo domain PRIVATE, fingerprint, actorUserId, target userId/incarnation, channel revision cutoff, action ADD/REMOVE, PENDING/COMMITTED/SETTLED và startedAt. Không là audit log/receipt history vô hạn. Khi receipt bị thay, GET cũ trả NOT_FOUND; không suy ra mutation chưa chạy. Replay cùng actor/payload còn receipt trả đúng kết quả; stale command không tự lấy revision mới hoặc tác động grant mới.

ADD mới vào grant vẫn hiệu lực ở cùng incarnation trả CONFLICT, giữ nguyên receipt/revision/issuance và upload đang hợp lệ; replay đúng operation vẫn trả receipt đã có. Chỉ cấp lượt mới sau revoke hoặc đổi incarnation. ADD transaction/CAS channel revision, ghi grant incarnation hiện tại và SETTLED receipt. REMOVE transaction ghi PENDING trên grant và tăng revision kênh; **mọi ACL grant read/list loại PENDING ngay**, kể cả restart trước khi cài RAM fence. Sau đó shared deny +upload fence +TEXT watermark +M4 revoke đúng target. Không chờ adapter/stream bên trong Workspace gate. Thu quyền bắt buộc được xác nhận mới CAS revokedAt +COMMITTED receipt cùng write. Read-back majority khớp đúng operation/fingerprint/incarnation trước repeat commit; lỗi/unknown không mở lại quyền.

Nếu transaction ghi intent REMOVE mất ACK do lỗi DB đã nhận diện, service đọc lại bằng majority ngoài gate, có maxTimeMS 5s. Chỉ receipt khớp Workspace/kênh/membership/incarnation, operationId, actor, action, fingerprint và cutoff revision của đúng yêu cầu mới được tiếp tục `drive()` ngay; không chờ sweep 15s và không ghi lại intent. Không thấy receipt tương ứng hoặc đọc lại lỗi vẫn trả DEPENDENCY_UNAVAILABLE, không suy chưa commit hoặc tự thu grant khác. Nếu PENDING đã tồn tại, ACL tiếp tục deny và recovery/retry dùng đúng receipt. Trạng thái trả về sau `drive()` vẫn theo ACK cleanup thật (pending hoặc completed), không suy majority read là đã thu kết nối.

`completed +cleanupPending:true` là quyền đã thu, cleanup phụ còn lại. Có thể cấp lại sau COMMITTED; không cần chờ byte/ref dọn xong. Receipt PENDING không được thay bằng ý định mới. Cleanup đã capture giữ watermark/generation riêng, không fence lại lượt quyền mới. Recovery sweep 15s, tối đa 16 rows và ngân sách 5s/sweep, không chồng; một lượt captured cleanup round-robin trước page DB. Query maxTimeMS 5s, tối đa 16 drives in-flight; shared queue/ledger có budget hiện hành. SETTLED +không active/pending tasks mới release TEXT fence và coordinator entry; provider thiếu release giữ entry fail closed, không evict unresolved để tăng capacity. Auth và membership retirement giữ miền riêng.

Receipt cuối không là ledger artifact vĩnh viễn. Sau process restart, các resource RAM cũ đã mất; grant PENDING vẫn deny từ DB, COMMITTED có revokedAt. Adapter cold invalidation của kho/artifact vẫn là trách nhiệm provider; không hồi tài nguyên theo receipt.

## Upload, nội dung và phạm vi

Consumer nhận `channelAccessSnapshot.privateGrantRevision` optional: issuance watermark của grant PRIVATE hiện hành, từ server; legacy grant chưa có receipt là 0. Channel.revision tiếp tục là global CAS/cutoff. Upload/bind PRIVATE chấp nhận stamp channel lúc reserve nằm trong [privateGrantRevision, channelRevision]; thay grant của người khác không phá upload, nhưng remove/re-add nâng watermark và chặn STAGED artifact cũ. WORKSPACE giữ so sánh revision như cũ. Upload fence hủy writer đúng user/channel trước commit; send transaction dùng ACL và bind hiện hành. READY attachment/lịch sử đã lưu vẫn theo ACL hiện tại, không xóa bởi revoke grant.

TEXT subscription/event bị thu đúng user/channel; LIVE thu ticket/pending/participant/native transport theo incarnation/cutoff/generation. Kênh khác, auth session và membership giữ nguyên. Group/board/meeting artifact đi theo registry M4 hiện có; native MAIN không chứng minh các consumer nhóm hoặc stream download đã được nghiệm thu.

M2 S2-M2-03 cần bind closer download/Range vào composition thực: chặn request mới, hủy stream đang chạy, không giữ gate trong lúc truyền byte. Byte đã tới client không thể thu hồi. Không dùng URL public dài hạn hoặc test subscription thay evidence stream. S2-M4-08 nhận các ca revoke thật trên build tổng hợp.

## UI

Quản lý kênh → Quản lý quyền truy cập (PRIVATE), list grant và picker member có phân trang. Gỡ có dialog/focus/Hủy; cấp lại và thêm chính mình dùng metadata membership hiện hành. Mutation không optimistic success; operation giữ trong QueryClient scope auth/expiry/Workspace/channel, không localStorage; prefix workspaces để auth lifecycle dọn cùng scope. GET đối soát tự động tối đa 4 lượt, sau đó kiểm thủ công hoặc gửi lại **đúng** operation. Đổi route không hủy công việc server đã nhận. Callback session/component cũ không cập nhật scope mới. Xác nhận mất quyền quản trị thì ẩn list/actions; nội dung TEXT mất quyền dùng cleanup/cache hiện có. Confirmed completed không giữ người dùng trong box chờ cleanup phụ.

503 hoặc GET receipt 404 không tự mở khóa hay xác nhận chưa commit. Người quản trị có thể chủ động chọn **Bỏ theo dõi và tải lại**, xác nhận cảnh báo yêu cầu cũ có thể đã chạy/còn xử lý và không bị hủy. Chỉ xóa attempt khỏi panel sau khi tải lại danh sách quyền thành công trong cùng phiên; lỗi tải lại giữ attempt. Không tự replay, không báo yêu cầu cũ thành công. Mọi ý định mới dùng revision hiện hành, server tiếp tục chặn stale/PENDING; bỏ theo dõi không thay quyền hoặc receipt phía server.

REMOVE dùng membershipId/incarnation/membershipRevision từ dòng grant GRANTED đang hiển thị; không phụ thuộc trang hoặc lỗi tải picker Workspace. ADD vẫn cần picker tải thành công và stamp hiện hành của member. Server luôn kiểm lại toàn bộ stamp và quyền tại mutation.
