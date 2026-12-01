# Chuẩn bị nhóm ACTIVITY

SCRUM-128 bổ sung bản chia nhóm trước khi bắt đầu hoạt động, dùng MAIN registry, participant authority và Workspace gate hiện hành. Nguồn nghiệp vụ: [group modes](../product/group-modes.md). Schema trong `packages/contracts/src/activity-draft.ts`.

Draft chỉ là cấu hình chuẩn bị: không tạo membership/group runtime, chuyển người, đổi policy revision, thu media hay bắt đầu đồng hồ. [Start/cancel và rejoin](activity-lifecycle.md) thuộc SCRUM-129; UI chuẩn bị nhóm thuộc SCRUM-121.

## Socket API

Actor lấy từ socket đã xác thực. Chỉ host hiện hành, còn kết nối và quyền LIVE, đang MAIN được đọc/lưu draft. Lưu chỉ trong phase GUIDANCE của phiên ACTIVE. Participant picker dùng `session.eligibility` đã có, bao gồm người hợp lệ đang DISCUSSION; Workspace member list và projection cùng scope không thay LIVE eligibility.

### `activity.draft.save`

Schema `activityDraftSaveInputSchema`; envelope chuẩn gồm requestId, sessionId, epoch, callGeneration và expectedPolicyRevision. Tạo mới gửi draftId/expectedDraftRevision là null; sửa gửi cặp ID/version đang có.

```json
{
  "requestId": "10000000-0000-4000-8000-000000000001",
  "sessionId": "000000000000000000000001",
  "epoch": "10000000-0000-4000-8000-000000000002",
  "callGeneration": 1,
  "expectedPolicyRevision": 7,
  "payload": {
    "draftId": null,
    "expectedDraftRevision": null,
    "durationMinutes": 30,
    "assignment": {
      "mode": "RANDOM",
      "participantIds": ["000000000000000000000002", "000000000000000000000003"],
      "groupCount": 2
    }
  }
}
```

RANDOM dùng Fisher–Yates với `crypto.randomInt`, phân toàn bộ tập được chọn đúng một lần; số người chênh tối đa một. groupCount nguyên từ 1 tới số participant đã chọn, nên không sinh nhóm rỗng. Không đặt cap số nhóm mới ngoài số participant hợp lệ và giới hạn payload/admission.

MANUAL thay `assignment` bằng:

```json
{
  "mode": "MANUAL",
  "groups": [{ "name": "Nhóm giải bài", "participantIds": ["000000000000000000000002"] }]
}
```

Host được sửa toàn bộ cấu hình trước start; có thể để người chưa phân ở MAIN. Mỗi nhóm có ít nhất một non-host còn quyền LIVE. ID không trùng trong hoặc giữa các nhóm, kiểm không phân biệt hoa/thường và chuẩn hóa chữ thường. Tên nhóm sau trim có 1–80 Unicode code point. Duration là số nguyên **1–120 phút**, chung cho lượt; không nhận deadline, pause hoặc extend từ client. Deadline thực do server chốt khi start.

### `activity.draft.get`

Schema `activityDraftGetInputSchema`: `{ requestId, sessionId, epoch, callGeneration, payload: {} }`, không gửi expectedPolicyRevision. Host đọc lại draft hiện hành; khi đã chuyển khỏi GUIDANCE, kết quả còn lưu được đánh stale. Host mới không được nhận cấu hình quản trị của host trước: get trả draft null, muốn chuẩn bị thì tạo mới. Member không được đọc draft ngay cả khi thuộc roster.

### ACK chung

Schema `activityDraftAckSchema`:

```json
{
  "requestId": "10000000-0000-4000-8000-000000000001",
  "data": {
    "status": "completed",
    "result": {
      "policyRevision": 7,
      "draft": {
        "draftId": "10000000-0000-4000-8000-000000000003",
        "draftRevision": 1,
        "preparedPolicyRevision": 7,
        "durationMinutes": 30,
        "groups": [
          { "name": "Nhóm 1", "participantIds": ["000000000000000000000002"] },
          { "name": "Nhóm 2", "participantIds": ["000000000000000000000003"] }
        ],
        "stale": false
      }
    }
  }
}
```

