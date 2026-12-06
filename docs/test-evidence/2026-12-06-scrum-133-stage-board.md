# SCRUM-133 · Board trên sân khấu MAIN

`source-s2-m5-01` · [Bàn giao M2/M3/M4](../contracts/board-frame-port.md)

Kiểm trên nhánh `feat/SCRUM-133-stage-canvas-overlay` từ main `06bcaad`,
đã bao gồm SCRUM-141. Chạy Vite trên localhost và dùng Chromium headless
để gửi mouse/touch qua DevTools, đo DOM thực và đọc pixel Canvas 2D.
Fixture mount `RoomShell` thật trong StrictMode và dùng `<video>` với
MediaStream tạo bằng `captureStream()`. Projection quyền và nguồn là dữ
liệu kiểm thử.

```powershell
pnpm --filter @colearnia/web dev --port 5193 --strictPort
pnpm exec node apps/web/test/browser/stage-board/check.mjs 'C:/Program Files/Google/Chrome/Application/chrome.exe'
```

## Kết quả browser

| Ca                                                       | Kết quả                                                                                                                                                                      |
| -------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Video 1280×720 và 960×720                                | PASS. Rect canvas trùng hình `contain` trong sai số đo CSS ≤ 1,5 px. Kéo bắt đầu trong dải letterbox hiện diện không tạo nét. Unit test kiểm đủ bốn cạnh và điểm ngoài biên. |
| Sidebar, viewport 1550×950 và 1080×790, DPR 1/1,5/2      | PASS. Pixel tại trung điểm nét còn đúng sau resize. Bitmap đổi cả khi CSS giữ nguyên và chỉ DPR thay đổi.                                                                    |
| Chuột và cảm ứng qua DevTools                            | PASS. Vẽ cục bộ, hủy touch, vẽ lại, clear có xác nhận. Unit test kiểm thêm lost capture, pointer thứ hai và dọn callback.                                                    |
| Đổi revision, đổi nguồn, mất host, dừng rồi mở lại       | PASS. Nét cũ được bỏ. Khi thu quyền vẽ, video và stream đang phát giữ nguyên.                                                                                                |
| Luồng người dùng qua backend/SFU, thiết bị vật lý, TURN  | NOT TESTED. `pnpm media:smoke` PASS cho native worker/Router Opus/VP8.                                                                                                       |
| Provider M2, persistence/cold cleanup thật và adapter M4 | NOT TESTED. Unit test xác nhận DTO, đối soát ACK, source/context cũ và record cold qua JSON.                                                                                 |

## Mẫu hiệu năng

Chrome 158.0.8127.108, Windows build 22621, Intel Core i7-11850H. Viewport
1550×950, DPR 1, nguồn 4:3, bitmap 1078×809 (khoảng 3,33 MiB nếu tính RGBA).
Hai mươi nét dạng zigzag, 64 mẫu/nét trong 23,0 giây, khoảng 56 mẫu đầu
vào/giây và 1.279 điểm được giữ.

Đo từ lệnh clear canvas tới microtask cuối mỗi callback vẽ. Có 1.249 lượt
vẽ thực, trung bình 54,3 lượt/giây, p95 0,6 ms và max 3,1 ms cho phần xử
lý JS và phát lệnh Canvas. Chưa đo tốc độ present/compositor GPU hoặc
heap RSS, nên số lượt vẽ chỉ mô tả workload trên máy này. Trần backing
bitmap là 4.194.304 pixel. Unit test kiểm bitmap về 0×0 khi unmount và
mỗi lần có tối đa một callback vẽ chờ.

## Giới hạn nghiệm thu

Điểm sai số lượng tử hóa tối đa 0,00005 trên mỗi trục. Hạn mức hiện tại chỉ
áp dụng cho preview local. Kênh sync strokes/cursor và xử lý timeout của
nét tạm thuộc các task board tiếp theo. M1 cần xác nhận thời gian/fade,
M2/M4 cần review ACK và durable invalidation, M3 cần kiểm stage với media
thật trước nghiệm thu.
