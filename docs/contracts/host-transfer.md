# Chuyển host trực tiếp

SCRUM-125 mở command `host.transfer` trong production LIVE composition, dùng cùng registry, authority, Workspace gate và repository hiện có. Nguồn nghiệp vụ: [vòng đời host](../product/live-session.md); danh sách người nhận dùng [session.eligibility](discussion-lifecycle.md#danh-sách-participant-cho-picker).

## API và quyền

**Transport:** Socket.IO, event `host.transfer`, ACK callback. Không có REST endpoint chuyển host hoặc bước người nhận chấp nhận. Schema: `hostTransferInputSchema` / `hostTransferAckSchema` trong `packages/contracts/src/session.ts`.

```json
{
  "requestId": "10000000-0000-4000-8000-000000000001",
  "sessionId": "000000000000000000000001",
  "epoch": "10000000-0000-4000-8000-000000000002",
  "callGeneration": 1,
  "expectedPolicyRevision": 12,
  "payload": { "targetParticipantId": "000000000000000000000002" }
}
```

Actor lấy từ socket đã xác thực. Server kiểm auth/access hiện tại, ownership, socket/generation, phiên ACTIVE, phase GUIDANCE hoặc ACTIVITY, policy revision và vai trò host. Target phải là participant khác còn kết nối/còn quyền trong cùng phiên; picker không cấp quyền. Chặn payload quá `sessionControlBudget.maxControlBytes` trước parse. Không nhận actor, role, Workspace role, roster hoặc deadline từ client.

ACK hoàn tất:

```json
{
  "requestId": "10000000-0000-4000-8000-000000000001",
  "data": {
    "status": "completed",
    "result": {
      "hostParticipantId": "000000000000000000000002",
      "policyRevision": 15,
      "cleanupPending": false
    }
  }
}
```

Khi chưa xác nhận thu đủ quyền/pending hoặc kết quả DB, ACK trả `status: "pending"`, `hostParticipantId: null`, `cleanupPending: true` và revision hiện tại. `completed` có thể đi cùng `cleanupPending: true` khi quyền đã thu nhưng tài nguyên vật lý còn phải dọn. Retry giữ nguyên requestId và toàn bộ command; đổi payload cùng requestId trả CONFLICT. Replay đã hoàn tất trả revision của operation, không cấp lại host nếu vai trò sau đó đổi tiếp.

Lỗi chính: AUTH_REQUIRED; FORBIDDEN khi sai host/target mất quyền; CONFLICT khi revision, generation hoặc trạng thái đã đổi; PAYLOAD_TOO_LARGE/VALIDATION_ERROR; SERVER_BUSY khi hết admission; DEPENDENCY_UNAVAILABLE khi thiếu provider/repository. Target mất quyền trong lúc cleanup thì operation không cấp role cho target. Sau đối soát, host cũ chỉ được giữ lại khi ownership/quyền cũ vẫn hợp lệ; không gỡ chặn auth/access hoặc hồi generation đã bị thu.

## Thứ tự xử lý

1. Dưới Workspace gate, giữ operation và thu role host cũ ngay bằng `hostParticipantId=null`, tăng policy revision. Trong lúc operation chờ, không có participant nào giữ quyền host. `hostTransferPending` giữ lệnh đổi scope/rời phòng của hai bên; đây không phải auth deny hoặc lệnh tắt media MAIN.
2. Target đang DISCUSSION/ACTIVITY được chặn scope cũ, tăng audienceEpoch và chuyển riêng về MAIN. Cleanup dùng PARTICIPANT_SCOPE của scope/audienceEpoch/generation cũ. DISCUSSION rỗng đã từng có người tiếp tục đóng theo lifecycle hiện hành; không thay roster hoặc di chuyển người khác. Không tự bật mic/camera, nhận help hoặc đổi round/deadline.
3. Thu quyền host bằng target `HOST_ROLE`, gồm participantId, callGeneration và policyRevision cũ; reason HOST_CHANGED. Host cũ chỉ có quyền nhóm nhờ help được thu scope đó và về MAIN. Membership ACTIVITY hợp lệ độc lập được giữ; không xóa cả nhóm để thu help.
4. Gọi media closer đồng bộ dưới gate; chat/board cleanup và chờ adapter ngoài gate. Consumer MIC/CAMERA MAIN→DISCUSSION phụ thuộc host cũ được đóng, kể cả pending native Consumer trả về muộn. Giữ Producer/transport MAIN và share còn hợp lệ. Retry role cleanup không chạm Consumer/operation tạo ở policy revision mới hoặc generation mới.
5. Sau khi các domain xác nhận thu quyền và pending, kiểm lại hai ownership/quyền/kết nối/generation. Dùng `Repository.changeHost` với CAS revision và guard trước/sau DB await. Chỉ sau kết quả xác nhận mới cấp role mới và hoàn tất operation.

Thao tác không đổi Workspace role. Host cũ đã bàn giao rời bằng `session.leave`; người còn giữ host dùng `session.end` với END/HOST_LEAVE để kết thúc toàn phiên. Logout/revoke/disconnect vẫn đi qua lifecycle riêng.

Trong lúc chuyển host, `hostParticipantId` tạm rỗng nhưng actor của operation vẫn xác định host cũ theo đúng participant/generation. Nếu actor disconnect hoặc mất quyền, registry giữ actor và handle cleanup toàn participant cho election tiếp theo. Transfer thất bại ghi host rỗng không xóa bằng chứng này; chỉ xóa sau khi đã cấp host mới. Election phải chờ cả HOST_ROLE và thu quyền/pending của toàn generation cũ, kể cả khi cleanup HOST_ROLE hoàn tất trước.

Khi target mất quyền/kết nối và operation hoàn lại role cho host cũ còn hợp lệ, host cũ đang GROUP phải thu scope nhóm đó và về MAIN trước khi nhận lại role. Quy tắc này áp dụng cả khi người đó có membership ACTIVITY độc lập: membership cho phép ở nhóm với role member, nhưng không thay quyền help của host. Không tự mở lại lượt help cũ, không di chuyển người khác hoặc đổi round/deadline. Cleanup chưa xác nhận thì operation giữ pending và chưa cấp lại host.

## DB, retry và maintenance

Captured metadata write được dùng lại khi mất ACK. Read-back phải khớp session/epoch, revision sau CAS, hostUserId, trạng thái ACTIVE và timestamp; revision khác hoặc đọc không xác nhận được giữ pending, không ghi lại mù. Chỉ khi đọc xác nhận revision chưa đổi mới cho phép retry write cũ. Nếu target trở nên không hợp lệ sau một write đã gửi, phải đối soát write đó trước khi bù metadata; không dùng callback cũ để cấp quyền cho target đã mất kết nối.

Operation đang chờ cleanup/DB được sweep tiếp dù socket mất. Record dọn xong giữ replay 60 giây; tối đa 128 record. Mỗi sweep xử lý tối đa 8 record và giới hạn thời gian cleanup theo budget chung; gate BUSY/TIMEOUT hoãn riêng Workspace, không giữ gate để chờ adapter. Các lỗi khác không được coi là thành công. Khi phiên đã kết thúc, cleanup còn lại tiếp tục nhưng không ghi host hoặc mở lại quyền.

Record đã hoàn tất và dọn sạch được kiểm hết hạn ngay khi lookup command, không chờ sweep. Sau cửa sổ replay, request cũ được kiểm như command mới theo host/revision hiện hành, không trả mãi ACK đã giữ và không cấp lại role cũ.

## Bàn giao consumer

- `host.changed` là projection envelope theo từng người nhận, chứa hostParticipantId, viewer.role, policyRevision và sequence/audience hiện hành. ACK chỉ mô tả operation; consumer dùng projection hoặc `session.resync` làm state mới. Projection trễ được bỏ, không ngắt socket còn hợp lệ.
- Media production nối `cleanupHostRole` để thu các cạnh nhận phụ thuộc role. M3 tiếp tục UI chọn host và hành vi thiết bị trong SCRUM-120; kiểm native graph không thay nghiệm thu browser/traffic/TURN.
- M2/M5 phải xử lý HOST_ROLE theo đúng revision/generation trước khi mở inbox host, board/recording hoặc artifact tương ứng. Entry hiện vẫn dùng artifact guard kiểm DB; có artifact chưa được domain dọn thì giữ deny/pending, không xác nhận thay provider thật.
- Bàn giao chính thức cập nhật đích hoàn quyền nội bộ sau commit thành công. [Kế vị và hoàn quyền](host-succession.md) dùng chung lifecycle/CAS; không công bố identity hoàn quyền qua projection.
- Không thêm env, index hoặc migration. Không deploy hoặc bật consumer chỉ từ thay đổi contract.

## Kiểm chứng

Unit/registry kiểm thành công, actor/target không hợp lệ, retry đồng thời, cleanup lỗi/chậm, target mất quyền/mất mạng/đổi generation, scope reservation, help-only và membership độc lập, round không đổi, end giữa transfer và metadata ACK mất/rollback.

`tests/integration/host-transfer.integration.ts` chạy production composition với MongoDB replica set test riêng, Socket.IO và native mediasoup: DB host thay đổi, host cũ bị từ chối end và rời như member, host mới kết thúc phiên, Consumer DISCUSSION bị thu nhưng Producer MAIN còn mở, transaction rollback khi guard bị thu. Không mở dữ liệu test vào DB người dùng.
