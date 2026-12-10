# SCRUM-138 — Chụp board gửi meeting chat

`source-s2-m5-06` · S2-M5-06 · FR-09-01/02, FR-06, FR-11.

Đây là ảnh meeting chat được giao trong SCRUM-138. Dùng runtime board và
attachment provider hiện hành; không thêm board runtime, storage provider hoặc
projection công bố board. Chính sách nguồn tại [board collaboration](../product/board-collaboration.md),
ACL/binding tại [meeting chat](meeting-chat-history.md), FRAME tại
[DISCUSSION](discussion-frames.md) và [ACTIVITY](activity-boards.md).

## Entry và ảnh composite

RoomShell sở hữu một capture bridge cho stage và composer trong cùng room.
Drawing layer đăng ký adapter, cleanup so đúng identity; callback cũ không gỡ
adapter mới. Composer chọn Everyone/Host hiện hành trước khi bấm “Chụp bảng và
gửi tới …”. Capture không đổi đích và không có fallback khi thiếu Host.

Adapter đọc snapshot board đã lọc quyền và ảnh/video đang render: MAIN dùng nguồn
MAIN, DISCUSSION LIVE kế thừa MAIN, ACTIVITY LIVE chỉ nguồn nhóm; FROZEN dùng ảnh
FRAME đã tải thành công. Canvas tạm dùng kích thước intrinsic, ghép committed
strokes còn hạn theo đồng hồ server, cùng tọa độ/màu/width với renderer. Draft và
preview chưa commit không đưa vào attachment. Không chụp DOM/toolbar/letterbox.
Không stop track, đổi transport, AudioGraph hoặc CallController.

Giữ ngân sách renderer hiện có: cạnh ≤4096, ≤4.194.304 pixels, PNG ≤attachmentBytes
(10 MiB). Đây là admission capture bảo thủ; server vẫn inspect bytes/MIME/pixels
theo upload config hiện hành. Encode deadline 5 giây, một thao tác composer,
toàn thao tác tối đa 120 giây; bitmap giải phóng trong finally. Có nút hủy;
ảnh chờ retry được bỏ sau 120 giây không gửi, khi bỏ ảnh/chuyển tab/unmount.

## Wire và server authority

`meeting.chat.send` và `X-Meeting-Chat-Context` thêm trường optional:

```ts
boardCapture: {
  board: MainBoardContext;
  frameId: string | null; // null = LIVE, UUID = đúng FRAME đang chụp
}
```

Send có boardCapture bắt buộc có imageId. Context này không cấp quyền. Server
kiểm trong registry.withContext: actor/auth, phiên/epoch/callGeneration,
audienceEpoch/policyRevision, scope và Host participant đã chọn. Board runtime
kiểm boardId/contextVersion/source identity và frameId chính xác, phase/deadline,
kill switch và trạng thái retiring. LIVE đổi/dừng nguồn bị từ chối; FROZEN hợp lệ
vẫn được chụp khi nguồn live đổi/dừng. Resume/FRAME thay thế làm thao tác cũ stale.
Upload gate kiểm trước/sau I/O; send kiểm lại trước transaction bind/message.

M2 tạo file ATTACHMENT mới, không dùng FRAME fileId hoặc đổi purpose/ref FRAME.
Conversation target và meeting authorization stamp của upload phải trùng bind.
Receipt mới lưu thêm `scope.meetingCapture` từ context capture đã được server
kiểm khi staging. Upload/status retry phải giữ identity này. Trong transaction
bind, M2 đọc receipt rồi yêu cầu context gửi khớp chính xác identity đã lưu;
thiếu/lệch context trả CONFLICT, không đi qua nhánh ảnh thường. Callback từ
registry.withContext kiểm lại source/FRAME hiện hành bằng identity của receipt
trước khi chuyển READY. Ảnh thường không có metadata này vẫn dùng flow hiện hành.
Field là metadata nội bộ bổ sung, không phải grant hoặc FRAME reference; không
thay index/validator hiện hành hoặc tự chạy migration. Receipt trước thay đổi
không có marker không thể suy ngược là ảnh board từ bytes; khi rollout cần xét
vòng đời STAGED cũ qua M2, không tự phân loại lại hoặc reset DB.
Message và READY binding ghi cùng Mongo transaction. Retry cùng clientMessageId
và cùng nội dung/attachment trả cùng message; ACK mất hiển thị kết quả chưa xác
định và giữ mã để retry. Nếu context đã mất, không replay; kiểm lịch sử được phép.
Hủy sau khi send bắt đầu cũng có thể có kết quả chưa xác định.

Snapshot source/frame đổi, scope/host/revision thay đổi hoặc adapter unmount làm
capture fence hết hiệu lực. Browser không dùng callback cũ để gửi vào context mới.
Server vẫn từ chối client cố tình bỏ qua fence. Người nhận ảnh chỉ có quyền chat
attachment, không nhận quyền board/FRAME. Host mới không nhận lịch sử cặp Host cũ.

## Cleanup, quan sát và bàn giao

Board/group close dùng closer M4 → board/frame/download và M2 cold cleanup hiện
có. Member leave không xóa shared FRAME; close group thu GET FRAME, ảnh chat đã
bind vẫn theo owner/conversation của M2. Upload không bind đi qua orphan cleanup
M2; không xóa bytes chỉ vì React unmount. Cleanup pending không mở lại ACL.

Composition có `inspectBoardCaptures()` trả `{ accepted, rejected }`: tổng lượt
kiểm board capture trong process, gồm recheck upload và send, không phải số ảnh
đã gửi. Counter bão hòa tại MAX_SAFE_INTEGER, không chứa ID/nội dung ảnh; reset
khi process restart. Có thể đọc qua composition trong debugger/test, chưa có
HTTP metrics endpoint hay exporter. Upload/bind/cleanup dùng diagnostics và
typed errors hiện hành của M2/M4; không gọi counter này là telemetry đầy đủ.

M3 review composite và media continuity; M2 review bind/orphan/ref/GET; M4 review
withContext, scope/host/revoke/close. Gate S2-M4-08 cần kiểm lại private R2,
reconnect/revoke và tải kết hợp 5 người trước khi nghiệm thu; test object double
không chứng minh private R2 hoặc capacity 25/50.
