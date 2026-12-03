# Host hỗ trợ nhóm và announcement — SCRUM-131

## Phạm vi và entry

`attachHostControlsSocket` được mount trong MAIN runtime, gọi `main-join-registry.hostControl`. Dùng ownership, shared deny barrier, Workspace gate và policy nhóm hiện hành; client không khai actor/role hoặc tự cấp membership. Không cần có câu hỏi trước mới được vào hỗ trợ.

Đây là phần điều khiển của M4. SCRUM-118 nối thiết bị/media ACTIVITY và help; SCRUM-119 nối gain/ramp và volume; SCRUM-121 nối panel. Các lệnh server và cleanup native có kiểm tích hợp; không suy ra các giao diện/âm thanh đó đã hoàn thành.

## Lệnh Socket.IO

Mỗi lệnh nhận envelope `{ requestId, sessionId, epoch, callGeneration, expectedPolicyRevision, payload }`. `requestId`/`epoch`/ID nhóm/announcement là UUID; `sessionId` là ObjectId. Payload strict, không nhận thêm role/scope/quyền. Actor lấy từ socket đã xác thực; lệnh kiểm lại ownership, authority và revision dưới gate.

| Event                | Payload              | Điều kiện                                                                                                            |
| -------------------- | -------------------- | -------------------------------------------------------------------------------------------------------------------- |
| `host.help.enter`    | `{ groupId }`        | Host hiện hành; ACTIVITY OPEN thuộc round hiện hành còn hạn. Từ chối DISCUSSION, nhóm đóng và announcement còn chạy. |
| `host.help.leave`    | `{}`                 | Host đang hỗ trợ; chủ động về MAIN.                                                                                  |
| `announcement.start` | `{}`                 | Host ở MAIN, không còn help hoặc announcement đang chạy.                                                             |
| `announcement.stop`  | `{ announcementId }` | Host hiện hành, đúng announcement đang chạy. Retry cùng request không dừng announcement mới.                         |

ACK dùng `hostControlsAckSchema`: `{ requestId, data: { status, result } }` hoặc `{ requestId, error }`. `result` có `callGeneration`, `audienceEpoch`, `scope`, `policyRevision`, `cleanupPending`, `microphone` và `announcement`.

- `pending`: scope null, cleanup chưa xác nhận thu quyền/invalidate. Retry nguyên envelope; không tạo request mới để đoán kết quả.
- `completed`: quyền cũ đã thu và pending cũ bị vô hiệu; byte cleanup có thể còn, thể hiện bằng `cleanupPending`. Scope/revision là kết quả đã chụp của operation, không đổi thành scope của operation mới khi retry.
- `microphone: preserve`: giữ lựa chọn bật/tắt của thao tác help chủ động. Consumer phải đối chiếu generation/audience và projection hiện hành trước khi publish lại ở đích; không giữ Producer/Consumer hoặc transport của scope cũ.
- Lỗi/đổi host/hết giờ/mất kết nối không khôi phục mic. Đường cleanup tự động hiện hành đóng nguồn và để người dùng bật lại; ACK cũ không được tự mở thiết bị của cuộc gọi mới.

Các mã runtime dùng bộ lỗi chung: `FORBIDDEN` cho actor không đủ quyền, `CONFLICT` cho phase/đích/revision hoặc operation đang xung đột, `SERVER_BUSY` cho quota/gate và `DEPENDENCY_UNAVAILABLE` cho provider không sẵn sàng. Tên lỗi chi tiết trong proposal không bổ sung enum riêng cạnh tranh với contracts.

## Thu scope và thứ tự thông báo

Help đặt deny chuyển scope và tăng audienceEpoch ngay dưới gate. Media native bị revoke đồng bộ, chat/board cleanup chạy ngoài gate. Chỉ sau xác nhận `permissionRevoked` và `pendingInvalidated`, server kiểm lại actor, host, epoch/generation, authority, round và deadline rồi mở đích. Chuyển A → B thu A trước. Retry/callback đời cũ không sửa membership hoặc generation mới.

Operation được lưu cùng target cleanup và timing đã chụp trước khi gọi callback có thể lỗi. Notice rời nhóm nằm trong tiến trình retry, chỉ đánh dấu đã gửi khi callback thành công. Lỗi preparation/notice giữ deny; retry cùng request hoặc maintenance tiếp tục operation đó. Notice cũ bị hủy khi ownership đã đổi, không gửi vào đời nhóm mới hoặc xóa cờ pending của generation mới.

`host.help.changed` có `{ sessionId, epoch, groupId, participantId, action: enter | leave, policyRevision }`. Thông báo thao tác chủ động chỉ gửi tới các kết nối đang thuộc đúng nhóm, còn quyền và không trong chuyển scope. Thông báo vào được emit đồng bộ trước khi cấp quyền hỗ trợ; không chờ mọi browser ACK. Client xử lý nhãn host vào trước khi gắn nội dung private, bỏ notice sai epoch/group. Người không ở nhóm không nhận event; MAIN dùng projection công khai. Thu quyền tự động còn thể hiện qua projection host/group/scope hiện hành.

Đóng nhóm/deadline, disconnect, revoke hoặc đổi host hủy reservation help cũ. Detach chỉ nhả cờ pending do chính generation/audience đó giữ; không xóa cờ của lần chuyển mới. Host còn kết nối và hợp lệ đang chờ cleanup không bị coi là mất mạng để bầu host tạm.

## Projection và announcement

Client đã thương lượng `sessionProjectionVersion: 2` nhận thêm `hostControl: { helpingGroupId, announcement }`. V1 giữ payload trước đây. `helpingGroupId` chỉ là metadata điều hành, không cấp quyền đọc nhóm. Snapshot/delta vẫn qua ACL hiện hành, không chứa Producer ID, tin nhắn hoặc board của nhóm khác.

Announcement có `{ announcementId, participantId, callGeneration, deadline }`, deadline server tối đa 30 giây. Chỉ projection MAIN/DISCUSSION nhận announcement; ACTIVITY nhận null. Hết hạn, host đổi/mất quyền/mất kết nối hoặc rời MAIN thì trạng thái bị thu; projection không công bố announcement hết hạn dù maintenance trễ. Stop không khôi phục nhóm hỗ trợ hay thay volume preference. Announcement dùng mic hướng dẫn đã được policy kiểm, không tạo Producer/đường audio thứ hai trong M4.

## Giới hạn và kiểm chứng

Replay giữ tối đa 512 operation; bản sạch hết hạn sau 60 giây. Operation chưa thu quyền/byte chưa sạch giữ để retry và tạo backpressure khi đầy. Maintenance luân phiên tối đa 8 room announcement và 8 cleanup operation/lượt, dùng budget cleanup chung và bỏ qua Workspace đang bận. Không thêm schema DB, worker hoặc biến môi trường.

Test lifecycle/policy kiểm quyền, retry đồng thời, notification failure, deadline qua await và bảo vệ scope mới. Registry kiểm pending help gặp expiry và host succession. `tests/integration/host-controls.integration.ts` dùng production socket, MongoDB replica set và native mediasoup để kiểm đóng transport cùng audience khác nhóm. Chưa có bằng chứng browser giữ mic, gain/ramp, TURN hoặc staging cho luồng này. Chat/board vẫn theo adapter/guard hiện hành; guard không thay bằng chứng consumer thật.
