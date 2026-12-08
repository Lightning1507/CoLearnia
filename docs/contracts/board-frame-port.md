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
// Chỉ release ref hết hiệu lực, ví dụ khi resume đóng context FROZEN.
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
  command. Artifact còn ref hợp lệ vẫn được giữ. Provider lưu durable command
  cùng trạng thái/ACK qua restart theo vòng đời lưu trữ M2. Đích cold phải
  khớp đúng đời và trạng thái đã lưu của target.
- M3 cung cấp vùng hình thực và nguồn SCREEN có revision. M5 dùng overlay ở MAIN
  GUIDANCE nếu projection cho phép host hiện hành vẽ. Cleanup local tháo nét,
  pointer, observer và bitmap; quyền sở hữu media vẫn ở call runtime.

## Invalidation khi nguồn live đổi hoặc dừng

- **Trước khi công bố FRAME.** M4 hủy intent thuộc đời nguồn cũ bằng
  `target: 'UNPUBLISHED_INTENT'` với `SOURCE_CHANGED` hoặc `SOURCE_ENDED`.
  `artifact: null` yêu cầu M2 đối soát upload staging theo đúng intent và
  context. Nếu bind đã hoàn tất nhưng FRAME chưa công bố, truyền ref của
  bind tạm để M2 dọn. Dựng fence trước khi dọn để commit muộn không thể
  chuyển board sang `FROZEN`.
- **Sau khi công bố FRAME.** Giữ ảnh, nét và quyền đọc của nhóm còn hợp lệ
  theo context/source revision đã chốt. Đổi/dừng nguồn live chỉ cập nhật
  nguồn bên dưới. Schema từ chối hai lý do nguồn với `PUBLISHED_FRAME`.
  Resume dùng `release` cho ref hết hiệu lực. Đóng scope hoặc phiên dùng
  invalidation có artifact cụ thể. Khi một thành viên rời hoặc bị thu
  quyền, chỉ thu quyền của thành viên và xử lý intent chưa công bố của họ.
- M2/M4 phải đối chiếu trạng thái **đã lưu** khi nhận lệnh hoặc replay cold,
  kể cả khi command mang `UNPUBLISHED_INTENT`. Serialize hoặc kiểm tra
  trạng thái nguyên tử với bước công bố. Nếu publish thắng, reject lệnh
  pending bằng `CONFLICT`, giữ ref đã công bố và bỏ ACK cũ. Khi restart,
  chỉ invalidate `PUBLISHED_FRAME` sau khi xác nhận context đã hết hiệu lực.

Ca nghiệm thu lúc nối provider M2/M4

| Tình huống                                                                | Kết quả cần kiểm                                                                                                                                                         |
| ------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| Đổi/dừng nguồn khi upload hoặc bind đang chờ, hoặc bind xong chưa công bố | Thu quyền commit của intent cũ. ACK muộn không đưa board sang FROZEN. Dọn đúng upload/ref tạm; giữ ref của nguồn hoặc context mới.                                       |
| Đổi/dừng nguồn sau khi nhóm đã FROZEN                                     | Thành viên hợp lệ vẫn tải được FRAME cũ và xem nét theo context cũ. Giữ ref đã công bố cả khi replay invalidation cũ có cùng intent ID. Resume/đóng context mới thu ref. |

M2/M4 cần xác nhận cách persist workflow/ACK, fingerprint và các thao tác atomic
cho ref dùng chung. M3 cần review stage/resize và kiểm media thật. Số điểm, độ
chính xác và byte ở overlay là cấu hình local để đo. Wire format, quota FRAME
và thời gian/fade của nét tạm chờ review; chưa đăng ký socket event, storage
provider hoặc freeze runtime trong SCRUM-133.

## Quyết định thu ref trong SCRUM-111

`resolveBoardFrameRetirement` tại `apps/server/src/files/board-frame-retirement.ts`
đối chiếu context, nguồn, owner, intent, frame và ref với trạng thái đã lưu.
Invalidation cũ cho intent chưa công bố trả `CONFLICT` nếu publish đã thắng.
Cold invalidation cho frame đã công bố cần xác nhận context đã hết hiệu lực.
Kết quả chỉ rút đúng ref. Provider phải đối soát các ref còn lại trước khi dọn byte.

SCRUM-135 đã bàn giao [resolver intent/source và closer cho reservation LIVE](group-board-intents.md)
trong PR #214. Consumer FRAME dùng `resolveBoardIntent` với socket và auth từ
server trước khi cấp quyền upload, rồi kiểm lại sau I/O và trước khi bind hoặc
publish. Quyết định thu ref vẫn đọc trạng thái đã lưu trong cùng transaction
hoặc gate với publish.

Các ca policy của SCRUM-111 kiểm quyết định thu ref ở mức unit. Nối provider
upload/bind/download và adapter thu quyền FRAME, cùng kiểm MongoDB/R2, là phần
tích hợp tiếp theo. Closer của SCRUM-135 thu reservation LIVE. Cleanup ref hoặc
byte của FRAME cần provider xử lý theo kết quả đối soát riêng.
