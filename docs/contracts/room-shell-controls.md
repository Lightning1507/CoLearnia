# RoomShell: DISCUSSION, host và slot cộng tác — SCRUM-120

Consumer web dùng RoomShell v11 và CallControllerOwner hiện hành. MainCallProvider mount RoomManagementPanel trong panel Người tham gia, RoomCollaborationPanel trong panel Chat/Bảng; đổi panel không acquire lại call hoặc dựng media/audio graph. ACTIVITY/help/countdown tiếp tục ở SCRUM-121.

## Danh sách và command

DiscussionRuntime giữ một mutation intent trên socket cuộc gọi cho discussion.create/join/leave/close/closeAll và host.transfer. Input/ACK parse bằng contracts; ACK được giới hạn theo maxControlBytes. Sending khóa thao tác; pending hoặc kết quả chưa rõ giữ nguyên event/requestId/envelope để retry. Completed kèm cleanupPending chỉ báo byte/ref còn dọn, không bị coi là pending. ACK không cấp role/scope: sau kết quả command, consumer gọi session.resync và render projection đã chấp nhận.

Picker tạo roster và chuyển host đọc session.eligibility, gồm participant LIVE hợp lệ xuyên scope. Danh sách không phải membership và không cấp quyền nội dung nhóm. Không gọi danh sách Workspace để thay participant LIVE. Selection dùng revision của danh sách, reset khi context/revision thay đổi hoặc danh sách đang tải lại; server vẫn kiểm target/revision/quyền tại commit. Không có approve DISCUSSION, tự election hoặc thao tác hoàn host từ client. Projection chỉ có host hiện hành; UI không đoán host tạm, đích hoàn quyền hoặc lý do host null.

Eligibility được đọc một lần tự động cho context/revision khi mở panel; request trùng được gộp. Người dùng có thể tải lại thủ công hoặc đồng bộ lại phòng. Không polling liên tục hoặc tự resync lặp sau lỗi đọc. Mất projection/audience/generation và abort xóa metadata; response cũ không hồi dữ liệu. Roster chỉ là danh sách dự kiến; số người trong nhóm dùng memberCount, nút join dùng canJoin + phase/scope. Nhóm biến mất hoặc canJoin=false không giữ nút từ roster cũ.

Đồng bộ lại phòng do người dùng chủ động cho phép đúng một lượt eligibility mới kể cả revision giữ nguyên. Closed là terminal riêng với syncing/error dù cursor đều null: hủy intent ngay, không xử lý ACK hoặc retry đời đã đóng. Kiểm lifetime cả trước khi emit sau notify và sau await; subscriber teardown đồng bộ không phát command/read mới.

Resync tự động cũng xóa đồng thời danh sách, read token và lastReadKey. Khi projection trở lại ready với cùng binding/revision, picker nạp đúng một lượt mới; panel theo dõi eligibility idle kể cả khi React gộp syncing → ready thành cùng lượt render. Read đang chờ được gộp; ACK/finally của read đã invalidate không cập nhật dữ liệu hoặc xóa read mới. Read lỗi giữ error và không tự polling/resync.

Về phòng chung chỉ gửi discussion.leave; Rời/Kết thúc cuộc họp tiếp tục đi MainCall departure/navigation contract. Khi về MAIN, mic tắt và camera đang bật tiếp tục theo policy SCRUM-117; UI báo phạm vi camera mới, không tự xin track hoặc cấp scope.

## Slot cho M2/M5

Export từ apps/web/src/features/live/index.ts: RoomCollaborationSlotsContext và các type RoomCollaborationSlots, RoomSlotProps, RoomSlotContext, RoomChatTarget, HostPrivatePair. Provider bọc bên ngoài MainCallProvider (không đặt trong children của provider, vì call overlay là sibling của children).

- Chat nhận context, signal và target EVERYONE của scope hiện hành hoặc HOST_PRIVATE với cặp bất biến conversationId/requester/host.
- HostInbox nhận cùng context/signal và onSelectPair. M2 tự tải danh sách cặp được server cho phép, chọn người hỏi và gọi onSelectPair; không dựng inbox từ roster. Shell chỉ nhận cặp chứa viewer, hiện tên người hỏi/đích gửi. Kiểm này hỗ trợ UX, không thay ACL của M2.
- Board nhận context/signal khi projection.permissions.readBoard cho phép. M5 mượn media track/registry đang có, không tạo controller hoặc Consumer riêng.

Context chỉ chứa sessionId, epoch, policyRevision, viewer public và hostParticipantId; không có ticket, cookie, token hoặc native handle. M2/M5 phải dùng signal để hủy fetch/subscription/upload/pending và cleanup effect khi unmount; không nhận signal nghĩa là cleanup đã hoàn tất ở server. Thu quyền artifact vẫn cần hot closer/cold invalidation của domain trước khi provider mở tài nguyên bền.

Mỗi context/host/role/scope/revision mới thay riêng subtree slot, abort lifetime cũ; projection null hoặc đóng panel cũng abort. Chọn cặp chat khác abort và unmount riêng conversation trước, không giữ lịch sử/composer cặp cũ. Callback onSelectPair cũ bị bỏ. Không tự chuyển đích sang Everyone hoặc host mới; context mới bắt đầu ở Chưa chọn. Provider phải kiểm cặp/generation/revision tại gửi và không gửi pending của cặp trước vào đích mới. Host không vào DISCUSSION để trả lời; host mới không nhận lịch sử cặp host cũ.

Cặp đã chọn được copy/freeze cả conversationId và hai participant metadata; cập nhật object cache của provider không đổi đích hoặc tên cặp đang mở. Type requester/host cũng readonly. Shell không giữ tham chiếu mutable làm identity cho composer.

Provider Chat/HostInbox/Board hiện chưa được cung cấp trong entry web; slot đang mount và báo chưa khả dụng, không tạo conversation/frame hoặc ACK cleanup giả. M2-05 sở hữu việc nối provider và evidence hai nhóm hỏi → host MAIN chọn/đọc bù/trả lời đúng từng cặp. Bàn giao slot không chờ task đó Done và không tạo dependency ngược.

Nguồn: [DISCUSSION](discussion-lifecycle.md), [chuyển host](host-transfer.md), [kế vị/hoàn quyền](host-succession.md), [messaging access](messaging-access.md), [group policy](../product/groups-media-policy.md).
