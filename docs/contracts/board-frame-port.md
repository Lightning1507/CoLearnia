# Board frame port — SCRUM-133

`source-s2-m5-01` · [SCRUM-133](https://faker1652005.atlassian.net/browse/SCRUM-133) · BOARD-01 / FR-06

Import `BoardFramePort`, `boardFrameCommandSchema`, `boardFrameAckSchema` và
`boardFrameInvalidationSchema` từ `@colearnia/contracts`. Đây là DTO nội bộ cho
M2/M4 review. M4 phân giải quyền server trước mỗi lệnh; M2 sở hữu tệp, refs và
vòng đời byte. MAIN có overlay LIVE. Các lệnh FRAME chỉ nhận context nhóm.

```ts
import type { BoardFramePort, BoardFrameInvalidation } from '@colearnia/contracts';

// allocation lấy từ context xác thực phía server.
const allocation = { context, owner, intentId, frameId };
const reserved = await port.intent({
  ...allocation,
  operationId: reserveOperationId,
  kind: 'INTENT',
  expiresAt,
});
// Chỉ sau completed mới cho phép upload bằng intent. Kiểm lại context
// và authority sau upload, trước bind, rồi kiểm lại trước khi công bố frame.
const artifact = { fileId, referenceId };
const bound = await port.bind({
  ...allocation,
  operationId: bindOperationId,
  kind: 'BIND',
  artifact,
});
const released = await port.release({
  ...allocation,
  operationId: releaseOperationId,
  kind: 'RELEASE',
  artifact,
});

async function reconcile(port: BoardFramePort, record: BoardFrameInvalidation) {
  return port.invalidate(record);
}
```

- Giữ nguyên toàn bộ command khi retry sau timeout hoặc `pending`. Mỗi
  `operationId` chỉ được dùng với một payload. Provider đối soát đầy đủ command
  trong ACK qua `matchesBoardFrameAck`, gồm target, epoch, context/version, source/generation/revision,
  intent, frame, owner và reference; bỏ ACK muộn ở context mới. ID trùng nhưng
  payload khác bị từ chối.
- M4 cung cấp owner stamp từ projection server và xử lý fence trước khi commit
  chuyển scope/đóng phiên. Dùng `sessionCleanupResultSchema` tại biên M4. ACK
  `pending` chưa xác nhận thu quyền. Với release/invalidate, `completed` xác
  nhận đã thu quyền đích và vô hiệu pending của đích. `cleanupPending: true`
  trong ACK đó cho phép ref/byte tiếp tục được đối soát sau.
- M2 dùng đúng `fileId` và `referenceId` để bỏ ref của owner đã ghi trong
  command. Artifact còn ref hợp lệ vẫn được giữ. Khi chỉ có intent, lưu
  `artifact: null` và đối soát tệp staging theo `intentId` cùng context trước
  khi xác nhận đã dọn. Provider phải giữ durable command cùng trạng thái/ACK
  qua restart theo vòng đời lưu trữ M2. Đích cold phải khớp đời cũ, kể cả sau
  khi nhóm hoặc nguồn mới xuất hiện.
- M3 cung cấp vùng hình thực và nguồn SCREEN có revision. M5 dùng overlay ở MAIN
  GUIDANCE nếu projection cho phép host hiện hành vẽ. Cleanup local tháo nét,
  pointer, observer và bitmap; quyền sở hữu media vẫn ở call runtime.

M2/M4 cần xác nhận cách persist workflow/ACK, fingerprint và các thao tác atomic
cho ref dùng chung. M3 cần review stage/resize và kiểm media thật. Số điểm, độ
chính xác và byte ở overlay là cấu hình local để đo. Wire format, quota FRAME
và thời gian/fade của nét tạm chờ review; chưa đăng ký socket event, storage
provider hoặc freeze runtime trong SCRUM-133.
