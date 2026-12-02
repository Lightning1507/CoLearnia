# Deadline ACTIVITY — SCRUM-130

## Entry và trạng thái

TIMER-01 dùng `roundId/deadline` do server chốt tại start. Không có command expiry, kết thúc ACTIVITY thủ công, pause hoặc gia hạn. MAIN runtime gọi maintenance mỗi giây; lifecycle ACTIVITY kiểm lượt đến hạn dưới Workspace gate. Các đường đọc/cấp context, resync, lệnh nhóm và commit sau await cũng reconcile để không cấp GROUP khi callback maintenance chưa tới. Host mất mạng hoặc browser background không dừng thời hạn. Không thêm collection hay phục hồi media sau restart.

Deadline lượt, auth và reconnect dùng thời gian ngày giờ của server. Budget admission/đọc authority dùng `performance.now()` để đo thời gian thực đã trôi qua; đồng hồ ngày giờ thay đổi không được làm cạn hoặc gia hạn budget I/O. Deadline admission được giữ nguyên qua các lần đọc và retry trong cùng operation.

Reconcile tại request chỉ cài fence và thu native GROUP dưới Workspace gate, không chờ authority I/O hay ACK cleanup GROUP. Người vốn MAIN tiếp tục đọc/dùng context trong ACTIVITY_ENDING; người đang chuyển scope chưa được cấp MAIN. Maintenance khám phá các lượt đến hạn và cài fence trước khi tiến hành đọc authority/chờ cleanup, để một Workspace đọc chậm không trì hoãn việc thu native ở Workspace khác. Gate đang bận được hoãn riêng; cùng pass không chờ lấy gate đó.

| Mốc                             | Hành vi                                                                                                                                                                                                    |
| ------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Chưa đến hạn                    | ACTIVITY giữ cùng deadline cho MAIN và mọi nhóm. Người về MAIN sớm không đổi thời hạn.                                                                                                                     |
| Đến hoặc quá deadline           | Chuyển ACTIVITY_ENDING, khóa nhóm đúng round, bỏ help và phân công của lượt, thu SCOPE/PARTICIPANT_SCOPE và pending cũ.                                                                                    |
| Chưa xác nhận thu quyền/pending | Giữ barrier và phase ACTIVITY_ENDING; retry có budget, không cấp MAIN cho người đang chuyển. Resync của người này có thể trả DEPENDENCY_UNAVAILABLE để thử lại. Người vốn MAIN vẫn dùng context hiện hành. |
| Quyền và pending đã thu         | Đưa các participant thuộc chuyển đổi về MAIN, đóng nhóm, bỏ round và chuyển GUIDANCE. Chỉ lúc này nhận DISCUSSION mới.                                                                                     |
| Còn byte/ref cleanup            | Tiếp tục dọn các handle cũ. Kết quả nội bộ có thể completed cùng cleanupPending=true; đây không phải quyền đọc nhóm còn hiệu lực.                                                                          |

Mỗi lượt có tối đa một operation expiry trong lifecycle hiện hành. Những lần kiểm lặp dùng lại operation và handle; bản ghi nội bộ giữ replay/sạch theo TTL 60 giây hiện hành. Public command vẫn chịu quota 512 record; expiry bắt buộc có thêm một record mỗi room đang kết thúc, bị chặn số lượng bởi giới hạn room của MAIN registry. Pending cleanup không bị loại theo TTL. Một pass xử lý tối đa tám lượt đến hạn và tám operation, theo budget cleanup chung, xoay vòng và hoãn riêng Workspace lỗi.

## Cleanup và race

- Chụp session/epoch/round cùng target/generation/audience trước khi thu scope. Thu các nhóm của đúng lượt và các handle bắt buộc của join/leave còn đang chờ; không bỏ kết quả cleanup cũ khi chuyển ownership của operation.
- Media closer hiện hành đóng transport/Producer và vô hiệu pending native operation của nhóm. Đóng share lease của người chuyển; nguồn MAIN của người không thuộc chuyển đổi không bị reset. Controller thiết bị hiện hành tắt nguồn khi đổi audience/scope và không tự bật mic ở MAIN.
- Start còn pending khi đến hạn đi qua cancellation chung; không biến retry thành start thành công. Join/leave đang await không cấp lại GROUP quá hạn. Không tự quay lại scope nhóm khi reconnect, resume hoặc takeover; generation mới không bị completion cũ thay đổi.
- Expiry lặp, end hoặc callback cũ chỉ đối soát handle đã chụp. Byte cleanup cũ không đóng lượt mới. Không phục hồi nhóm đóng hoặc ghép chat/board riêng ra MAIN.
- Nếu deadline vượt qua một lần fanout đang đọc authority và đọc đó lỗi dependency/budget, giữ cursor chưa gửi cho lifecycle đối soát; không gửi grant cũ hoặc ngắt cuộc gọi MAIN còn quyền. AUTH_REQUIRED/FORBIDDEN vẫn đi qua thu quyền bình thường.

## Projection và bên nhận

Dùng cùng projection của SCRUM-129: `phase`, `round: { roundId, deadline } | null`, `serverTime`. Client khai báo `auth.sessionProjectionVersion: 2` để nhận hai field sau; socket cũ giữ định dạng strict tương thích trên event và snapshot. Không thêm field phá decoder v2. M3 dựng countdown từ deadline/server time hiện hành; không lấy thời điểm mount/reload làm mốc mới và không dùng timer client để cấp quyền. ACTIVITY_ENDING là đang thu nhóm, GUIDANCE cùng round=null là lượt đã kết thúc về quyền.

Operation expiry không có socket ACK riêng; `pending/completed/cleanupPending` là kết quả nội bộ của cùng cleanup lifecycle. ACK command cũ vẫn mô tả operation đã nhận, không khẳng định lượt còn mở và không cấp media/chat/board.

## Bằng chứng và giới hạn

Test lifecycle điều khiển clock/adapter cho deadline, host offline, cleanup chậm/lỗi, join đang chờ, byte cleanup, end và generation/round mới. Test production Socket.IO/MongoDB/native mediasoup kiểm maintenance tự thu nhóm, Producer nhóm đóng, Producer MAIN giữ nguyên và native create trả trễ không được cấp. Clock được điều khiển trong fixture, không đổi duration 1–120 phút của sản phẩm. Đây không phải đo SLA staging hoặc nghiệm thu browser mic/camera/TURN.

Chat cuộc họp, frame và board chưa mount consumer thật trong MAIN composition này. Artifact guard kiểm DB để xác nhận không có artifact; nếu tồn tại hoặc không xác minh được thì giữ pending/deny. Không gọi guard là closer của tính năng đã hoàn tất. M2/M5 phải mount hot/cold closer của mình vào cùng adapter, kiểm lại expiry khi mở consumer. UI countdown/help ở SCRUM-121/131; gate tích hợp cuối theo SCRUM-132.
