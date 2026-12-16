# Điều khiển âm lượng cuộc họp

Nút Âm lượng nằm trực tiếp trên header cuộc họp; mobile dùng icon loa. Hộp thoại 360 px có các hàng ngang tên, slider, phần trăm và icon tắt/mở tiếng. Nhóm chung gồm tổng, trao đổi và âm thanh chia sẻ; Discussion có thêm tiếng giảng. Nhóm từng người liệt kê người tham gia khác từ roster hiện tại, kể cả khi mic tắt, cộng nguồn người nói đã được audio runtime chấp nhận (ví dụ Host MAIN kế thừa trong Discussion). Không hiển thị thanh tự nghe chính mình.

Tham khảo [Lucian #192 — Three-channel mixer](https://lucianlabs.dev/uxui-prompt/#192), giữ focus ring, trạng thái mute và reduced motion; chuyển thành hàng ngang theo yêu cầu, dùng theme và audio owner của dự án. Không thay media runtime, quyền phát hoặc phạm vi nhận âm thanh. Mức riêng dùng speaker ID; tắt/mở mic sau đó vẫn nhận lựa chọn nghe cá nhân.

Kiểm thử Chromium với harness development `/test/browser/meeting-v3/`, dữ liệu mẫu: desktop 1440×900 và mobile 375×812. Bốn người khác có slider ngay cả khi mic tắt. Kéo Hoàng Đức xuống 40%, tắt tiếng, đóng/mở lại; phím ArrowRight tăng lên 45%. Sáng/tối và reduced motion hoạt động, không có pageerror hoặc tràn ngang. Ảnh được xem trực tiếp. Unit regression kiểm nút mở trực tiếp, mức tổng và mức/mute riêng cập nhật đúng audio owner độc lập nhau; giữ call identity/video khi chuyển panel.

Chưa kiểm âm thanh qua loa vật lý hoặc cuộc gọi nhiều máy. Kết quả lệnh kiểm tra cuối ghi trong PR.

![Desktop](../ui/evidence/2026-12-16-meeting-volume-desktop.png)

![Mobile](../ui/evidence/2026-12-16-meeting-volume-mobile.png)

![Dark](../ui/evidence/2026-12-16-meeting-volume-dark.png)
