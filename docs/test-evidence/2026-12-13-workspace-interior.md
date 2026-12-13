# Giao diện bên trong workspace

Thiết kế được đối chiếu với HTML do người dùng cung cấp: sidebar xanh nhạt, logo xanh dương/cyan, bộ chuyển workspace có vai trò, kênh được chọn có vạch nhấn, khung chat và composer gọn, bảng thông tin bên phải và drawer trên mobile.

## Phạm vi triển khai

- Áp dụng CSS giới hạn trong shell, giữ controller chat, DM, thread, quyền truy cập, tải tệp và call-owner hiện có.
- Sidebar desktop rộng 278 px, tablet 252 px; chuyển sang drawer tại 800 px. Nhóm kênh và họp trực tiếp có nút thu/mở với trạng thái accessibility.
- Đặt menu tùy chọn hiện có tại chân sidebar; không thêm các thao tác hồ sơ/quản trị giả trong HTML demo. Tên và vai trò lấy từ projection hiện có, không sao chép tài khoản hay tin nhắn mẫu vào đường dẫn workspace thật.
- Composer dùng chung cho kênh, DM và thread: Enter gửi, Ctrl hoặc Command + Enter chèn xuống dòng tại vùng chọn. Giữ nội dung ngoài vùng chọn, vị trí con trỏ, giới hạn 4.000 Unicode code point, kiểm tra kết nối và tệp đính kèm. Không gửi khi Enter đang hoàn tất IME hoặc là key auto-repeat.
- Mobile giữ cỡ chữ nhập tin 16 px và vùng bấm gửi/đính kèm ít nhất 44 px.

## Kiểm tra tự động

- Baseline shell, TEXT và DM trước khi sửa: 72/72 test đạt.
- Hồi quy sau khi sửa: 80/80 test đạt, gồm 8 ca mới cho Enter ở kênh/DM/thread, Ctrl/Command + Enter thay vùng chọn, IME tiếng Việt, mất kết nối và giới hạn Unicode.
- `pnpm check`: đạt harness, format, lint, typecheck, 1.795 unit test pass và 2 skip theo cấu hình hiện có, production build. Một ca symlink của harness skip trên Windows.
- `pnpm audit --audit-level=high`: đạt; còn một advisory low và một moderate, không đổi dependency hoặc ngoại lệ audit.

## Kiểm tra trình duyệt

- Bản build được phục vụ bằng Vite preview; kiểm tra trên route fixture có nhãn bằng các component React thật. Enter gửi đúng một tin đã được fixture xác nhận; Ctrl+Enter chèn LF, nội dung nhiều dòng được giữ nguyên.
- Độ rộng 375, 768, 800, 801, 1080 và 1440 px không tràn ngang; kiểm desktop/mobile sáng và tối, bảng thành viên, menu, thu/mở nhóm kênh và drawer.
- Fixture shell kiểm riêng tên kênh dài 80 ký tự, giữ bản nháp khi mở bảng/menu hoặc resize qua breakpoint, và giữ trạng thái call-owner ngoài panel. Không bật mic/camera thật.
- Lượt kiểm trên production bundle không có pageerror hoặc console error. Trong quá trình sửa có lỗi dev hot reload khi rebuild module/context; điều hướng mới và production bundle không tái hiện lỗi đó.
- Đã xem ảnh ở kích thước thực để kiểm chữ tiếng Việt, cắt/tràn, màu sáng/tối và cỡ điều khiển mobile.

![Desktop sáng](../ui/evidence/2026-12-13-workspace-interior-desktop.png)

![Desktop tối](../ui/evidence/2026-12-13-workspace-interior-dark.png)

![Mobile](../ui/evidence/2026-12-13-workspace-interior-mobile.png)

![Drawer mobile](../ui/evidence/2026-12-13-workspace-interior-sidebar.png)

## Giới hạn kiểm chứng

Ảnh và thao tác trình duyệt dùng fixture trong bộ nhớ, không phải nghiệm thu server thật, WebSocket đa máy, upload/download thật, truyền media hoặc thiết bị vật lý. Các test database/infrastructure và media smoke tiếp tục theo CI. Không đổi schema, ACL, API, retry identity hoặc call runtime từ nhiệm vụ giao diện này.
