# DISCUSSION: command, membership và cleanup

SCRUM-127 bổ sung command backend vào cùng registry và entry LIVE hiện hành. Nguồn nghiệp vụ: [group modes](../product/group-modes.md). Schema ở `packages/contracts/src/session-discussion.ts`; lifecycle ở `discussion-lifecycle.ts`, được `main-join-registry.ts` gọi dưới Workspace gate và `main-runtime.ts` mount trên socket đã xác thực.

## Command và quyền

Các lệnh ghi dùng envelope `{ requestId, sessionId, epoch, callGeneration, expectedPolicyRevision, payload }`. Actor lấy từ socket server; không nhận actor hoặc quyền từ payload. Socket kiểm giới hạn `sessionControlBudget.maxControlBytes` trước parse; registry dùng admission User/Workspace hiện có và kiểm lại auth, access, ownership, connection, generation và phase.

| Socket command        | Payload                                   | Điều kiện                                                                                                                                                              |
| --------------------- | ----------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `discussion.create`   | `{ name, purpose, rosterParticipantIds }` | Participant hợp lệ, phiên ACTIVE/GUIDANCE; tên 1–80, mục đích 1–500 ký tự sau trim; roster không rỗng, không trùng, cùng phiên và còn quyền; không đưa host vào roster |
| `discussion.join`     | `{ groupId }`                             | Member đang MAIN, thuộc roster; nhóm OPEN trong GUIDANCE                                                                                                               |
| `discussion.leave`    | `{ groupId }`                             | Member đang ở đúng DISCUSSION đó; chỉ chuyển chính người gửi về MAIN                                                                                                   |
| `discussion.close`    | `{ groupId }`                             | Host hiện hành đóng một DISCUSSION                                                                                                                                     |
| `discussion.closeAll` | `{}`                                      | Host hiện hành đóng toàn bộ DISCUSSION còn mở                                                                                                                          |

Host không vào DISCUSSION để hỗ trợ. Tạo nhóm không tự di chuyển roster hoặc cấp quyền đọc riêng. Không có approve/reject, sửa roster hay chuyển người khác. Chuyển scope phải xử lý tài nguyên cũ trước; thiết bị đang tắt không tự bật lại. Theo policy và xác nhận consumer SCRUM-117 ngày 02/12, DISCUSSION về MAIN tắt mic nhưng giữ camera đã bật bằng capture hiện có; không tự xin track mới.

Ví dụ tạo nhóm:

```json
{
  "requestId": "566f27b3-5549-4f22-942e-9df49ba7682b",
  "sessionId": "000000000000000000000001",
  "epoch": "e9f85b91-2522-48fa-8ff0-a699c60d1340",
  "callGeneration": 3,
  "expectedPolicyRevision": 12,
  "payload": {
    "name": "Nhóm giải bài",
    "purpose": "Ôn bài tập tuần này",
    "rosterParticipantIds": ["000000000000000000000002"]
  }
}
```

ACK schema `discussionCommandAckSchema`:

```json
{
  "requestId": "566f27b3-5549-4f22-942e-9df49ba7682b",
  "data": {
    "status": "completed",
    "result": {
      "groupId": "bf4a6ba2-b4ce-40a3-9d17-ae461b8f24c2",
      "policyRevision": 13,
      "cleanupPending": false
    }
  }
}
```

`groupId` là `null` cho close-all. `pending` nghĩa là chưa xác nhận thu đủ quyền/pending của các domain; không cấp scope đích. `completed` có thể đi cùng `cleanupPending=true` khi quyền đã thu xong nhưng byte/ref còn phải dọn. Retry giữ nguyên requestId và toàn bộ command; cùng requestId đổi nội dung trả CONFLICT. Sau ACK, consumer đồng bộ snapshot bằng `session.resync`; không dùng ACK làm live context/media grant.

Record đang cleanup được giữ để sweep tiếp kể cả socket đã mất. Record dọn xong giữ replay 60 giây; tối đa 512 record, đầy trả SERVER_BUSY. Đây là giới hạn admission của command, không phải cap số nhóm. Hết cửa sổ replay, client đối soát snapshot trước khi gửi thao tác mới. Nhóm CLOSED không được mở lại bằng UUID cũ.

Lỗi chính: VALIDATION_ERROR/PAYLOAD_TOO_LARGE với payload không hợp lệ; AUTH_REQUIRED khi chưa xác thực; FORBIDDEN khi sai role/roster/access; CONFLICT khi sai scope, revision, generation, phase hoặc nhóm không còn mở; DEPENDENCY_UNAVAILABLE khi chưa có cleanup/provider cần thiết; SERVER_BUSY khi đầy admission.

## Danh sách participant cho picker

