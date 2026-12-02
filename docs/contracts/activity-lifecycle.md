# Vòng đời ACTIVITY — SCRUM-129

## Phạm vi và entry

MAIN production composition gắn `activity.start`, `activity.cancel`, `activity.join` và `activity.leave` vào socket đã xác thực. Dùng cùng registry, Workspace gate, authority và cleanup adapters với DISCUSSION/media. Không tạo Workspace/channel hoặc Router riêng cho từng nhóm. UI tổ chức/tham gia nhóm thuộc SCRUM-121; scheduler tự kết thúc lượt theo [contract SCRUM-130](activity-deadline.md).

Start dùng [draft validator](activity-draft.md) trên cùng instance sau authority refresh. Draft chỉ là cấu hình; roster hợp lệ ở ACK save không thay kiểm tra tại start. Các thay đổi participant/scope/role/revision làm draft stale, yêu cầu host đọc và lưu lại trước khi start.

## Socket API

Schema tại `packages/contracts/src/activity-lifecycle.ts`. Tất cả command dùng envelope strict:

```json
{
  "requestId": "10000000-0000-4000-8000-000000000001",
  "sessionId": "000000000000000000000001",
  "epoch": "10000000-0000-4000-8000-000000000002",
  "callGeneration": 1,
  "expectedPolicyRevision": 7,
  "payload": {}
}
```

| Event             | Payload                      | Actor và điều kiện                                                                               |
| ----------------- | ---------------------------- | ------------------------------------------------------------------------------------------------ |
| `activity.start`  | `{ draftId, draftRevision }` | Host MAIN, ACTIVE/GUIDANCE; draft/roster/authority còn hợp lệ, chưa có start pending.            |
| `activity.cancel` | `{ roundId }`                | Host MAIN; đúng lượt STARTING/đang hủy chưa hoàn tất. Không dùng để kết thúc ACTIVITY đang chạy. |
| `activity.leave`  | `{ roundId, groupId }`       | Member đang đúng ACTIVITY của lượt còn hạn; chỉ rời chính mình về MAIN.                          |
| `activity.join`   | `{ roundId, groupId }`       | Member MAIN được phân đúng nhóm còn mở, cùng lượt còn hạn. Host phải đi qua luồng hỗ trợ riêng.  |

Không nhận actor/participant cần chuyển, roster mới, deadline hoặc duration từ start/join/cancel. Duration 1–120 phút lấy từ draft đã kiểm; server xác lập round ID và deadline một lần khi nhận start. Lệnh không đúng role/quyền bị FORBIDDEN, sai phase/round/revision/context bị CONFLICT, runtime/closer chưa sẵn sàng trả DEPENDENCY_UNAVAILABLE hoặc giữ operation pending sau khi đã nhận.

ACK `activityLifecycleAckSchema`:

```json
{
  "requestId": "10000000-0000-4000-8000-000000000001",
  "data": {
    "status": "completed",
    "result": {
      "round": {
        "roundId": "10000000-0000-4000-8000-000000000003",
        "deadline": "2026-12-01T08:30:00.000Z"
      },
      "serverTime": "2026-12-01T08:00:00.000Z",
      "outcome": "STARTED",
      "policyRevision": 9,
      "cleanupPending": false
    }
  }
}
```

`outcome`: STARTING, STARTED, CANCELLING, CANCELLED, JOINED hoặc LEFT. `status=pending` chưa xác nhận chuyển scope; `completed` có thể còn byte cleanup. CANCELLED hoàn tất nghĩa là lượt khởi tạo đã bị hủy; không hiển thị thành hoạt động đã bắt đầu. ACK chỉ mô tả operation, không cấp quyền media/chat/board.

## Start, cancellation và race

Lỗi thu quyền hoặc timeout của một lần cleanup bắt buộc được ghi nhận cố định cho lượt start trước khi retry. Lượt chuyển sang CANCELLING; kết quả đến trễ hoặc retry thành công chỉ hoàn tất hủy, không đưa lượt trở lại STARTED. Riêng `permissionRevoked=true`, `pendingInvalidated=true` nhưng `cleanupPending=true` chỉ là byte cleanup còn lại và không tự hủy start. Maintenance giữ deny và record khi refresh authority ném lỗi, báo DEPENDENCY_UNAVAILABLE, xoay record và tiếp tục các Workspace độc lập trong budget.

