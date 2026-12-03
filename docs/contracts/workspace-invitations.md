# Link mời Workspace — SCRUM-100

Owner/consumer: M1; reviewer M4. FR-02-04, S2-M1-01; consumer S2-M1-02/SCRUM-101.
Nguồn nghiệp vụ: [Workspace](../product/workspace-channels.md), [model](../database/workspace-models.md).
Schema strict: `packages/contracts/src/workspace-invitations.ts`. Đây là contract quản trị đã nối vào main;
preview/accept và UI người nhận thuộc SCRUM-101, chưa được công bố là runtime trong task này.

## HTTP và quyền

Prefix `/api/v1/workspaces/:workspaceId/invitations`. Tất cả response `Cache-Control: no-store`,
envelope `{data,requestId}`; response requestId là trace, body operationId là UUID chống lặp.
Cookie session bắt buộc; mutation yêu cầu Origin và CSRF theo auth hiện hành.
OWNER/ADMIN ACTIVE hiện hành, không PENDING removal/deny. MEMBER trả FORBIDDEN 403;
người ngoài/Workspace không tồn tại trả NOT_FOUND 404; chưa đăng nhập AUTH_REQUIRED 401.
Mọi lần đọc/replay/đối soát vẫn kiểm quyền; role client không cấp quyền.

| Method/suffix                          | Body                             | Data                |
| -------------------------------------- | -------------------------------- | ------------------- |
| GET `/` (không slash cuối cũng hợp lệ) | Không                            | InvitationState     |
| POST `/`                               | `{operationId}`                  | InvitationOperation |
| DELETE `/current`                      | `{operationId,expectedRevision}` | InvitationOperation |
| POST `/regenerate`                     | `{operationId,expectedRevision}` | InvitationOperation |
| GET `/operations/:operationId`         | Không                            | InvitationOperation |

InvitationState là union strict:

- `{workspaceId,status:"absent",revision:null,token:null}`.
- `{workspaceId,status:"disabled",revision,token:null}`.
- `{workspaceId,status:"enabled",revision,token}`. Token là 43 ký tự base64url canonical của 32 byte.

InvitationOperation: `{operationId,status:"confirmed"|"unknown",current:InvitationState}`.
Không trả tokenHash/envelope/receipt/raw DB. `confirmed` xác nhận mutation hoặc no-op quan sát được;
`current` luôn là trạng thái hiện hành, không trả token đã superseded.

## Tạo, tắt, rotate và retry

- Một document/Workspace, unique workspaceId và tokenHash. Không TTL, hạn dùng hoặc giới hạn lượt.
- CREATE chưa có: sinh token và document revision=0. CREATE khi đang bật trả link đó, không ghi/rotate.
  CREATE khi đã tắt trả CONFLICT, người dùng phải chủ động tạo lại.
- DISABLE/ROTATE CAS revision của Invitation (không phải Workspace). Ghi thay đổi tăng revision một lần.
  DISABLE đã tắt ở đúng revision hiện hành là no-op; revision cũ vẫn CONFLICT.
- Hai admin cạnh tranh: chỉ một ghi thắng; người còn lại nhận 409. Không tự cập nhật revision rồi gửi lại lệnh.
- Receipt gần nhất nằm trong cùng document và transaction: operationId, actorUserId, fingerprint
  (Workspace/actor/action/expectedRevision đã chuẩn hóa), action, resultRevision. Không chứa token gốc.
- Retry đúng receipt/payload/actor trả kết quả hiện hành sau kiểm quyền, không ghi lại. Cùng operationId còn
  trong receipt nhưng payload/actor khác trả CONFLICT. Sau khi receipt bị thay thế, retry mutation cũ
  bị revision cũ chặn. Không cam kết lưu vô hạn lịch sử ID hoặc phát hiện mọi reuse ID với payload mới.
- CREATE trả link sẵn có và DISABLE no-op không ghi đè receipt của mutation trước. Mã thao tác mới là
  bắt buộc cho ý định mới. Không dùng UUID làm nguồn cấp quyền.
- GET operation chỉ xác nhận receipt gần nhất của đúng actor và đúng revision. Nếu không còn bằng chứng,
  trả `unknown` kèm trạng thái hiện hành, không suy là thất bại hoặc thành công. Không tiết lộ receipt actor khác.
- Commit timeout/mất response: trả lỗi an toàn (thường DEPENDENCY_UNAVAILABLE 503), không retry mutation
  trên client. UI ẩn link cũ và cho kiểm tra receipt hoặc chủ động tải trạng thái hiện hành trước thao tác mới.
  Tải trạng thái không là lời khẳng định lệnh cũ đã thành công. Restart không mất receipt trong MongoDB.
- Tắt/rotate không thay membership, PRIVATE grant, socket, call hoặc session đã tồn tại.

