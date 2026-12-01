# Host tạm và hoàn quyền — SCRUM-126

## Entry và authority

MAIN registry xử lý kế vị tại callback disconnect của socket server, `session.resume`, join mới và sweep định kỳ. Không có socket command bầu/hoàn host cho client. Socket.IO/Engine.IO heartbeat timeout đi qua cùng callback disconnect; không thêm heartbeat hoặc ownership grace thứ hai. Thời gian phát hiện phụ thuộc cấu hình Engine.IO và mạng, chưa là SLA triển khai.

Chọn ngẫu nhiên trong participant connected, auth/access còn hiệu lực, đúng ownership và không có scope transition/handoff đang chạy. Kiểm lại authority dưới Workspace gate và trước CAS/grant. Không dùng quyền Workspace owner/admin để ưu tiên election.

## Đích hoàn quyền

- Người bắt đầu và người nhận bàn giao chính thức thành công là đích hoàn quyền. Giữ auth session và membership/incarnation gốc, không chỉ user ID.
- A mất mạng → B tạm → C tạm vẫn giữ A. B trở lại là member khi C còn hợp lệ; A quay lại hợp lệ được hoàn quyền. Hết ownership grace, A phải join mới và nhận generation mới; chỉ role được hoàn, không hồi thiết bị/scope cũ.
- Thu auth/access xóa đích liên quan, kể cả ownership của người đó đã được dọn. Cấp lại quyền không khôi phục đích cũ. Khi không còn đích hợp lệ, người được bầu tiếp theo trở thành đích mới.
- Bàn giao chính thức đổi đích khi commit thành công; operation thất bại/chưa rõ kết quả không đổi đích. Đích chỉ sống trong runtime của cùng phiên; app restart/end không phục hồi vai trò.

Hết reconnect grace giữ đích hoàn host và phân công ACTIVITY để kiểm lại khi join mới. Chủ động rời cuộc gọi xóa đích hoàn host của người rời, nhưng vẫn giữ phân công ACTIVITY của lượt còn hạn. Hai trạng thái được xử lý riêng; auth/access bị thu vẫn xóa cả hai theo phạm vi tương ứng.

## Deny, cleanup và grant

Disconnect thu role và quyền kết nối cũ ngay, không chờ reconnect grace. MAIN registry dùng lifecycle chuyển host chung: invalidate quyền host cũ, bỏ help hiện hành, đóng Consumer/command phụ thuộc HOST_ROLE. Participant được chọn đang nhóm về MAIN; thu PARTICIPANT_SCOPE, đóng share cũ và pause MIC trước grant. Không đổi roster/location của người khác hoặc round/deadline; không tự bật thiết bị hay mở lại help.

Election dùng lại handle thu toàn participant của disconnect khi có; grant chỉ sau `permissionRevoked` và `pendingInvalidated` của đúng epoch/generation cũ cùng role/scope handles. Byte cleanup còn lại được theo dõi riêng. Handle/request cũ không chuyển sang generation mới. Lỗi đọc ứng viên không làm hỏng cleanup disconnect đã được nhận; sweep thử election tiếp. Handoff của member khác không chặn election toàn phòng.

CAS/read-back dùng cùng metadata writer với [host transfer](host-transfer.md). Chưa xác nhận DB hoặc cleanup thì giữ host null và operation pending; không lấy ACK cũ làm grant. Sweep có budget/replay limit hiện hành, không polling vô hạn trong một request. End/revoke/disconnect có thể làm target hết hợp lệ giữa cleanup và DB; guard chặn grant, read-back xử lý write đã gửi trước khi bù.

## Không còn ứng viên và fanout

Không có ứng viên connected thì giữ host null, chỉ giữ ownership tới deadline grace gốc tối đa 30 giây. Không kéo dài deadline, không empty grace. Khi không còn ownership hợp lệ thì dùng end lifecycle; join/resume/end được serialize dưới gate.

`host.changed` mang projection lọc theo viewer và revision/audience hiện hành, không gửi đích hoàn quyền hoặc credential cho client. Snapshot xếp hàng trước thay đổi policy bị bỏ khi đã stale thay vì ngắt một socket còn quyền; auth/access/scope/generation vẫn được kiểm trước gửi. Client dùng projection/resync để cập nhật role, không tự election.

## Bàn giao và giới hạn

M3 dùng `host.changed`/snapshot cho RoomShell; M1 dùng revoke port/cohort hiện hành; M2/M5 nối closer HOST_ROLE/PARTICIPANT_SCOPE vào entry consumer khi bật chat/board/help/recording. Artifact guard hiện giữ deny khi có dữ liệu chưa có closer thật, không coi placeholder là cleanup hoàn tất. UI và lifecycle help/announcement đầy đủ tiếp tục ở task tương ứng.

Kiểm runtime gồm MongoDB, Socket.IO production composition, heartbeat timeout thật và native transport. Fixture ACTIVITY kiểm scope/round nhưng chưa chứng minh ACTIVITY media trên trình duyệt. Chưa kiểm hai mạng, browser camera/mic hoặc TURN cho kế vị; không suy native worker thành bằng chứng cuộc gọi đầu cuối.