`draft: null` khi host chưa có bản chuẩn bị. ACK không có auth/access stamp, hash eligibility, group membership, round hoặc deadline. Đây là cấu hình quản trị, không phải grant vào nhóm.

## Version, stale và retry

- Mỗi lần lưu tăng draftRevision riêng; không tăng policyRevision cuộc họp. Hai lượt sửa cùng version thì chỉ lượt đầu thành công, lượt sau CONFLICT.
- Draft gắn host object và fingerprint của session/epoch, phase, policy revision, host identity và participant hợp lệ hiện hành cùng auth/access/generation/audience. Participant join/leave/disconnect, mất quyền hoặc đổi scope/host làm bản cũ stale; không tự loại người hoặc phân lại âm thầm. Mọi policy revision thay đổi cũng làm stale theo hướng bảo thủ.
- Get trả stale để UI hiển thị cần cập nhật. Host đọc eligibility mới rồi lưu lại cấu hình với expectedPolicyRevision mới và ID/version draft hiện hành; server kiểm lại roster. Stale không có nghĩa cấu hình đã bị xóa.
- Retry cùng requestId và toàn bộ payload không random lại hoặc ghi lại. Đổi nội dung cùng ID trả CONFLICT. Replay phiên bản đã bị thay thế trả phiên bản cũ với stale=true, không ghi đè bản hiện hành; client get lại trước khi tiếp tục.
- Bên SCRUM-129 phải dùng `createActivityDrafts.validateForStart(room, actor, draftId, draftRevision, gate)` trên cùng instance và Workspace gate ngay tại bước nhận start sau authority refresh. Hàm kiểm role/phase/ID/version/fingerprint rồi trả copy. Cấu hình hợp lệ ở ACK trước đó không chứng minh hợp lệ tại start; các await của start còn phải giữ transition token và kiểm lại theo contract của task đó. Chưa có socket start trong SCRUM-128.
- ACK quản trị đi qua delivery fence riêng: kiểm lại authority, socket/generation, host MAIN, fingerprint và draft identity dưới gate trước khi gửi. ACK đang chờ bị bỏ nếu người/host/quyền thay đổi hoặc có phiên bản draft mới; socket hợp lệ không bị ngắt chỉ vì bản trả lời cũ. Client timeout phải get/resync rồi đối soát, không tự coi save thất bại và tạo draft mới mù.

Lỗi: VALIDATION_ERROR cho duration/roster/field sai, PAYLOAD_TOO_LARGE khi request hoặc response vượt 16 KiB, FORBIDDEN cho sai host/participant không hợp lệ, CONFLICT cho phase/version/context stale, AUTH_REQUIRED khi chưa xác thực, SERVER_BUSY khi đầy admission, DEPENDENCY_UNAVAILABLE khi runtime/authority chưa sẵn sàng.

## Lưu trữ, giới hạn và bàn giao

Một draft hiện hành mỗi phiên; tối đa 128 room có draft và 512 replay trong process. Replay giữ 60 giây, đầy trả SERVER_BUSY. Đây là ngân sách RAM/admission, không phải giới hạn sản phẩm về số nhóm. Dữ liệu trả về được clone; lỗi kích thước không thay draft trước đó. Không thêm Mongo schema/index/env hoặc lưu bền draft; restart không khôi phục cấu hình hay quyền.

M3 nối picker, preview/edit, loading/error/stale vào SCRUM-121. Chưa thêm UI giả hoặc random demo vào app. SCRUM-129 nối validator với start, chốt deadline và lifecycle đóng DISCUSSION/chuyển nhóm; SCRUM-130 xử lý scheduler tự kết thúc tại deadline. PR SCRUM-128 không phụ thuộc implementation SCRUM-125; role/revision/authority tiếp tục làm draft cũ stale khi chuyển host.

Kiểm nghiệm thu có unit/registry và `tests/integration/activity-draft.integration.ts` dùng production composition, MongoDB test riêng và Socket.IO thật. Kiểm roster xuyên scope, balanced/manual/CAS, từ chối member, validation, scope/participation không đổi và ACK bị loại khi participant hoặc auth host đổi. Chưa nghiệm thu thao tác preview trên browser, chưa chạy ACTIVITY/media nhóm từ task này.
