# Gửi và đọc lịch sử chat cuộc họp của SCRUM-110

`meeting.chat.history` đọc tin gốc trong đích Everyone của phạm vi MAIN hoặc GROUP mà socket đang thực sự tham gia. Gửi `requestId`, `sessionId`, `epoch`, `callGeneration`, `expectedPolicyRevision`, `audienceEpoch` và `scope`. `limit` mặc định 20, tối đa 30. Dùng `nextBefore` làm `before` ở lần sau. Cursor là message ID, được kiểm lại bên trong cùng conversation. Kết quả theo thứ tự mới đến cũ, gồm ID, người gửi, nội dung text và timestamp.

Server kiểm authority trước và sau khi đọc, nhả gate khi chờ MongoDB và kiểm lại lượt quyền tại điểm gửi ACK. Mỗi socket chỉ có một lượt đọc đang chạy và toàn process tối đa bốn, chừa ít nhất hai slot pool. Mỗi truy vấn có timeout 750 ms. Đổi nhóm hoặc audience/policy revision trong lúc đọc khiến kết quả cũ bị từ chối. Conversation phải còn mở và khớp Workspace, kênh và phiên.

Trước rollout, provision index `ix_meeting_history_scope` trên `conversations` với key `{ workspaceId: 1, kind: 1, 'scope.sessionId': 1, 'scope.channelId': 1, 'scope.groupId': 1 }` và giữ `ix_message_scope_cursor` hiện hành. Thiếu index scope thì endpoint trả lỗi phụ thuộc. Server không tự tạo index khi mở kết nối.

## Gửi text

`meeting.chat.send` nhận các trường context như history, `clientMessageId` (UUID), `text` và `destination`. Với Everyone truyền `{ type: 'EVERYONE' }`. Với Host truyền `{ type: 'HOST', participantId }` của host hiện trên projection. Server kiểm host hiện hành, trả CONFLICT khi context hoặc host cũ và không đổi đích. ACK thành công trả `{ message }`. Gửi lại cùng ID, nội dung và hội thoại trả cùng message. Đổi nội dung hoặc hội thoại với cùng ID trả CONFLICT.

Ghi text dùng một write có deadline 600 ms dưới gate hiện có, dùng chung admission với history, tối đa một thao tác/socket và hai send/process. Mongo cập nhật conversation trong transaction để đồng bộ với close. Dùng index `ix_meeting_history_scope` và unique `uq_message_retry` từ schema tin nhắn. Sau commit, `meeting.chat.message` tới socket thuộc cùng scope Everyone hoặc đúng hai bên Host, trừ người gửi đã có ACK. Event chứa `destination`, `message` và context người nhận. Server kiểm lại generation, audience và quyền trước khi giao hàng đợi. Tin Everyone vẫn được đọc qua history nếu lỡ event. Panel giữ cửa sổ 240 tin liền mạch. Khi tải lùi vượt cửa sổ, vẫn có thể đọc tiếp tin cũ hoặc chọn **Về tin mới nhất** để lấy cửa sổ mới cùng cursor mới. Inbox cập nhật quyền trả lời của cặp đang chọn khi nhận metadata mới. Panel cuộc họp mở cùng call socket hiện có. Khi thu gọn hoặc mất quyền, panel bỏ nội dung và URL ảnh đã mở.

## Hộp thư Host

`meeting.chat.inbox` nhận context như history và cursor `before` tùy chọn. Kết quả gồm tối đa 20 cặp đang mở thuộc chính actor, tên người trao đổi và cursor. Dùng `conversationId` từ inbox trên `meeting.chat.history` để mở đúng cặp. Chỉ hai người ban đầu trong phiên còn quyền đọc cặp khi host đổi. Host hiện hành trả lời bằng đích `{ type: 'HOST_REPLY', conversationId }`; server yêu cầu host thuộc cặp và đã có tin đến từ người còn lại. Host mới không nhận cặp của host trước.

