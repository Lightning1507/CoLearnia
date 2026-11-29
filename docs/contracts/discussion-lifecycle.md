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

Host không vào DISCUSSION để hỗ trợ. Tạo nhóm không tự di chuyển roster hoặc cấp quyền đọc riêng. Không có approve/reject, sửa roster hay chuyển người khác. Chuyển scope phải xử lý tài nguyên cũ trước; mic/camera không tự bật lại.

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