`session.eligibility` dùng `{ requestId, sessionId, epoch, callGeneration, payload: {} }`, không cần expectedPolicyRevision vì là đọc. ACK `sessionEligibilityAckSchema` trả `policyRevision` và `participants[]` gồm `participantId`, `displayName`, `role`, `scope`, `connected`.

Participant đang giữ ownership hợp lệ của LIVE được đọc metadata tối thiểu này qua các scope; người mất quyền/blocked/disconnected bị loại. Kết quả không chứa auth/access stamp, producer ID hoặc nội dung chat/board. Host không cần vào nhóm để dùng danh sách. Danh sách không cấp quyền: các lệnh ghi vẫn kiểm lại tại gate/commit.

Projection nội dung tiếp tục theo policy từng người nhận. Mục đích và roster lưu nội bộ, không thêm vào projection công khai; roster chưa phải membership. Consumer dùng `groups[].canJoin` hiện hành, không suy nút vào nhóm từ danh sách participant hoặc roster đã giữ ở client.

## Thứ tự thu quyền và vòng đời

1. Dưới cùng Workspace gate: chặn participant, tăng audienceEpoch, hủy share lease cũ; gọi media closer đồng bộ với target PARTICIPANT_SCOPE gồm scope/audienceEpoch cũ và callGeneration.
2. Chat/board cleanup chạy ngoài gate theo cùng operation/transition token. Không xóa frame chung khi chỉ một người rời; đóng nhóm mới dùng target SCOPE của đúng groupId.
3. Trước khi cấp đích: kiểm lại đúng ownership, epoch/generation, audienceEpoch, quyền hiện hành, phase và trạng thái nhóm. Callback/retry cũ không mở lại group đã đóng hoặc đổi scope của generation mới.
4. Người cuối rời nhóm đã từng có người làm nhóm chuyển CLOSING ngay, mất `canJoin`; sau xác nhận thu quyền chuyển CLOSED. Hai lệnh leave đang chồng nhau vẫn dẫn đến đóng nhóm. Nhóm chưa từng có người giữ OPEN để chờ.
5. Disconnect/revoke loại membership DISCUSSION ngay tại deny boundary. Không chờ reconnect grace cuộc gọi; người nối lại về MAIN. Sweep tiếp tục dọn group rỗng và record còn thiếu kết quả.

`hasHadMember` là trạng thái nội bộ của DISCUSSION, không phải số người trong roster. Close một nhóm không thu quyền nhóm khác. Close gặp transition của người đang rời cùng nhóm trả CONFLICT để client resync/retry, không tạo thao tác cleanup chồng lên quyền mới. Join đang chờ mà nhóm bị đóng sẽ về MAIN sau khi cleanup cũ được xác nhận và trả CONFLICT.

Chặn tạm khi chuyển scope dùng `scopeTransitionPending`, tách khỏi `blocked` của auth/access/lifecycle. Khi disconnect, hủy token chuyển scope và bỏ chặn tạm; connection cũ vẫn bị deny, resume phải chờ cleanup PARTICIPANT của đúng generation và kiểm lại quyền. Cleanup chuyển scope đến trễ chỉ dọn request cũ, không đưa người đã resume về nhóm hoặc bỏ chặn auth/access.

Maintenance DISCUSSION thử Workspace gate theo chế độ không chờ. BUSY/TIMEOUT chỉ hoãn Workspace đó trong lượt sweep, giữ nguyên record/auto-close và tiếp tục maintenance cho các Workspace khác. Lượt sau retry cùng cleanup identity; không coi việc gate bận là cleanup đã hoàn tất. Các lỗi khác vẫn được báo, không nuốt lỗi để giả kết quả thành công.

## Provider và phạm vi tích hợp

- Media dùng transport/source registry thật qua `transports.cleanup`. Không tạo registry auth/coordination thứ hai.
- Chat/board cuộc họp chưa được mở trong entry này: giữ `createMainArtifactGuard`. Nếu Mongo có conversation cuộc họp hoặc frame cần domain xử lý, guard không xác nhận thành công giả; participant giữ deny/pending cho tới khi provider phù hợp được nối.
- Cold bootstrap hiện có tại `main.ts` vẫn chạy trước readiness qua `createColdSessionArtifactGuard`. Chưa mở collection nhóm hoặc artifact bền mới; nhóm runtime không được phục hồi từ roster sau restart.
- M2/M5 nối hot closer và cold provider thật trước khi bật conversation/frame bền. M3 nối UI nhóm và media DISCUSSION trong task consumer; PR backend không chứng minh trình duyệt đã trao đổi mic/camera giữa các nhóm.

Kiểm tích hợp tại `tests/integration/discussion-lifecycle.integration.ts` dùng production composition, Socket.IO, auth/ACL MongoDB và native media. Các ca artifact chat/frame thật và browser media xuyên nhóm phải được bổ sung khi consumer mở domain.

## Consumer media SCRUM-117

