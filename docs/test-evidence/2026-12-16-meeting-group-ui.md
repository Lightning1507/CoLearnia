# Giao diện cuộc họp và nhóm học tập — 16/12/2026

## Đối chiếu giao diện tham chiếu

| Nguồn                                    | Áp dụng trong ứng dụng                                                                                                                                                                                                                                                      |
| ---------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Cuộc họp chính V3 (`index (4).html`)     | Giữ sân khấu, chia sẻ màn hình, toolbar, chat, thiết bị, âm lượng, ghim ô và thu gọn của giao diện hiện có. Thay nhãn camera tắt bằng biểu tượng có tooltip và tên truy cập; căn cùng hàng với tên người tham gia.                                                          |
| Discussion V1 (`index (5).html`)         | Thẻ nhóm, số người hiện diện, trạng thái chờ/đang trao đổi/nhóm hiện tại; hộp thoại tên, mục đích và chọn người; nút vào/đóng theo quyền hiện hành; thanh nhận biết nhóm và nút về phòng chung.                                                                             |
| Discussion + Activity (`index (6).html`) | Hộp thoại chuẩn bị hoạt động, thời lượng, cách phân nhóm, thêm/xóa/đặt tên nhóm, danh sách được phân và người chưa phân; giữ bản xem trước từ server, lưu revision và xác nhận bắt đầu. Countdown, vào lại nhóm được phân và hỗ trợ của host tiếp tục dùng runtime hiện có. |

Các điều khiển gọi `DiscussionRuntime`; bản chuẩn bị chưa phải membership. Xóa một nhóm trong bản chuẩn bị bỏ phân công của nhóm đó, giữ phân công của các nhóm còn lại và không tự gửi lệnh lưu/bắt đầu. DISCUSSION vẫn không được chia sẻ nguồn riêng. Board, freeze/resume, âm thanh và thiết bị tiếp tục do provider hiện hành quản lý.

Không đưa bộ chuyển vai, dữ liệu thành viên mẫu, nguồn bài giảng mẫu hoặc nút thử tình huống của HTML vào giao diện sản phẩm. Không mở thêm bộ capture.

## Kiểm tra giao diện

Đã xem bằng trình duyệt với fixture được ghi rõ “Dữ liệu kiểm thử · Không phải phiên học thật”:

- Desktop 1440×900, mobile 375×812, chiều rộng 320px và màn hình ngang 760×360; light/dark mode.
- Mở hộp thoại, chọn người và trạng thái nút tạo; thêm nhóm, phân người rồi xóa nhóm; không tự chuyển phân công sang nhóm khác.
- Escape đóng hộp thoại và trả focus về nút mở; hộp thoại cuộn trong màn hình thấp, tiêu đề/nút đóng và footer giữ khả năng truy cập.
- Banner DISCUSSION/ACTIVITY, countdown theo deadline của fixture; chia sẻ riêng bị khóa trong DISCUSSION.
- Lưới mobile hai cột; banner không chiếm phần chiều cao của sân khấu. Trạng thái camera không còn hiện chữ lặp dưới mỗi ô.

Fixture chỉ kiểm bố cục và thao tác UI. Chưa nghiệm thu vòng tạo → vào nhóm → media/chat/board → về MAIN với nhiều tài khoản qua mạng thật trong đợt này; chưa đo TURN hoặc tải đồng thời. Lỗi board trong fixture được báo là không có backend board, không mô phỏng lưu nét thành công.

## Điều chỉnh kích thước sau review

Hộp thoại tạo nhóm giới hạn 520px; chuẩn bị hoạt động 680px. Giảm padding, khoảng cách, cỡ tiêu đề và chiều cao trường nhập/nút trên desktop; giữ vùng bấm 44px với con trỏ cảm ứng. Không dùng CSS zoom hoặc transform để thu nhỏ toàn bộ ứng dụng.

Bản thu gọn này đã qua typecheck web, ESLint, Prettier, 23 test trong 5 file liên quan và Vite production build. Build còn cảnh báo kích thước bundle lớn. Đã xem lại bản thu gọn bằng cửa sổ Edge ở zoom 100%: desktop sáng/tối, responsive mobile 375×673 sáng/tối, panel nhóm và hộp thoại hoạt động mobile tối. Nút Xong không còn giãn hết hàng; không thấy tràn ngang hay nhãn camera đè tên. Đã tắt mô phỏng thiết bị và đóng DevTools sau kiểm tra.

Media smoke đã khởi tạo được native mediasoup worker/Router với Opus/VP8; kết quả không thay thế kiểm gọi thật hoặc cô lập nhóm. Bộ check toàn repo ở lượt trước dừng vì assertion tên mục UI cũ; assertion đã đổi sang mục Nhóm trao đổi và test đó chạy lại đạt. Chưa có kết quả chạy lại toàn bộ bộ test sau sửa assertion.