Ví dụ: đọc revision=2, gửi rotate `{operationId:<UUID>,expectedRevision:2}` -> enabled revision=3.
Admin khác gửi disable revision=2 ->409; revision=3 và token mới không đổi. Retry rotate ban đầu sau
restart -> cùng revision/token nếu receipt còn đó. Sau mutation tiếp theo ->409, GET operation ->unknown.

## Crypto, admission và lỗi

AES-256-GCM, hash SHA-256 trên 32 byte gốc, AAD `colearnia:invitation:v1:<workspaceId lowercase>`.
Khóa ổn định ngoài Mongo; mỗi encryption có token/IV ngẫu nhiên mới. Đọc lại kiểm GCM và hash;
thiếu khóa/sai envelope ->503, không âm thầm tạo link khác. Giữ keyId cũ trong keyring khi còn được dùng.
Thiếu config/collection/index hoặc validator receipt chưa đúng -> chỉ Invitation API không admission.
Không provisioning ở startup. Xem [runbook](../runbooks/workspace-invitations.md).

VALIDATION_ERROR 400 cho input không hợp lệ/field lạ; CSRF_INVALID 403; CONFLICT 409;
SERVER_BUSY 503 theo shared coordinator; DEPENDENCY_UNAVAILABLE 503 cho thiếu phụ thuộc/kết quả chưa rõ.
Không trả lỗi crypto/DB thô. GET lỗi transport/503 phải ẩn token cũ trên UI; không coi HTML/proxy404 là
xác nhận mutation thất bại. Không log raw URL/body chứa token hoặc JSON cấu hình khóa.

## Bàn giao cho SCRUM-101

Link browser: `<window.location.origin>/invite#token=<canonical token>`; UI dựng bằng URL API từ origin
hiện hành, không dùng Host do request tùy ý cung cấp. Fragment không gửi trong HTTP URL/referrer;
không đưa vào localStorage, analytics, query key hoặc evidence. SCRUM-101 phải lấy fragment rồi xóa khỏi
thanh địa chỉ phù hợp, giữ context qua auth mà không log token; gửi token trong POST body strict
`invitationPreviewInputSchema`. Không có endpoint preview/accept trong SCRUM-100.

Port `currentTokenHeld(workspaceId,token,held,session?)` trả invitationId/revision khi link hiện hành đang bật;
caller phải giữ Workspace gate, tự kiểm auth/Workspace và dùng cùng transaction khi accept (truyền session).
Port không cấp membership/PRIVATE hoặc chứng minh actor hợp lệ. Consumer cần phân giải tokenHash về
Workspace trong service riêng; giữ gate, kiểm lại token và Workspace trước commit để serialize với tắt/rotate.
Preview dự kiến chỉ tên Workspace/khả năng tham gia/membership hiện có; consumer chốt response schema và
mount endpoint trong SCRUM-101. Không dùng DTO quản trị chứa token làm preview công khai.

## Kiểm chứng

[Evidence SCRUM-100](../test-evidence/2026-11-30-scrum100-workspace-invitations.md) phân biệt unit,
HTTP/Mongo test thật và browser. Kiểm quyền, race, revision, restart/retry, mất ACK, token cũ và redaction.

## SCRUM-101 — preview, xác nhận và rejoin

Runtime mount `/api/v1/invitations` trong entry ứng dụng. Token chỉ đi trong POST body;
frontend nhận `/invite#token=…`, bỏ fragment bằng replace navigation trước khi mở form.
Không ghi token vào query key, log, đường dẫn API hoặc localStorage. Context tab gồm token
và lệnh đang đối soát được giữ trong memory/sessionStorage; đóng tab kết thúc lifetime.
Storage bị chặn dùng memory; reload khi đó cần mở lại link gốc. Hủy, hoàn tất hoặc bắt đầu
logout xóa context. Đổi tài khoản phải preview/xác nhận lại, không replay lệnh của actor cũ.

| POST             | Quyền / body                                                                                               | Kết quả                                                                                                                                                                   |
| ---------------- | ---------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `/preview`       | Optional auth; Origin + bootstrap CSRF; `{token}`                                                          | Chỉ workspaceId/name, invitationRevision và stamp/status membership của chính actor nếu có. Không tạo membership, không trả roster hoặc PRIVATE.                          |
| `/accept`        | Auth + CSRF; `{token,operationId,workspaceId,expectedInvitationRevision,expectedActor,expectedMembership}` | `{operationId,workspaceId,status:'confirmed',active}` sau commit xác nhận. Stamp null cho chưa có membership; nếu có gồm membershipId/incarnation/revision.               |
| `/accept-status` | Auth + CSRF; `{workspaceId,operationId}`                                                                   | Receipt của chính actor/session: confirmed hoặc unknown; active phản ánh incarnation hiện hành. Không cần token còn bật để đọc kết quả lịch sử; endpoint không cấp quyền. |

