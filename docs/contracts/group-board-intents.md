# Board LIVE nhóm và freeze intent — SCRUM-135

`source-s2-m5-03` · [SCRUM-135](https://faker1652005.atlassian.net/browse/SCRUM-135) · FR-06-03/04 và phần reservation của FR-06-02.

## Runtime và authority

Tái sử dụng `createMainBoardRuntime`, `StageCanvasOverlay`, renderer và hook của
SCRUM-133/134. `board.main.command` / `board.main.changed` giữ tên wire để tương
thích consumer MAIN; hiện phục vụ board của scope đang có quyền. Không dựng
service, renderer, group membership hay media source registry thứ hai.

Snapshot nhóm gửi `payload: { source, scope: { type: 'GROUP', groupId } }`.
Mutations giữ context/baseVersion, UUID requestId, callGeneration, audienceEpoch
và expectedPolicyRevision như MAIN. Actor lấy từ socket, group/mode lấy từ
`registry.withContext`, source lấy từ media registry và share lease hiện hành.
DISCUSSION kế thừa SCREEN MAIN nhưng có boardId riêng; ACTIVITY chỉ nhận SCREEN
đúng group, không fallback MAIN. Context nhóm thêm `mode`; source giữ scope thật.

Mỗi context có stroke log/receipts/sequence/budget riêng. Server gán author,
chỉ undo nét gần nhất của chính actor. Clear recheck sau xác nhận: source owner
còn trong scope hoặc host đang có quyền tại context. Host MAIN không đọc/vẽ/clear
board nhóm; help chỉ cấp quyền đúng ACTIVITY mà M4 đã chuyển tới. Fanout lấy
peer context cùng scope dưới cùng gate và gửi riêng với stamp từng recipient.
Preview không ghi DB, giới hạn 20 batch/giây; delivery dùng volatile transport.
Mất event lấy snapshot đã lọc quyền. Client loại packet khác scope/source/audience
và không đưa cache/nét nhóm về MAIN.

Snapshot và mutation event mang `serverTime` (ISO UTC) do runtime server cấp.
Packet chứa stroke `expiresAt` hoặc intent khác null bắt buộc có mốc này;
packet MAIN không TTL vẫn đọc được khi thiếu trường bổ sung. Client không so
`expiresAt` với `Date.now()`: neo mốc server vào `performance.now()` rồi đếm thời
gian đã trôi. Snapshot và delivery đều neo lúc nhận, không neo mốc server vào
lúc gửi request: chờ Workspace gate trước khi đóng dấu không được cộng vào tuổi
của mẫu. Khi so với clock trước, quy đổi clock trước về cùng mốc nhận monotonic
rồi mới chọn mốc không lùi. Độ trễ từ server stamp tới lúc nhận có thể làm thời
điểm ẩn cục bộ trễ tương ứng; server vẫn quyết định hết hạn/quyền. Packet trễ không kéo
đồng hồ đã neo lùi lại. Mỗi intent chỉ kích hoạt một expiry snapshot; nếu bản
đọc đó còn intent cũ, chu kỳ repair 15 giây hiện có xử lý tiếp, không poll 50 ms.

## Begin, cancel và trạng thái

Import `boardIntentCommandSchema`, `boardIntentAckSchema`, `BoardIntent` từ
`@colearnia/contracts`. Socket: `board.freeze.command`.

| Kind   | Payload                                | Kết quả                                            |
| ------ | -------------------------------------- | -------------------------------------------------- |
| BEGIN  | `{ board: groupContext, baseVersion }` | `{ kind: 'BEGIN', intent }`                        |
| CANCEL | `{ board: groupContext, intentId }`    | `{ kind: 'CANCEL', intentId, state: 'CANCELLED' }` |

Envelope cùng session/call/audience/policy stamp với stroke command. Context
schema chỉ nhận nhóm; MAIN bị từ chối. Reserve chạy đồng bộ dưới gate M4,
không await I/O; cùng board/source/context chỉ một winner, các nhóm độc lập.
Intent chứa intentId/operationId, context/source đầy đủ, owner participant và
call/audience/policy stamp, createdAt/expiresAt, state `RESERVED`.

BEGIN/CANCEL mới tăng version và sequence, phát event `INTENT` cùng stream board.
Snapshot có `intent` hoặc null. Retry giữ nguyên command/requestId: cùng payload
trả cùng receipt, không kéo dài TTL hoặc phát mutation mới. Receipt BEGIN đã
cancel/expired trả CONFLICT; stale baseVersion ngăn request bị loại khỏi bounded
receipt cache giữ chỗ lần hai. Cancel chỉ actor sở hữu đúng intent/stamp; retry
cancel không hủy intent mới. Pending UI ghi giữ chỗ và hình vẫn trực tiếp.

Begin **không tạo frameId, file, upload, bind, FROZEN hoặc resume**. Frame pipeline
thuộc SCRUM-136. Nguồn/video/audio tiếp tục thuộc call runtime.

Consumer SCRUM-136 nay nối [provider FRAME DISCUSSION](discussion-frames.md)
sau BEGIN. API/UI, cấu hình, ref journal, recheck và giới hạn nghiệm thu ở nguồn này.

Lỗi: FORBIDDEN cho sai actor/scope/ownership; CONFLICT cho stale stamp/version,
reservation đang bận hoặc intent terminal; SOURCE_CHANGED khi nguồn/context
không còn khớp; DEPENDENCY_UNAVAILABLE khi cấu hình/provider chưa bật;
SERVER_BUSY/RATE_LIMITED khi hết admission. Sau kết quả chưa rõ, giữ command ID
để retry và đối soát snapshot; không kết luận freeze đã hoàn tất.

## Port M2 và invalidation

Production composition trả `resolveBoardIntent: ResolveBoardIntent`. Import
type/schema từ `@colearnia/contracts`, không đọc map nội bộ của M5.

```ts
const result = await runtime.resolveBoardIntent({
  socketId,
  auth, // lấy từ kết nối xác thực phía server
  context: intent.context,
  owner: intent.owner,
  intentId: intent.intentId,
});
if (result.ok) {
  // Chỉ reservation còn hiệu lực của actor này; chưa là quyền bind/publish frame.
  const reservation = result.intent;
  void reservation;
}
```

Lookup kiểm lại auth/socket, quyền M4, source và owner/context/expiry. Sai quyền
không trả metadata. Sau I/O, consumer phải resolve/revalidate lại; kết quả lookup
cũ không cấp quyền commit về sau. Admission lookup/intent hữu hạn (16 in flight).

Hot closer của board đã được composition gọi qua cleanup M4 hiện hành.
PARTICIPANT/PARTICIPANT_SCOPE/HOST_ROLE invalidate intent đúng đời actor, giữ nét
chung; SCOPE close kết thúc board đích; SESSION_ENDED thu mọi board của đúng epoch.
Source publish/ended retire context cũ; callback ended kiểm đầy đủ source identity
nên không xóa replacement. Expiry dùng một sweep hiện có, không timer/intent.
Kill switch chung dọn board/intent, không close media. Restart không phục hồi RAM.

`boardIntentInvalidationSchema` chứa reservation đầy đủ và reason, đủ stable
operation/intent/context/source/epoch/owner/time cho consumer ghi lại khi tạo
artifact trong SCRUM-136. Task này chưa tạo artifact bền, nên không thêm DB/journal
giả. Cold cleanup không được tra memory map sau restart. M2 phải persist identity,
trạng thái/ref/ACK cùng workflow artifact trước khi bật upload; lúc có frame dùng
[BoardFramePort](board-frame-port.md), bổ sung frameId tại bước allocation phù hợp.
Không dùng intentId đoán được làm quyền tải file hoặc tự cấp ref ownership.

Runtime-only revoke trả outcome đã thu quyền/pending, cleanupPending=false. ACK
cuối của composition vẫn theo artifact closer hiện có: completed có thể còn
cleanupPending=true; không coi byte/ref đã xóa chỉ vì quyền đã thu.

## Cấu hình và giới hạn cần review

`MAIN_BOARD_ENABLED=false` tắt cả board MAIN/nhóm/intent, giữ media độc lập.
`GROUP_BOARD_CONFIG_JSON` cần `{ "liveStrokeTtlMs": number }` (100–120000 ms).
`BOARD_INTENT_CONFIG_JSON` cần `{ "ttlMs": number }` (1000–120000 ms).
Cả hai mặc định bỏ trống; thiếu cấu hình từ chối feature tương ứng, không lấy
TTL production từ proposal. M2/M3/M4/M5 cần review giá trị rollout và fade của nét
tạm. Fixture dùng giá trị riêng, không phải quyết định production. Nét thường
MAIN không có expiresAt; stroke nhóm được server gắn expiresAt và sweep dọn log.

Dùng chung giới hạn MAIN: tối đa 16 board/process, mỗi board 128 nét/receipts,
256 KiB stroke data, mỗi stroke tối đa 512 điểm/16 KiB. Intent có tối đa một
reservation và 128 receipt/board; không giữ map/timer không giới hạn. Chưa đo
tải kết hợp C-25/C-50 hoặc cam kết capacity mới.

## Kiểm và bàn giao

Runtime/provider M5-02, M3 source/stage và M4 group authority đã có code/mount trên
baseline; phần tích hợp nhóm mới cần bằng chứng trong các ca sau:

- `apps/server/src/live/board/group-board.test.ts`: isolation, clear/undo, CAS,
  idempotency, expiry/cancel, source/authority/generation, cleanup và kill switch.
- `apps/server/test/group-board.integration.ts`: production composition,
  Socket.IO/auth/ACL MongoDB và native media; hai nhóm DISCUSSION, ACTIVITY/help,
  fanout private, resolver và leave/close.
- Browser ứng dụng thật: hai member cùng vẽ, nhóm khác không thấy; chuyển scope,
  source, pending intent, clear confirmation và media tiếp tục. Unit/fixture
  không thay bằng chứng browser/hai mạng/TURN.

M3 review chính; M4 review authority/closer, M2 review resolver/invalidation và
allocation/ref boundary trước SCRUM-136. Kết quả thực và phần chưa kiểm ghi trong
evidence/PR, không suy có schema/mount thành nghiệm thu hoàn tất.
