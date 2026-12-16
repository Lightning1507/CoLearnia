# Chat workspace — chiều rộng và thao tác tin nhắn

Bỏ giới hạn 1.040 px ở lịch sử/giới thiệu và 976 px ở composer. Nội dung dùng vùng chính với lề 24 px desktop và lề mobile hiện có. Danh sách DM bỏ nền trắng/viền cho từng người, chỉ đánh dấu cuộc trò chuyện được chọn và hover/focus.

Trả lời thread là icon góc phải trên tin nhắn: desktop hiện khi hover hoặc focus trong hàng, bàn phím Tab truy cập được và Escape đóng tooltip. Cảm ứng giữ icon khả dụng ở góc phải, dành khoảng trống trong metadata để tránh che tin nhắn. Chỉ tin đã có thread hiện số trả lời bên dưới; giữ callback/opener để panel thread khôi phục focus. DM và reply không có thao tác mở thread lồng nhau.

Tham khảo [Slack threads](https://slack.com/help/articles/115000769927-Use-threads-to-organize-discussions), [Discord threads](https://support.discord.com/hc/en-us/articles/4403205878423-Threads-FAQ), Lucian [#437 Tooltip](https://lucianlabs.dev/uxui-prompt/#437) cho icon/tooltip focus và [#417 Collapsible sidebar](https://lucianlabs.dev/uxui-prompt/#417) cho hàng điều hướng. Chỉ áp dụng phần phù hợp với yêu cầu, không thêm hành vi collapse hoặc định dạng tin nhắn ngoài phạm vi.

## Kiểm chứng

Harness development `/test/browser/workspace-chat/` dùng WorkspaceShell, TextTimeline và NavigateDirect thật với dữ liệu mẫu được ghi rõ. Harness mô phỏng chọn DM và mở/đóng panel; không phải nghiệm thu kết nối backend.

- Chromium 1920×1080: lịch sử rộng 1.642 px trong vùng chính 1.642 px; composer 1.590 px. Icon ban đầu opacity 0, hover/focus hiện; mở/đóng thread trả focus đúng nút. Nội dung dài và xuống dòng vẫn hiển thị.
- Chromium cảm ứng 375×812: icon truy cập bằng tap, thread mở phủ vùng chat; không tràn ngang. Sidebar dùng các hàng phẳng. Ảnh mobile được xem lại sau khi dành khoảng trống cho icon.
- Kiểm sáng/tối và reduced motion. Unit hồi quy kiểm thread count/callback/opener, focus/Escape, Enter/Ctrl Enter và tệp đính kèm.
- Chưa kiểm tài khoản/backend thật, gửi tệp qua dịch vụ thật hoặc screen reader. Kết quả cổng kiểm cuối ghi trong PR.

![Desktop](../ui/evidence/2026-12-16-workspace-chat-desktop.png)

![Hover](../ui/evidence/2026-12-16-workspace-chat-hover.png)

![Thread](../ui/evidence/2026-12-16-workspace-chat-thread.png)

![Dark](../ui/evidence/2026-12-16-workspace-chat-dark.png)

![Mobile](../ui/evidence/2026-12-16-workspace-chat-mobile.png)

![Sidebar mobile](../ui/evidence/2026-12-16-workspace-chat-mobile-sidebar.png)