1. Dưới Workspace gate, kiểm host/draft/roster và tài nguyên đang transition. DISCUSSION đang có operation chưa hoàn tất khiến start CONFLICT; không ghi đè reservation của operation khác.
2. Chuyển phase ACTIVITY_STARTING và khóa DISCUSSION. Tạo nhóm mới ở trạng thái chưa cấp quyền; thu SCOPE của các DISCUSSION và PARTICIPANT_SCOPE của người được phân hoặc đang ở nhóm cũ. Giữ snapshot identity/generation/audience cho mỗi cleanup, đóng share/pending của nguồn cũ.
3. Chạy cleanup I/O ngoài gate. Chỉ cấp nhóm mới khi mọi handle xác nhận `permissionRevoked` và `pendingInvalidated`; byte/ref chưa xóa xong theo dõi riêng qua `cleanupPending`.
4. Kiểm lại epoch/round, host, participant, generation, authority và deadline. Commit toàn bộ scope/phase dưới một gate, không có await giữa các lần cấp nhóm. Người chưa phân từ MAIN vẫn ở MAIN; người trong DISCUSSION cũ không được phân về MAIN. DISCUSSION đóng không được khôi phục.
5. Cleanup lỗi/timeout, identity mất liên tục hoặc host yêu cầu cancel trong lúc start pending làm hủy toàn lượt. Thu scope ACTIVITY mới, giữ deny cho tới khi cleanup xác nhận, đưa người còn quyền về MAIN rồi trở lại GUIDANCE. Lỗi sau một phần chuẩn bị không giữ một số nhóm chạy tiếp; không tự thử lại start sau khi dependency phục hồi. Host phải chuẩn bị lại và chủ động start lượt mới.

Retry cùng requestId/payload trả cùng operation/round, không random lại hoặc nhân deadline; đổi payload cùng ID bị CONFLICT. Cancel dùng round ID, không thể hủy nhầm lượt mới bằng callback/request cũ. Disconnect/revoke gỡ reservation scope nhưng không mở lại quyền; kết quả cleanup cũ không đổi participant hoặc audience mới.

Mỗi lượt giữ operation/replay trong RAM, tối đa 512 command records; record đã hoàn tất và sạch giữ 60 giây. Pending cleanup không được loại vì TTL. Sweep mỗi pass tối đa tám operation, xoay vòng cả các alias start/cancel, dùng budget cleanup hiện hành để một dependency lỗi không làm đói các operation sau. Restart không phục hồi lượt media hoặc phân công cũ.

## Tự về MAIN, reconnect và phân công

Leave thu scope cũ trước grant MAIN, pause nguồn MIC cũ và đóng share của chính người rời; không đóng nhóm ACTIVITY rỗng, thay roster người khác hoặc hủy countdown. Join chỉ vào đúng nhóm được phân; không có host move-member hoặc chọn nhóm tùy ý. Cả acceptance và commit kiểm deadline; quá hạn không cấp lại GROUP dù scheduler chưa chạy.

Phân công được giữ riêng với membership hiện diện. Resume nhận MAIN và generation mới rồi người học chủ động join nhóm cũ. Sau ownership grace, fresh join có thể chuyển roster sang participant ID mới nếu cùng auth session, membership/incarnation và access continuity qua shared barrier. Fresh join vẫn ở MAIN, không tự nhận scope nhóm. Auth/access bị thu xóa hiệu lực phân công, kể cả ownership đã hết grace; cấp lại hoặc đăng nhập khác không tự khôi phục nhóm.

## Projection và bàn giao

Client khai báo `auth.sessionProjectionVersion: 2` nhận `round: { roundId, deadline } | null` và `serverTime` chung ở top level cho MAIN và nhóm. Schema mới nhận thiếu hai field để đọc server cũ; socket thiếu capability vẫn nhận định dạng cũ. Không lấy deadline chỉ từ viewer.scope hoặc gửi raw runtime/auth/access stamp. Khi đang STARTING/CANCELLING, UI hiển thị đang xử lý và resync; không suy deadline đang hiện thành nhóm đã được cấp quyền.

M3 dùng schema mới để dựng countdown và gọi command/resync. Phần tự thu toàn lượt và chuyển GUIDANCE tại deadline được mô tả trong SCRUM-130; mọi admission/policy vẫn deny nhóm quá hạn ngay tại gate. Không tuyên bố ACTIVITY đầy đủ trước khi consumer và gate tương ứng hoàn tất.

Media closer thật đã được composition gọi qua transition. Chat/board/frame đang dùng artifact guard của domain: nếu có artifact chưa có closer thật thì giữ deny/pending; không giả lập cleanup thành công. M2/M5 nối hot/cold closer khi mở consumer của mình. Kiểm native Producer/transport và socket/DB không thay browser mic/camera, hai mạng, TURN hoặc nghiệm thu board/chat riêng tư đầu cuối.
