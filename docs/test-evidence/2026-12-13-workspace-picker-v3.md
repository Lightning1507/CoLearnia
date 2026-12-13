# Workspace picker V3

Màn chọn workspace sử dụng logo và bố cục từ bộ thiết kế CoLearnia-V3-Final. Đây là giao diện React nối với API hiện có; không đưa tài khoản hoặc workspace mẫu vào ứng dụng.

## Phạm vi

- Logo PNG và favicon gốc; palette xanh dương/cyan giới hạn trong màn chọn workspace.
- Ba cột trên desktop, hai cột trên tablet và danh sách gọn trên mobile; sáng/tối dùng preference hiện có.
- Lọc theo vai trò, tìm tên không dấu và sắp xếp A–Z/Z–A trên các trang đã tải. Thông báo phạm vi kết quả và nút tải trang tiếp theo được giữ lại. Chưa có dữ liệu mở gần đây nên không cung cấp kiểu sắp xếp đó.
- Form tạo chuyển thành dialog nhưng giữ controller tạo, CSRF, đối chiếu và gửi lại cùng requestId. Nút tham gia kiểm định link cùng origin và chuyển vào luồng xem/xác nhận lời mời hiện có; không tự gọi accept.
- Không đổi contract, schema DB, ACL hoặc luồng media. Giữ thông báo thu quyền và lỗi refetch của workspace đang mở.

## Kiểm tra

- Baseline: WorkspacePages và InvitationPage đạt 17/17 test trước khi sửa.
- Hồi quy gần thay đổi: WorkspacePicker, WorkspacePages và InvitationPage đạt 21/21 test. Ca mới kiểm phân trang khi bộ lọc không khớp, tìm kiếm không dấu, giữ requestId khi gửi lại, chặn link ngoài/sai token và ẩn cache khi server xác nhận mất quyền.
- `pnpm check`: harness, format, lint, typecheck, unit tests và production build đạt. Unit suite: 1787 đạt, 2 bỏ qua theo cấu hình hiện có; harness có một ca symlink bỏ qua trên Windows.
- `pnpm audit --audit-level=high`: đạt; báo một advisory low và một moderate, không thay dependency hay ngoại lệ audit.
- Browser Chromium trên bản React/Vite: 375, 768 và 1440 px không tràn ngang; kiểm sáng/tối, trạng thái rỗng/lỗi, tên dài 80 ký tự, tìm kiếm/lọc/sắp xếp, Escape và chuỗi gửi lại sau phản hồi tạo không xác định. Không ghi nhận pageerror trong lượt kiểm tra.

## Ảnh giao diện

Các ảnh dưới dùng API bị chặn và thay bằng phản hồi tổng hợp trong trình duyệt để kiểm tra giao diện, không phải bằng chứng chạy backend hay tài khoản thật. Đã xem ảnh desktop/mobile sáng và tối, form tạo, lỗi/rỗng và tên dài trước khi bàn giao.

![Desktop sáng](../ui/evidence/2026-12-13-workspace-picker-v3-desktop.png)

![Desktop tối](../ui/evidence/2026-12-13-workspace-picker-v3-dark.png)

![Mobile sáng](../ui/evidence/2026-12-13-workspace-picker-v3-mobile.png)

## Giới hạn

Chưa chạy server/DB thật, thiết bị vật lý hoặc kiểm tra tải; Docker engine không khả dụng trong môi trường local. CI tiếp tục kiểm media smoke, DB/infrastructure và các cổng bắt buộc. Kiểm tra trình duyệt với API tổng hợp không thay nghiệm thu tích hợp thật hoặc chứng nhận accessibility.
