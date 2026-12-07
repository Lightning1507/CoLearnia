# RoomShell ACTIVITY — SCRUM-121

Consumer S2-M3-05 mở rộng RoomShell/RoomManagementPanel hiện hành; không thêm owner, transport, audio graph, bộ đếm deadline hoặc backend chat/board. Nguồn quyền vẫn là [projection/lifecycle](activity-lifecycle.md), [draft](activity-draft.md), [deadline](activity-deadline.md), [help/announcement](host-controls.md) và [media ACTIVITY](activity-media-client.md).

## Entry và interface

`MainCallProvider` mount `ActivityRoundStatus` trong mô tả phòng cho mọi scope. `RoomManagementPanel` mount `ActivityControls`, dùng cùng `session.eligibility` như picker DISCUSSION/host. Mở/đóng panel không mở call hoặc media mới.

`DiscussionRuntime` bổ sung `getActivityDraft`, `subscribeActivityDraft`, `ensureActivityDraft`, `refreshActivityDraft`, `saveActivityDraft` và getter `getActivityDeadline`. Save đi qua cùng intent gate/retry của start/help/host/DISCUSSION/announcement. Draft get chỉ đọc metadata, có một request hiện hành, không poll; đóng call, đổi scope/revision/host bỏ read/model và phản hồi cũ. Mất quyền host còn hủy intent save local để ACK cũ không khóa thao tác member. Không persist draft hoặc quyền.

Draft save dùng schema strict và envelope hiện hành. Timeout/unknown giữ nguyên requestId/payload, kể cả RANDOM; nút kiểm tra lại chỉ đối soát operation, không tạo lượt random/start mới. Sau save/replay, client đọc draft canonical thay vì suy từ ACK rằng scope hoặc phiên bản hiện hành đã được cấp. Lỗi read cần người dùng tải lại; không tự retry start bị từ chối.

Editor chỉ host hiện hành ở MAIN/GUIDANCE. Picker là participant LIVE connected không phải host, gồm cả người ở DISCUSSION. Roster/danh sách phân công hiển thị riêng số người hiện diện của projection; không tải media/chat/board nhóm khác. RANDOM gửi tập người và số nhóm cho server, UI nhận preview rồi có thể chỉnh MANUAL. Tên, duration nguyên 1–120, nhóm không rỗng và mỗi người tối đa một nhóm theo schema/server. Không dùng random phía browser hoặc danh sách Workspace thay eligibility.

Bản stale, eligibility khác revision, chỉnh sửa chưa lưu, read chưa xong hoặc intent đang gửi/unknown/pending đều chặn start. Start có xác nhận rõ đóng DISCUSSION và phân người, gửi ID/version draft đã lưu cùng preparedPolicyRevision. Server tiếp tục kiểm fingerprint/ACL ngay tại start. Rời/đổi host/revoke trước commit không được suy từ UI rằng vẫn còn quyền.

## Countdown và scope

UI đọc mốc monotonic `SessionProjectionRuntime.getActivityDeadline()` vốn đã quy đổi round/deadline/serverTime. Interval 1s chỉ lấy mẫu hiển thị; không khởi tạo hay gia hạn deadline. Host MAIN và member MAIN/GROUP dùng cùng top-level round và hiển thị deadline server. Không suy deadline từ thời điểm mount hoặc chỉ viewer.scope. Background trở lại gọi resync hiện hành; clock ngày giờ client đổi không làm reset. Cleanup effect dừng interval/listener khi round mất hoặc panel/call unmount.

Ở zero UI báo chờ máy chủ thu nhóm và đưa về MAIN; không tự sửa projection, phát lệnh end hay cấp MAIN bằng timer. Pause mic/đổi nguồn dùng adapter SCRUM-118 hiện hành. ACTIVITY_ENDING và CANCELLING báo đang xử lý, không coi lượt đã STARTED; CANCELLED yêu cầu kiểm tra/lưu lại và chủ động start lượt khác. Completed cùng cleanupPending giải phóng command gate và ghi rõ byte cũ còn dọn, không tự coi operation pending hoặc cleanup đã hoàn tất.

Member chỉ có nút vào lại nhóm ACTIVITY server đánh canJoin; leave gửi chính round/group hiện hành. Host không join như member, chỉ help nhóm ACTIVITY mở. Help A→B dùng cùng adapter/token, thu A trước B; chọn nhóm đang hỗ trợ không tạo lại thao tác. Rời help chủ động giữ trạng thái mic theo policy; member về MAIN tắt mic để tự bật lại. Mất mạng/expiry/revoke không đưa tiếng help cũ ra MAIN. UI hiển thị tên scope, nguồn screen hiện hành hoặc chưa có nguồn, không fallback hình MAIN vào ACTIVITY.

Announcement dùng control Âm thanh của SCRUM-119 và trạng thái ở header: chỉ host MAIN, không help, stop đúng ID; không tự bật mic. ACTIVITY không được nhận announcement audio mặc định. Không có host move-member, pause/gia hạn timer hoặc kết thúc ACTIVITY thủ công.

## Chat, board và bàn giao

Giữ nguyên `RoomCollaborationPanel` với provider/HostInbox hoặc MeetingChatPanel fallback của M2. Mỗi slot nhận session/epoch/revision/viewer/host hiện hành, abort/remount panel đúng context, bỏ target/inbox/draft trái quyền; không nhân call/audio hoặc tự mở nhóm khác bằng role host. Nguồn board/stage đi theo media binding SCRUM-117/118. SCRUM-121 không triển khai backend/inbox mới, freeze artifact hoặc giả định frame/kho đã sẵn sàng.

Không có DB schema/index/biến môi trường production mới. Browser test `tests/browser/activity-room.browser.ts` dùng entry app thật, ba tài khoản và Mongo/native test riêng; cần cổng Vite 5298 trống, Chromium đã cài và `COLEARNIA_DB_TEST_PORT`. Dùng `pnpm exec vitest run --config vitest.browser-audio.config.ts tests/browser/activity-room.browser.ts` (không chạy song song native test dùng cùng port). Kết quả và giới hạn tại evidence SCRUM-121; mock/unit không thay browser/mic/TURN/gate năm người.

### Admission khi giao packet sau đổi scope

Browser thật phát hiện gate có thể tạm báo `SERVER_BUSY` khi kiểm quyền trước giao ACK proof, đúng lúc return/rejoin phát sinh đồng bộ media/eligibility. Socket port giữ nguyên packet trong hàng đợi, lùi 50 ms rồi kiểm quyền lại; không gửi khi chưa được phép và không replay lệnh nghiệp vụ. Deadline gốc 2 giây, byte/part cap và nhánh đóng khi deny/hết hạn vẫn giữ nguyên. Không mở quyền, bỏ kiểm auth hoặc tăng quota proof. Regression kiểm revoke giữa hai lượt, admission kéo dài quá budget và composition Mongo/native với admission delivery bị inject một lượt busy.

Browser journey tách nhịp DISCUSSION trước start ít nhất 61 giây để tuân quota proof hiện hành 4/user/phút. Đây là kiểm hành trình, không phải chứng minh có thể đổi scope liên tục không giới hạn. Ca burst chạm quota phải được ghi riêng, không tăng quota hoặc tự retry start để làm xanh.
