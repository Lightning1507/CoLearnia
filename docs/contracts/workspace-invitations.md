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
