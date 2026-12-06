# Consumer media ACTIVITY/help — SCRUM-118

## Entry và interface

`initializeMainMedia()` trả `resources.activity` trên cùng call controller/Device/transport map/media registry/audio graph của MAIN và DISCUSSION. Consumer RoomShell SCRUM-121 gọi `start(draftId, draftRevision)`, `cancel(roundId)`, `join(roundId, groupId)`, `leave(roundId, groupId)`, `enterHelp(groupId)`, `leaveHelp()`, `retry()` và subscribe/getSnapshot. Start nhận draft đã được server kiểm; không tạo organizer/countdown hoặc thay host policy trong task này.

Facade dùng chung intent gate với DISCUSSION/host.transfer, schema ACTIVITY lifecycle/host-controls và envelope requestId/session/epoch/generation/revision hiện hành. Mất ACK giữ cùng intent để retry; `pending` chưa cấp đích. `completed` kèm `cleanupPending=true` hoàn tất lệnh, vẫn báo dọn kết nối cũ; không biến nó thành pending vô hạn. ACL, membership, help target và kết quả host election vẫn do server quyết định.

## Thiết bị và scope

- Chỉ `SessionProjectionRuntime.getMediaBinding()` đã được chấp nhận mới cấp context. Không lấy ACK, roster, gain hoặc UI để cấp quyền nhận/publish. ACTIVITY không nhận bài giảng MAIN; nguồn nhận vẫn từ snapshot audience-filtered, gắn qua registry/graph hiện hành. MAIN và từng ACTIVITY dùng lease độc lập do server kiểm, không tự giành share.
- Mỗi accepted binding mới đóng/loại transport và pending thuộc binding cũ, kể cả ACK transport đến trước snapshot ownTransports. Producer/Consumer trả trễ bị đóng; lỗi cleanup cũ không đổi trạng thái thiết bị/share hay báo lỗi cho audience mới.
- Fanout metadata gặp admission/dependency tạm lỗi giữ cursor dirty, retry tối đa ba lần với backoff 100/500/1500 ms theo revision; hết budget chờ resync hoặc policy mới. Không tăng quota/gate, không coi SERVER_BUSY là thu quyền hay ngắt nhóm khác. Callback timer kiểm đúng Room còn ACTIVE và bị hủy khi shutdown. AUTH/FORBIDDEN không đi qua nhánh retry này. Packet media queued của context cũ bị discard khi CONFLICT/không còn khớp binding; không gửi grant cũ hoặc biến nó thành ngắt socket hợp lệ.
- Help chủ động khi host đã bật mic: disable cùng capture, đóng publication cũ; chỉ publish lại cùng track khi ACK `completed/microphone=preserve` khớp đích/generation/audience **và** projection hiện hành xác nhận HOST, round còn hạn, helpingGroupId đúng. Không capture thêm hoặc bật mic vốn tắt. Capture giữ tạm tối đa foregroundTransitionTimeoutMs và không vượt deadline round. Thao tác mute/cancel/revoke/disconnect/đổi host hoặc generation không hồi capture này.
- Chọn lại scope đang hỗ trợ không giữ/đóng lại mic; ACK CONFLICT của lệnh trùng không dừng publication hợp lệ. Deadline continuation được giữ nguyên qua cả bước publish lại, kể cả đích MAIN: hết hạn dừng capture đang chờ, publication trả muộn phải đóng trước khi bật track. Timer/token chỉ tác động đúng attempt, không dừng mic của generation mới. Khi publish hợp lệ đã hoàn tất, continuation kết thúc; timer này không giới hạn thời lượng mic MAIN đang hoạt động bình thường.
- Người tự về MAIN, hết giờ/cancel, promotion/restore về MAIN: mic cũ tắt. Camera vốn bật từ GROUP được giữ disabled trong thời gian chuyển hữu hạn, chỉ tiếp tục cùng capture sau grant MAIN mới, cùng generation và quyền camera. Camera vốn tắt không xin lại track. Help chủ động rời về MAIN theo ACK preserve được giữ mic như policy; nhánh tự động không dùng quyền preserve.
- Không tự di chuyển participant khác hoặc blanket revoke membership. Đổi host với scope cũ bị thu theo projection/native transport của chính người đó. Quyền độc lập còn hợp lệ tiếp tục do provider server đối chiếu.

## Deadline và proof/ICE

Projection v2 cung cấp round/deadline/serverTime. Client giữ deadline bằng monotonic clock, không gia hạn khi metadata của cùng round được replay. Đến hạn chỉ fence GROUP ACTIVITY, thu media/pending/capture cũ và resync; không tự cấp MAIN. MAIN đang hợp lệ không bị timer nhóm cắt. Snapshot GROUP cũ/quá hạn không được regrant; new round/generation có fence riêng. Deadline local là bảo vệ consumer, không thay server reconcile sau await.

Bootstrap/proof/ICE tiếp tục dùng binding session/epoch/generation/audience/socket/scope hiện hành. Đổi binding hủy HTTP/schedule cũ và xin proof mới; callback/request cũ không cập nhật transport mới. Refresh chạy trên transport còn khớp binding; không thêm TURN provider, biến môi trường, DB/schema/index hoặc worker.

## Kiểm chứng và bàn giao

Regression cạnh runtime kiểm command gate, ACK/projection ordering, help A→B→MAIN, mute/revoke/disconnect/deadline, nguồn off, old cleanup và late SEND/RECV, camera carry và fake-clock refresh nhiều audience. `tests/integration/activity-media-client.integration.ts` dùng production Socket.IO/HTTP/proof, Mongo test DB riêng và native mediasoup để kiểm source isolation/lease và expiry. Nó không phát RTP thật và không thay nghiệm thu browser mic/camera/share/TURN. Xem [evidence](../test-evidence/2026-12-06-scrum-118-activity-media.md) để biết lệnh thực chạy và phần chưa kiểm; không coi có test file là test đã đạt.
