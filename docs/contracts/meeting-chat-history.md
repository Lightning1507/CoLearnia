# Lịch sử chat cuộc họp của SCRUM-110

`meeting.chat.history` đọc tin gốc trong đích Everyone của phạm vi MAIN hoặc GROUP mà socket đang thực sự tham gia. Gửi `requestId`, `sessionId`, `epoch`, `callGeneration`, `expectedPolicyRevision`, `audienceEpoch` và `scope`. `limit` mặc định 20, tối đa 30. Dùng `nextBefore` làm `before` ở lần sau. Cursor là message ID, được kiểm lại bên trong cùng conversation. Kết quả theo thứ tự mới đến cũ, gồm ID, người gửi, nội dung text và timestamp.

Server kiểm authority trước và sau khi đọc, nhả gate khi chờ MongoDB và kiểm lại lượt quyền tại điểm gửi ACK. Mỗi socket chỉ có một lượt đọc đang chạy và toàn process tối đa bốn, chừa ít nhất hai slot pool. Mỗi truy vấn có timeout 750 ms. Đổi nhóm hoặc audience/policy revision trong lúc đọc khiến kết quả cũ bị từ chối. Conversation phải còn mở và khớp Workspace, kênh và phiên.

Trước rollout, provision index `ix_meeting_history_scope` trên `conversations` với key `{ workspaceId: 1, kind: 1, 'scope.sessionId': 1, 'scope.channelId': 1, 'scope.groupId': 1 }` và giữ `ix_message_scope_cursor` hiện hành. Thiếu index scope thì endpoint trả lỗi phụ thuộc. Server không tự tạo index khi mở kết nối.

PR đầu triển khai luồng đọc Everyone qua entry Socket.IO. Gửi tin, fanout, ảnh, inbox HOST_PRIVATE và UI chat vẫn tiếp tục trong SCRUM-110. Integration dùng MongoDB test và tin fixture để kiểm phân trang, cursor ngoài phạm vi và audience cũ.
