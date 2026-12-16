# Mini cuộc họp — trình chiếu và người nói

## Thay đổi

Mini view ưu tiên stream trình chiếu hiện có. Video dùng object-fit contain, muted, không thêm âm thanh phát lại. DOM binding chỉ gắn/gỡ srcObject, không capture, subscribe nguồn mới hoặc dừng track. Khi mất stream nhưng còn nguồn chờ, hiển thị nền chờ trung tính; khi dừng share, trở lại camera. Nếu autoplay bị chặn, có nút hiển thị trình chiếu.

Khi không share, mini ưu tiên người đang nói từ snapshot VAD đã được chấp nhận thay cho cặp self/Host cố định. Khi share, tên người nói xuất hiện trong thanh nhỏ dưới video; thanh compact hiện tên/biểu tượng ở header kể cả khi camera bị ẩn. Màn chính và mini có viền xanh nhấp nhẹ cùng biểu tượng âm thanh; im lặng hoặc metadata hết hiệu lực thì bỏ hiệu ứng. Reduced motion giữ viền tĩnh. Không suy ra người nói từ trạng thái bật mic.

Sửa chồng ô mini do aspect-ratio 1.36 thắng rule auto và tính chiều rộng từ chiều cao: mỗi ô giờ bám đúng cột, max-width 100%. Đo sidebar 238 px: hai ô 116 px, khoảng cách 6 px, không giao nhau. Không đổi grid 3 + 2 ở màn chính.

Âm lượng chuyển khỏi header thành mục riêng trong Khác, mở trực tiếp dialog tổng/từng người đã có. Nút rời mini giữ màu đỏ cả khi hover.

## Kiểm chứng

Harness development `/test/browser/meeting-v3/` dùng component thật. Canvas captureStream tạo slide kiểm thử có khung hình thay đổi; tín hiệu VAD được điều khiển có chủ đích qua harness, không phải âm thanh từ người thật. Không gọi thiết bị vật lý.

- Chromium: floating, ghim sidebar và mobile compact đều thấy màn trình chiếu. 1440/760/375 px không tràn ngang. Compact vẫn giữ khung trình chiếu khi đang share.
- Stream ID không đổi qua chuyển chế độ, native video track còn live, call owner giữ identity; captureAttempts bằng 0. CurrentTime tăng từ 0 lên khoảng 1,29 giây trong 1,3 giây ở cùng binding; videoWidth 960 từ canvas.
- Người thứ ba ngoài cặp self/Host xuất hiện khi nói; đổi về im lặng loại bỏ data-speaking. Hiệu ứng thường cho animationName meeting-speaker-pulse, reduced motion cho none. Đã xem ảnh sáng/tối, tên/badge và hai ô sau sửa aspect-ratio.
- Khác mở Âm lượng; dialog có 4 slider cá nhân trong fixture. Header không còn nút âm lượng.
- Unit regression kiểm stream thay thế/mất đi/unmount đều gỡ DOM binding và không stop track, trạng thái VAD từ audience cũ không hiển thị; giữ call identity và các mức âm lượng. Kết quả cổng kiểm cuối ghi trong PR.

Chưa nghiệm thu backend/tài khoản thật, microphone VAD vật lý, mạng nhiều máy hoặc TURN. Preview dùng hình stream trình chiếu được runtime cung cấp; không thêm canvas vẽ tương tác hoặc điều khiển board vào mini.

![Mini trình chiếu](../ui/evidence/2026-12-16-mini-share-detail.png)

![Hai ô không chồng và người đang nói](../ui/evidence/2026-12-16-mini-speaker-detail.png)

![Compact mobile](../ui/evidence/2026-12-16-mini-share-compact.png)

![Màn chính người đang nói](../ui/evidence/2026-12-16-mini-speaking-main.png)

![Âm lượng trong Khác](../ui/evidence/2026-12-16-mini-volume-more.png)

![Trình chiếu tối](../ui/evidence/2026-12-16-mini-share-dark.png)
