# SCRUM-122 — interface PoC MAIN động

Đầu ra của S2-M3-06, tiếp nối [SCRUM-53](../test-evidence/2026-11-19-scrum-53-recording-poc-report.md). Đây là harness Linux có mediasoup/GStreamer thật và nguồn tổng hợp, **không phải provider recording đã mount vào app**. Nghiệp vụ/quyền tiếp tục theo [recording](../product/recording.md), storage theo [recording sink](recording-sink.md). Không commit READY, không cấp quyền nghe nhóm hoặc gọi API sản phẩm bằng identity giả.

## Consumer và giao diện thử

Python điều khiển Node qua JSON lines trên stdin/stdout trong cùng container không có mạng ngoài. Node giữ một worker/router; mỗi nguồn có Producer/Consumer và PlainTransport RTP/RTCP loopback. Catalog fixture sở hữu `scope=MAIN`; private fixture bị từ chối trước khi mở transport. Điều đó chỉ kiểm fixture admission, chưa chứng minh ACL từ M4/runtime phiên thật.

- `add {id, name, port}` trả `descriptor {name, generation, kind, scope, ip, rtpPort, rtcpPort, rtpParameters}`. Generation nguồn tăng khi mở lại; source descriptor không mang đường dẫn hoặc credential.
- Python liên kết receiver trước `start {id,name,generation}`. Receiver chỉ ready sau buffer giải mã đầu tiên, không dựa vào PLAYING, socket bind hoặc ACK start. Video chờ keyframe; mất dữ liệu/nguồn không ready phải ra deadline rõ.
- `remove {id,name,generation}` đóng Consumer/transport/Producer đúng thế hệ; callback thế hệ cũ trả `STALE_SOURCE`. Python chặn input, bỏ pad compositor/mixer và ảnh cache trước khi loại nguồn. Không dùng gain=0 thay thu nguồn.
- `stop {id}` thu toàn bộ source authority và publisher của fixture. Python đóng gate cho cả input và fallback trước khi gọi; `inputStopped` chỉ ghi sau ACK này. Mốc cắt là running time của clock pipeline, **không phải vị trí muxer**. Buffer đã được nhận trước cut có thể còn drain; buffer decoded không được tăng sau cut.
- EOS, writer NULL, remux/fsync/verify là bước riêng sau input-stopped, ngoài ACK. Timeout drain không biến ACK input-stopped thành xác nhận writer đã đóng hoặc artifact sẵn sàng. File lỗi/hủy không được coi là kết quả hoàn tất.

M2/M4 consumer cần giữ identity `session/epoch/recordingId/attemptId/recording generation/operationId` của contract sink khi tích hợp. ID số trong protocol trên chỉ phân giải request của **một lượt fixture**, không thay các identity đó hoặc receipt bền. Chuyển host không tạo attempt mới; end-call đợi input cut chứ không đợi encode/storage. Provider quyền/attempt và adapter sink bền vẫn thuộc các task triển khai sau; không lấy PoC này để tự mở gate.

## Profile và cách chạy

`infra/recording-poc/Dockerfile` dùng cùng Node 26.13.1/mediasoup 3.32.2 với main tại thời điểm nhận task, Debian bookworm, GStreamer 1.22 và FFmpeg. Đây là image bổ sung công cụ; Dockerfile app hiện hành chưa có GStreamer/FFmpeg/helper. Runner không sửa hoặc deploy image app.

```powershell
.\scripts\run-recording-dynamic-poc.ps1 -Build -OutputRoot C:\Temp\colearnia-scrum122 -RunName short-01
```

OutputRoot chỉ chứa media tổng hợp. Mỗi RunName phải mới, không reset dữ liệu/ghi đè evidence. Container chạy uid 1000, root filesystem read-only, network none, 2 CPU/1 GiB, pids limit 128, tmpfs riêng cho cache và ca disk-full 64 KiB. Giới hạn 1 GiB là profile thử được nêu tường minh, khác baseline SCRUM-53 512 MiB, **không là budget đã được PM duyệt**. Runner timeout 30 phút, không cấp tài nguyên production.

