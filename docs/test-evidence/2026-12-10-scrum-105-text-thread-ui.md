# SCRUM-105 — Kiểm giao diện thread TEXT

## Môi trường

Ngày 10/12/2026, Windows, Node/pnpm theo môi trường dự án, MongoDB replica set rs0 local và Microsoft Edge headless. Nhánh tính năng từ main `9618c0f9`. Backend HTTP/Socket.IO, auth, channel access, TEXT service và file provider thật; DB/scratch test riêng được dọn sau lượt kiểm. Browser storage fixture ở bộ nhớ, không dùng tài khoản hoặc dữ liệu mẫu trong sản phẩm.

## Hành vi đã kiểm

- Hai browser context/cookie độc lập mở cùng tin gốc PRIVATE và trao đổi reply hai chiều; reply không xuất hiện trên dòng chính, không có nút mở thread lồng. Count sau hai reply là hai.
- Chủ động làm mất HTTP ACK sau commit đầu tiên; event vẫn đối soát ra một reply. Unit composer kiểm retry cùng clientMessageId/payload/root và từ chối receipt khác root. Test backend kiểm duplicate send không tăng count, root khác kênh và reply làm parent bị từ chối.
- Chọn TXT và PNG bằng input thực, XHR qua proxy đến upload kênh, service spool/hash/kiểm ảnh/bind thật và browser nhận thấy cả hai attachment. Browser nhận bấm Tải xuống tệp TXT, HTTP content 200 và provider đọc byte tương ứng. `/health/uploads` vẫn trả 404. Provider storage test trong bộ nhớ; chưa nghiệm thu R2 staging.
- Thêm 31 reply theo tốc độ không vượt sender budget hiện hành để kiểm phân trang, mở lại và tải trang cũ riêng. Tổng 34 reply, không phải một bài kiểm tải hoặc capacity.
- Đổi root/kênh xóa draft cũ, quay lại không tự mở panel cũ. Escape đóng panel và trả focus về nút mở; reload browser nhận bù count/history.
- Gỡ grant PRIVATE qua API M1 khi panel đang mở làm panel/nội dung private biến mất. Request history/send tiếp theo bị 404. Owner chỉ đọc sau khi được thêm vào PRIVATE, không dùng quyền quản trị thay content access.
- Desktop 1360 px/mobile 390 px, light/dark không tràn ngang; ảnh chụp local trong test-results đã gitignore. Đã mở ảnh thực để kiểm bố cục và contrast.
- Unit kiểm snapshot/event trùng, count đảo thứ tự/snapshot muộn, reconnect bù count, revoke khi chờ snapshot count, ACK/receipt sai root, abort read retry, projection đầy khi ACK đến trước event và nhiều count từ root chưa tải.

## Lệnh và kết quả

- Bộ TEXT/DIRECT gần thay đổi, typecheck và lint đạt; các ca giới hạn bộ nhớ được chạy lại sau rà soát.
- `pnpm exec vitest run --config vitest.database.config.ts apps/server/test/text-sync.integration.ts apps/server/test/text-transport.integration.ts apps/server/test/attachment-upload.integration.ts`: 38 đạt, 14 skip theo điều kiện sẵn có của suite; ca thread đồng bộ/count và file integration được chạy. Không suy các ca skip là đạt.
- `pnpm exec vitest run --config vitest.browser-thread.config.ts`: một hành trình hai context đạt. Kiểm browser dùng Edge cài sẵn; không tải thêm browser hoặc package.
- `VITEST_MAX_WORKERS=1 pnpm check`: đạt harness, format, lint, typecheck, 151 file unit test với 1.728 test đạt/2 skip và build. Build web còn cảnh báo chunk trên 500 kB; không bỏ hoặc đổi ngưỡng kiểm để làm xanh.

## Bổ sung theo review M2

Test count bận xác nhận snapshot và load older vẫn live, giữ tin/count hiện có và lease, retry nền hữu hạn rồi dừng; ACL count vẫn xóa projection. Snapshot count muộn sau revoke không hồi dữ liệu. 66 test TEXT/DIRECT gần thay đổi đạt. Browser Edge hai context chạy lại đạt, thêm Tab/Shift+Tab trên mobile không vào timeline bị che; focus lập trình vào composer nền cũng bị chặn bằng inert. Desktop giữ cả hai cột focus được, Escape trả focus về nút mở như cũ. Không kiểm lại Nginx/R2 thật.

## Giới hạn nghiệm thu

Lượt follow-up focus: test browser tái hiện đóng ở 390 px không trả focus do nút mở còn inert trong handler. Chuyển trả focus sang layout effect sau commit DOM, chỉ khi người dùng chủ động đóng. Chạy lại hai cách Escape/nút Đóng tại cả 390 và 1360 px đều trả focus đúng nút mở; Tab/Shift+Tab và thu PRIVATE vẫn đạt. 66 test TEXT/DIRECT, lint file sửa, web/browser typecheck và web build đạt; chưa chạy lại toàn bộ DB suite hoặc pnpm check trong lượt sửa focus nhỏ này. Build còn cảnh báo chunk >500 kB.

Follow-up ngày 12/12: callback mở thread nhận chính `event.currentTarget` thay cho suy từ `document.activeElement`. Browser tái hiện lỗi khi focus bắt đầu ở composer rồi kích hoạt nút mở không focus trước. Sau sửa, tám tổ hợp Escape/nút Đóng × 390/1360 px × focus ban đầu ở nút/composer đều trả về đúng nút mở. 66 test TEXT/DIRECT, lint file sửa, web/browser typecheck và web build đạt; không chạy Safari hoặc kiểm lại kho staging trong lượt này.

Chưa kiểm browser với kho private R2 staging hoặc Nginx thật, chưa chạy toàn bộ DB suite hoặc kiểm tải kết hợp. Proxy browser fixture mô phỏng ranh giới API/health, không chứng minh triển khai staging đã áp dụng đủ cấu hình/index. G09/MS2 cần bằng chứng kho thật và review M2; không đóng Jira Done hoặc merge/deploy trong lượt triển khai này.
