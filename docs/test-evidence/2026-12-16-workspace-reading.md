# Khả năng đọc và panel thread

## Thay đổi

- Nội dung chat và thread 16 px, tên người/kênh/DM 15 px, thời gian 13 px. Giữ chiều ngang chat và composer đã mở rộng.
- Thay banner kết nối/đồng bộ ban đầu bằng skeleton tĩnh có nhãn tải cho screen reader. Chat và DM ở trạng thái bình thường không hiện nhãn kết nối. Lỗi kết nối thực tế vẫn có thông báo ngắn và nút kết nối lại; draft và cơ chế chặn gửi khi chưa sẵn sàng được giữ.
- Bỏ nhãn chia sẻ lặp khỏi bố cục sân khấu; mô tả nguồn vẫn khả dụng cho screen reader. Trạng thái kỹ thuật thường lệ khi bắt đầu/dừng share chuyển sang thông báo hỗ trợ truy cập. Lỗi, nút dừng share, trạng thái không khả dụng và phạm vi nhóm vẫn còn.
- Thông tin hoạt động dùng ngôn ngữ sản phẩm, không hiện timestamp hạn máy chủ hoặc nhãn nguồn chưa chia sẻ. Không đổi deadline, quyền, runtime hoặc tự kết thúc lượt.
- Thread có thanh phân cách theo [Lucian #101 Split workspace](https://lucianlabs.dev/uxui-prompt/#101): kéo trái/phải, phím trái/phải, Home/End, Escape hoặc nhấp đúp để đặt lại. Mặc định 380 px, giới hạn phụ thuộc vùng chứa và tối đa 680 px; co theo vùng chứa. Kích thước được giữ trong vòng đời kênh khi đóng/mở. Bản nháp không bị unmount khi kéo.
- Mobile dưới hoặc bằng 900 px tiếp tục mở thread phủ vùng chat và ẩn tay kéo. Nút đóng là icon X, có nhãn và tooltip Đóng thread, vùng bấm lớn hơn trên cảm ứng.
- Mục Trò chuyện và nút + trong sidebar sản phẩm được giữ. Harness trước thiếu tiêu đề này; bản kiểm thử hiện có đúng nhóm và nút mở picker mẫu.

## Kiểm chứng

Harness development `/test/browser/workspace-chat/` dùng các component giao diện thật với dữ liệu mẫu; `?connection=loading` và `?connection=offline` chỉ mô phỏng trạng thái trình bày, không giả lập kết nối backend thật.

- Chromium: kéo thread từ 380 lên 571 px; Home về 280, End tới 680, Escape đặt lại 380. Kiểm giữ 428 px qua đóng/mở.
- 1440/901 px có tay kéo; 900/375 px ẩn tay kéo, không tràn ngang. Bản nháp giữ nguyên qua resize và chuyển độ rộng viewport. Chữ nội dung đo được 16 px.
- Theme sáng/tối, reduced motion, icon X và mục Trò chuyện + được xem và thao tác trực tiếp. Lượt kiểm responsive không có pageerror.
- Unit hồi quy kiểm giới hạn/phím/reset/ResizeObserver cleanup, trạng thái tải/yên lặng/lỗi, thread callback, call identity và media binding. Kết quả cổng kiểm cuối ghi trong PR.

Chưa nghiệm thu backend/tài khoản thật, loa/camera/mic vật lý, truyền share nhiều máy hoặc screen reader. Resize là trạng thái UI, không thay luồng dữ liệu.

![Chat và mục Trò chuyện](../ui/evidence/2026-12-16-workspace-reading-desktop.png)

![Thread có tay kéo và icon X](../ui/evidence/2026-12-16-workspace-reading-resized.png)

![Loading](../ui/evidence/2026-12-16-workspace-reading-loading.png)

![Mất kết nối thật vẫn có hướng xử lý](../ui/evidence/2026-12-16-workspace-reading-offline.png)

![Dark](../ui/evidence/2026-12-16-workspace-reading-dark.png)

![Mobile](../ui/evidence/2026-12-16-workspace-reading-mobile.png)