Chọn riêng ca bằng `-Cases 'baseline,dynamic,readiness,late-keyframe'`; marker có `sync60`, `sync300`, `sync900`. `-DebugGst` ghi log decoder tổng hợp riêng trong output. Host manifest ghi commit, SHA-256 helper, image ID, thời gian UTC và limits. Inventory ghi UID, versions/plugin và filesystem/cgroup. Thiếu plugin/disk/permission phải lỗi trước capture.

## Số đo và điều kiện review

MP4 H.264/AAC 1280×720/15 fps, cấu hình video 2.000 kbit/s và audio 128.000 bit/s; fallback nền đen/silence cho zero-input, camera xếp ổn định và MAIN share lớn. Queue hữu hạn theo buffer/byte/time; ghi high water, writer wait, input cut/ACK, EOS, thời lượng, remux/seek, peak disk gồm raw và final. Sampler 50 ms ghi RSS đồng thời toàn cây tiến trình, CPU/IO cộng dồn theo PID/starttime; process tồn tại ngắn hơn chu kỳ có thể không được thấy. I/O `/proc` bằng 0 trên mount Docker Desktop không chứng minh không có I/O vật lý.

Marker hình nháy và audio burst có cùng clock nguồn FFmpeg, qua hai Producer thật; phải đo offset đầu/giữa/cuối và drift. Độ phân giải video 66,7 ms/audio 10 ms, không lấy duration hoặc tone liên tục làm bằng chứng sync. Các guard duration/marker của harness là ngưỡng kiểm dữ liệu thử, chưa phải SLA sản phẩm. M3/M2/M4 review số đo và điều kiện mở triển khai; PM chốt timebox/estimate, không suy số giờ từ thời lượng clip hoặc giữ ngân sách WBS cũ.

PoC không chứng minh ghi 3 giờ, capacity, mạng/TURN/browser nguồn thật, group isolation qua entry thật, quota/storage private/READY/restart. Những ca đó cần consumer/gate tương ứng và evidence riêng.

## Kiểm phát/tua artifact tổng hợp

Sau lượt đo, chạy `node scripts/recording-poc-playback.mjs C:\Temp\colearnia-scrum122\full-01`, mở `http://127.0.0.1:5922`. Chọn clip đã đo, Mở clip → Phát → Tua gần cuối; bảng trạng thái ghi decoded frames, kích thước, duration và seeked/error. Server chỉ bind loopback và chỉ phục vụ các clip tổng hợp được whitelist trong results.json; không dùng nó làm API xem video có ACL hoặc phục vụ bản ghi người dùng. Âm thanh player được muted, PCM/sync được kiểm riêng bằng FFmpeg.

## Evidence khi teardown lỗi

Mỗi closer writer/fixture/sampler và mỗi file cleanup được gọi độc lập. `error` giữ lỗi ca thử ban đầu; `cleanupErrors` ghi thêm lỗi teardown và làm status failed. Main vẫn ghi results.json trước exit 1. `writerStopped` xác nhận pipeline NULL (null nếu đọc state lỗi), khác `writerClosed` xác nhận toàn bộ close. `fixtureStopped` kiểm process đã thoát, kèm `fixtureExitCode`; `samplerStopped` kiểm thread đã dừng. `partialOutput.raw/final` ghi state absent/retained/removed/unknown và số byte quan sát. Writer chưa xác nhận dừng thì giữ partial với lý do rõ, không công bố final; lỗi xóa raw không bỏ qua kiểm/xóa final. Đây vẫn là evidence PoC, không thay receipt bền hoặc cold cleanup của M2.

Khởi tạo ca nằm trong cùng try/finally. Fixture và Capture có owner rỗng trước open; Resources được giữ trước start thread. initializationStage cho biết bước lỗi, cờ Created cho biết owner đã tạo; Stopped=null khi không có tài nguyên để kiểm. Handshake lỗi phải thu process group và reap/đóng pipes trước ghi kết quả; lỗi cleanup giữ riêng. Thư mục ca có sẵn không được cleanup vì không thuộc lượt thử.