Khi một cặp đang mở, panel gửi `conversationId` thay cho `before` tới `meeting.chat.inbox` để đồng bộ quyền trả lời của đúng cặp, kể cả khi cặp ở trang cũ. Lượt đọc này dùng cùng ACL, trả tối đa một cặp và `nextBefore: null`. Nếu cặp không nằm trong phạm vi được đọc, danh sách trả về rỗng.

## Ảnh

Ảnh composite từ board đi qua cùng upload/bind/download, với context bổ sung
theo [SCRUM-138 capture/chat](board-chat-capture.md). Ảnh này có file/reference
riêng; nhận ảnh không cấp quyền snapshot hoặc FRAME gốc.

Upload và download dùng các đường `uploads` và `files/:fileId/content` của kênh cùng cookie và quy tắc CSRF hiện có. Header `X-Meeting-Chat-Context` chứa socketId, sessionId, epoch, callGeneration, audienceEpoch, expectedPolicyRevision và scope. Upload thêm destination. Server so cookie với auth của socket rồi kiểm lại scope/host trước ghi, sau ghi và khi bind.

Ảnh JPEG, PNG hoặc WebP giữ cùng ngưỡng byte, pixel và quota của adapter upload. Gửi một ảnh bằng `imageId` từ receipt STAGED, có thể gửi kèm text hoặc để text rỗng. Tin và binding READY ghi cùng transaction. Đọc ảnh kiểm conversation ở scope hiện tại hoặc cặp HOST_PRIVATE và kiểm binding message. Stream được đăng ký để thu theo scope, phiên hoặc quyền. Khi runtime đổi quyền, client hủy việc đọc và bỏ blob URL của phạm vi cũ.

Ca kiểm local dùng MongoDB, Socket.IO, multipart thật và adapter byte trong RAM. Nghiệm thu kho R2 private, proxy HTTPS và luồng hai browser vẫn cần môi trường test tích hợp.

## Receipt v2 và consumer CHAT-01/02

Web mới gửi `receiptVersion: 2` trong history/inbox/send và khai báo
`meetingChatReceipts: 2` trong handshake. ACK send/history v2 trả thêm
`message.clientMessageId` từ bản ghi đã lưu; event chỉ thêm trường đó cho socket
có capability. Client cũ tiếp tục nhận message không có trường mới. Schema client
mới đọc được cả hai dạng. Không đổi idempotency, ACL, index hoặc trạng thái commit.

Consumer gộp pending/ACK/history bằng người gửi + clientMessageId, giữ nguyên
payload và đích gửi khi retry. Event được kiểm session/epoch/generation/audience/
scope trước merge. Everyone cập nhật trực tiếp; Host inbox tiếp tục đối soát để
xác định đúng cặp và quyền trả lời. Lượt history đầu giữ buffer event hữu hạn để
không ghi đè tin đến trong lúc đọc. Polling dự phòng 4 giây vẫn được giữ khi panel
mở; gửi có ưu tiên trước lượt poll kế tiếp và tối đa một lệnh chat/socket.

Outbox cuộc họp giữ tối đa 8 tin trong RAM, không persist qua đóng panel/logout.
Ảnh tải bằng endpoint có xác thực, gần viewport; cùng file/API dùng chung lượt
đọc, tuần tự với ảnh khác, giới hạn giữ 20 MiB byte ảnh nén/API. Đổi scope/mất
quyền/ẩn viewport nhả reference, hủy lượt không còn consumer và thu blob URL.
Giới hạn này không phải phép đo tổng RAM decoded hoặc capacity server. Video,
SVG và HTML không được render bằng đường ảnh inline. File thường giữ nút tải.

Khi rollout, cập nhật server hỗ trợ receipt v2 trước rồi mới cập nhật web. Web mới
gửi trường v2 vào request strict; server cũ chưa hỗ trợ có thể từ chối request.
Tương thích legacy ở đây là server mới phục vụ được web cũ và schema web mới đọc
được message cũ, không phải cam kết web mới chạy với mọi server cũ.