Entry web `MainCallProvider` mount `DiscussionControls` trong panel Người tham gia. `DiscussionRuntime` gửi command trên socket cuộc gọi đang có, giữ nguyên requestId/envelope khi ACK chưa rõ hoặc pending. Completed + cleanupPending không khóa thao tác như pending; ACK chỉ kích hoạt đối soát projection, không tự cấp scope. Picker tối thiểu dùng participant metadata đang được projection cho phép nhìn thấy; danh sách này không thay kiểm roster tại server. UI đầy đủ dùng `session.eligibility` khi cần chọn participant xuyên scope.

`initializeMainMedia` tiếp tục sở hữu một Device, tối đa một SEND và một RECV cùng source registry cho generation hiện hành. Consumer nhận MAIN hoặc GROUP từ **đúng descriptor trong snapshot đã lọc theo audience**; không tự xin nguồn theo roster. `MediaSnapshotRuntime` kiểm lại binding khi attach/ready và đóng Consumer/track cũ khi audience đổi. Backend thu transport scope cũ trước khi cấp scope mới; client tạo lại transport cần thiết bằng context mới. Server vẫn kiểm share DISCUSSION, kể cả client gửi trực tiếp.

`SessionProjectionRuntime.getMediaBinding()` giữ authority media đã nhận qua metadata resync thông thường, không dùng projection UI đang null để giả revoke. Audience mới hoặc terminal xóa binding ngay trước notify; UI cache vẫn bị xóa khi đồng bộ. `getMediaTransition()` chỉ cho biết đang đối soát GROUP về MAIN, không cấp quyền đích. Camera đã bật được disable track và đóng Producer cũ, rồi chỉ publish lại cùng track sau khi nhận binding MAIN mới của cùng generation và quyền camera hợp lệ. Mic tắt; camera đang tắt không capture lại. Hủy/tắt camera, revoke, disconnect/logout, generation khác hoặc hết foregroundTransitionTimeoutMs dừng capture giữ tạm; callback cũ không hồi nó. SCRUM-118 tái sử dụng cơ chế camera này cho ACTIVITY về MAIN; help chủ động có [nhánh mic preserve riêng được fence](activity-media-client.md).

Tile nhóm bổ sung host MAIN khi có camera hoặc trạng thái mic từ nguồn media đã được phép nhận; không thêm mọi participant MAIN hoặc dùng roster làm quyền nhận. Khi host đổi hoặc audience chưa đồng bộ, nguồn cũ không giữ tile/viền. Tên host ngoài metadata nhóm dùng nhãn “Host”, không tự mở endpoint metadata riêng.

Bootstrap theo dõi media binding: đổi socket/session/epoch/participant/generation/audience/scope hủy proof, HTTP và lịch refresh cũ, rồi reissue và duy trì lịch mới. Đổi riêng policyRevision không dựng controller/transport khác. Nếu đổi binding trong bootstrap ban đầu, initializer chờ binding mới và tiếp tục cùng Device; Abort của toàn call vẫn kết thúc. HTTP đến muộn không cập nhật transport mới; callback `transportclose` của Producer cũ không tắt thiết bị scope mới. Close Producer ghi đúng transportId cũ, không đọc transport đích mới từ map lúc callback đến muộn. Abort cuộc gọi gỡ subscription/timer.

Cache SEND/RECV và request tạo transport đang chờ đều giữ binding cùng AbortController riêng. Đổi audience/scope hoặc mất authority thu entry ngay trước callback close, kể cả transport mới nhận ACK mà snapshot ownTransports chưa tới để đăng ký vào registry. Cache hit và pending hit chỉ dùng khi binding hiện hành còn khớp; đổi riêng policyRevision/metadata resync giữ handle hợp lệ. ACK/finally cũ không tạo handle hoặc xóa request mới cùng direction. Connect/produce/consume kiểm lại handle sau await; callback lỗi từ handle đã thu hồi không resync hoặc báo lỗi cho lượt mới. Không thêm registry hoặc đường cấp quyền khác; server vẫn thu resource scope cũ và kiểm ACL.

M5 dùng `MainMediaView.stream` và `media.getScreenTrack()` để mượn track SCREEN đã được registry chấp nhận; chưa ready hoặc paused thì không cung cấp track. M5 không sở hữu/stop track hoặc tạo Consumer riêng; quyền vẽ vẫn kiểm theo board contract, không suy từ việc có track.

Kiểm mới tại `tests/integration/discussion-media-client.integration.ts` chạy endpoint proof/bootstrap/ICE, nguồn riêng/nguồn MAIN, deny share và promote host qua production composition. [Bàn giao SCRUM-117](../test-evidence/2026-12-02-scrum-117-discussion-media.md) phân biệt test thật với phần còn chờ browser/media nghiệm thu. Không đổi schema/index/cấu hình production hoặc mở ACTIVITY/help trong delta này.
