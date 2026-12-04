# Gửi và đọc lịch sử chat cuộc họp của SCRUM-110

`meeting.chat.history` đọc tin gốc trong đích Everyone của phạm vi MAIN hoặc GROUP mà socket đang thực sự tham gia. Gửi `requestId`, `sessionId`, `epoch`, `callGeneration`, `expectedPolicyRevision`, `audienceEpoch` và `scope`. `limit` mặc định 20, tối đa 30. Dùng `nextBefore` làm `before` ở lần sau. Cursor là message ID, được kiểm lại bên trong cùng conversation. Kết quả theo thứ tự mới đến cũ, gồm ID, người gửi, nội dung text và timestamp.

Server kiểm authority trước và sau khi đọc, nhả gate khi chờ MongoDB và kiểm lại lượt quyền tại điểm gửi ACK. Mỗi socket chỉ có một lượt đọc đang chạy và toàn process tối đa bốn, chừa ít nhất hai slot pool. Mỗi truy vấn có timeout 750 ms. Đổi nhóm hoặc audience/policy revision trong lúc đọc khiến kết quả cũ bị từ chối. Conversation phải còn mở và khớp Workspace, kênh và phiên.

Trước rollout, provision index `ix_meeting_history_scope` trên `conversations` với key `{ workspaceId: 1, kind: 1, 'scope.sessionId': 1, 'scope.channelId': 1, 'scope.groupId': 1 }` và giữ `ix_message_scope_cursor` hiện hành. Thiếu index scope thì endpoint trả lỗi phụ thuộc. Server không tự tạo index khi mở kết nối.

## Gửi text

`meeting.chat.send` nhận các trường context như history, `clientMessageId` (UUID), `text` và `destination`. Với Everyone truyền `{ type: 'EVERYONE' }`. Với Host truyền `{ type: 'HOST', participantId }` của host hiện trên projection. Server kiểm host hiện hành, trả CONFLICT khi context hoặc host cũ và không đổi đích. ACK thành công trả `{ message }`. Gửi lại cùng ID, nội dung và hội thoại trả cùng message. Đổi nội dung hoặc hội thoại với cùng ID trả CONFLICT.

Ghi text dùng một write có deadline 600 ms dưới gate hiện có, dùng chung admission với history, tối đa một thao tác/socket và hai send/process. Mongo cập nhật conversation trong transaction để đồng bộ với close. Dùng index `ix_meeting_history_scope` và unique `uq_message_retry` từ schema tin nhắn. Sau commit, `meeting.chat.message` tới socket thuộc cùng scope Everyone hoặc đúng hai bên Host, trừ người gửi đã có ACK. Event chứa `destination`, `message` và context người nhận. Server kiểm lại generation, audience và quyền trước khi giao hàng đợi. Tin Everyone vẫn được đọc qua history nếu lỡ event. Inbox HOST_PRIVATE, ảnh và UI còn trong SCRUM-110.
