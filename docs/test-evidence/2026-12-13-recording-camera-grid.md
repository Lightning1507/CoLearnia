# Recording camera grid — 13/12/2026

Branch `fix/recording-camera-grid`, working tree chưa commit/push/deploy. Bản sửa
startup recorder có sẵn từ thao tác staging trước đó được giữ nguyên. Không đụng
`.review-artifacts/`, `GR2/` hoặc ghi chú riêng `HOC_HIEU_LAB02.md` của người dùng.

## Hành vi và phạm vi

- Không share: mỗi người hợp lệ tại MAIN có một ô kể cả khi camera tắt. Camera
  bật hiện video, tắt hiện chữ cái đại diện/tên. Tên được escape trước Pango;
  chuỗi `<b>`/`&` trong dữ liệu synthetic được hiển thị như văn bản.
- Share giữ vùng lớn và cột ô người; dừng share trở lại lưới. Thứ tự theo
  participant, không theo pin/viewport/speaking của trình duyệt.
- Roster snapshot lấy dưới Workspace gate sau revalidation, chỉ metadata public
  MAIN. Source phải khớp participant/callGeneration; native add ACK tới muộn vẫn
  kiểm lại roster/source. Authority lỗi xóa roster/source, không giữ tên/viền cũ.
- Một pipeline hiện có, không capture mic/camera thêm để vẽ ô. Roster IPC có trần
  64 người và chỉ gửi delta. Cut/deadline vẫn chặn mọi nhánh hình, kể cả ô đại diện.

## Kiểm chứng gần thay đổi

- Windows: server typecheck/build và 95 unit tests qua recorder lifecycle,
  paused-ready signaling, host-recording policy đạt. Test mới kiểm camera-off
  roster không cấp native input, không gửi roster trùng, clear khi authority chưa
  rõ, không export source generation cũ và ACK add muộn sau khi owner rời roster.
- `pnpm check` Linux trên tracked snapshot cùng patch/evidence đạt harness 56/56,
  174 nguồn/link, format/lint/typecheck, **1.782 pass / 2 skip / 157 test files**
  và build contracts/server/web. Snapshot loại các artifact/ghi chú untracked
  riêng của người dùng, không thêm ignore hoặc giảm test. Sau snapshot này, ca
  ACK add muộn mới bổ sung được kiểm lại trong bộ 95/95; các chỉnh sửa Python
  cuối về partial-init/control characters và đóng source mất roster được kiểm
  bằng 27/27 và native video.
  Web vẫn cảnh báo chunk >500 kB như nền.
- Linux, container test riêng: native MAIN recording integration **6/6 đạt** qua
  auth/Socket.IO/Mongo replica/GStreamer/writer. Case mở rộng xác nhận người tắt
  camera có trong roster và người vào DISCUSSION không còn trong roster ghi.
  Finalizer admission trong suite này là port giả, không phải R2.
- Native helper/encoder test xuất MP4 1280x720 bằng RTP tổng hợp; decode/pixel
  assertions đạt cho 5 camera-off tiles, camera bật/tắt, source generation cũ,
  share + sidebar, dừng share về grid, một người và roster rỗng; cut/drain đạt.
  Source/fonts/helper chạy trong image `colearnia-recording-grid-tests:local`,
  giới hạn test 2 CPU / 3 GiB, không dùng credential hoặc dữ liệu staging.
- Python regression hiện có **27/27 đạt**. Lượt đầu bắt việc tile state chưa có
  trong constructor khi writer open lỗi; đã sửa và giữ nguyên regression đó.
  Native mediasoup worker/Router smoke đạt, không suy thành browser/TURN proof.
- Các lượt đầu native bắt lỗi ghost subtitle pad và đổi caps khi nhánh đã chạy;
  đã sửa bằng ghost source pad rõ ràng và tạo tile đúng kích thước trước PLAYING.
  Giữ nguyên assertions đọc video; không coi các lượt lỗi đó là pass. Một lượt
  lặp dùng lại tên artifact bị writer chặn EEXIST; chạy thư mục mới, không bỏ guard.
- Lượt integration đầu thiếu CI/frozen install nên dừng trước test. Chạy lại với
  CI/frozen lockfile đạt 6/6, không sửa assertions hoặc tăng timeout.

## Frame từ video synthetic

Đây là frame giải mã từ MP4 thực do helper xuất, không phải ảnh UI browser.
[Manifest nguồn cuối](2026-12-13-recording-camera-grid-source-manifest.json)
ghi SHA-256 của file thay đổi/ảnh, không chứa env hoặc credential.

![Năm người tắt camera vẫn có lưới](2026-12-13-recording-camera-grid-off.png)

![Camera bật chỉ thay đúng ô](2026-12-13-recording-camera-grid-on.png)

![Share cùng các ô camera tắt](2026-12-13-recording-camera-grid-share.png)

## Giới hạn bàn giao

Chưa deploy thay đổi grid này. Cần build server image có textoverlay/Pango/font;
image hotfix chỉ sửa startup trước đó không tự có dependency mới. Chưa nghiệm
thu browser camera/mic/share thật, upload R2/READY/playback, PRIVATE revoke trong
stream, tải 25/50 người hoặc soak 3 giờ. Không báo Done/khả năng capacity từ
video synthetic. Không tự reset/seed/migrate dữ liệu người dùng.