User → Workspace dùng chung coordinator với logout/kick/rotate. Accept kiểm lại User,
authSession, Workspace, token hiện hành và stamp trong transaction Mongo. Unique
membership pair bảo vệ đồng thời. ACTIVE giữ nguyên role/incarnation/revision; accept
chỉ ghi receipt. REMOVED tái dùng document, role MEMBER, incarnation/revision +1;
PENDING removal từ chối. COMMITTED còn cleanupPending không tự chặn incarnation mới.
Không sửa `memberOperation`, PRIVATE grant, room, group, media hoặc subscription cũ.

Membership bổ sung `joinReceipt` tùy chọn, một receipt cuối có operationId, fingerprint,
authSessionId, result incarnation. Không chứa token; select false và redact khi serialize
Mongoose document. Receipt cùng transaction với membership, độc lập receipt kick/role.
Replay đúng operation/fingerprint trả kết quả lịch sử, **không rejoin** sau kick. Receipt đã
bị thay không chứng minh lệnh cũ chưa commit; expected incarnation/revision ngăn lệnh cũ
làm sống lại membership REMOVED mới. Operation mới chỉ từ xác nhận mới của người dùng.

Mất ACK/503/transport hoặc commit chưa rõ: không UI success, không tự replay mutation.
Giữ operation cùng actor/session; người dùng kiểm status. Unknown vẫn unknown; có thể
preview mới, mở Workspace nếu hiện ACTIVE, hoặc chủ động bắt đầu lượt xác nhận mới
trên stamp vừa đọc. Link bị rotate/tắt khi auth phải bị từ chối; đọc receipt lịch sử
không đồng nghĩa chấp nhận token cũ cho thao tác mới.

### Provision / admission

Không có env mới, dùng key config của SCRUM-100. Không tạo collection/index mới.
Validator native `memberships` thêm optional `joinReceipt` với additionalProperties false.
Operator cần review/apply validator canonical qua quy trình provisioning hiện hành,
giữ nguyên dữ liệu và index; restart build sau áp dụng. Agent/test không áp dụng lên DB
người dùng. Join service fail closed nếu validator strict/error không đúng phiên bản;
invitation key/index và auth/workspace readiness vẫn bắt buộc. Member service cùng
validator cần chạy build tích hợp tương ứng. Trước rollback về build cũ phải review
validator tương thích với dữ liệu có joinReceipt; không xóa receipt/dữ liệu để làm xanh.

Queries có maxTimeMS 5s, unique tokenHash/workspace/member-pair và pool/gate hiện hành;
transaction dùng retry/deadline của database chung. Không mở client/pool riêng, không
scan roster hoặc nạp PRIVATE để preview. M4 review receipt/rejoin/cleanup incarnation;
G01 kiểm hai tài khoản đi browser thật qua auth → xác nhận → Workspace/kênh có quyền.

Operator chạy trên đúng build với `MONGO_URI` được cấp qua môi trường:

```sh
pnpm --filter @colearnia/server exec tsx scripts/member-preflight.ts check
pnpm --filter @colearnia/server exec tsx scripts/member-preflight.ts apply
pnpm --filter @colearnia/server exec tsx scripts/member-preflight.ts check
```

`apply` cần người vận hành gõ APPLY; giữ nguyên data, chỉ validator và hai index member đã
có từ SCRUM-102. Script chấp nhận chính xác baseline trước/sau memberOperation và trước
joinReceipt; validator tùy biến bị từ chối để review riêng. Apply không được gọi bởi startup.

`expectedActor` trong accept gồm userId/expiresAt của phiên đang hiển thị, chỉ làm stale
check, không làm nguồn identity/quyền. Server lấy actor từ cookie và từ chối nếu không
khớp; cookie đổi sang tài khoản/phiên khác giữa preview và click không được cấp membership
cho tài khoản ngoài ý định xác nhận. Frontend kiểm lại session khi nhận AUTH_REQUIRED.

### Hạn phiên và commit chưa rõ

Accept giữ hạn sớm hơn giữa context actor và `authSessions.expiresAt` đọc trong transaction.
Sau các lần đọc, trước ghi và sau ghi/cuối callback transaction đều kiểm lại thời gian
và shared auth deny. Hết hạn khi callback còn chạy ném lỗi trong transaction để rollback
cả membership và joinReceipt, áp dụng cả new/ACTIVE/rejoin REMOVED.

Nếu hạn phiên đi qua trong khi COMMIT hoặc lần đọc xác nhận sau COMMIT đang chạy, không
thể suy rằng dữ liệu chưa được ghi. API trả DEPENDENCY_UNAVAILABLE thay vì dùng lỗi auth
sau commit như một bằng chứng từ chối trước commit. Receipt đã ghi được giữ nguyên.
Client giữ operation cho mọi lỗi accept, kể cả 4xx, recheck session khi AUTH_REQUIRED;
không tự replay. Một phiên hết hạn không được dùng để đọc receipt: đăng nhập lại rồi
preview quyền hiện hành, mở Workspace nếu ACTIVE hoặc xác nhận lượt mới có stamp mới.
Receipt chỉ đối soát được khi actor/session gốc còn hợp lệ; unknown không chứng minh rollback.
