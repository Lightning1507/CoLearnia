# SCRUM-122 — PoC recording MAIN động

Task S2-M3-06 / RECORD-01, thực hiện trên nhánh `feat/scrum-122-dynamic-main-recording-poc`, nền `17792bbffe51b70bf1751382d2132c82c80fc52d`. Working tree chưa commit/deploy. Ngày bàn giao theo Asia/Bangkok: 01/12/2026; manifest giữ thời gian UTC thực chạy và SHA-256 helper để không gán số đo cho một commit chưa tồn tại.

## Phạm vi và đầu vào đã đối soát

Tái sử dụng hướng PlainTransport/RTP descriptor của SCRUM-49 và trình tự writer/remux/verify của SCRUM-50/51. Giữ nguyên các spike cũ làm baseline. [SCRUM-53](2026-11-19-scrum-53-recording-poc-report.md) chỉ ra mốc Stop đọc từ muxer bị trễ khi writer chậm, còn thiếu nguồn động, profile MP4 và sync có marker. Task này thử đúng các delta đó; không viết lại báo cáo Sprint 1 hoặc thêm tính năng Record vào web.

Nguồn nghiệp vụ: [recording](../product/recording.md), [sink M2](../contracts/recording-sink.md), [interface PoC và consumer](../contracts/recording-dynamic-poc.md). MAIN fixture là catalog nguồn tổng hợp; private bị từ chối trước mở transport. Không dùng cookie/identity giả để truy cập phiên thật, không ghi dữ liệu người dùng, không thay policy/host-election/ACL.

## Runtime và tái lập

- Docker Linux x86_64, Debian bookworm, Node 26.13.1, mediasoup 3.32.2, Python 3.11.2, GStreamer/plugin 1.22.0, FFmpeg 5.1.9-0+deb12u1. Image ID và hashes trong manifest của từng lượt.
- Profile output chính: MP4 H.264/AAC, 1280×720, 15 fps, video cấu hình 2.000 kbit/s, AAC 128.000 bit/s. Encoder ultrafast/zerolatency, key interval 15, encoder/decoder video một thread; compositor tối đa hai thread. Bitrate cấu hình không phải bằng chứng mọi clip đã tải đầy bitrate.
- Mỗi ca một worker/router. Các publisher FFmpeg tổng hợp cũng là con của fixture; số CPU/RAM toàn cây bao gồm cả chúng và bước remux/verify, chưa phải footprint recorder riêng trong app đang chạy.
- Container uid 1000, root read-only, network none, 2 CPU, 1 GiB RAM, pids limit 128; cache tmpfs riêng. Khác baseline SCRUM-53 512 MiB, không tự coi 1 GiB là budget sản phẩm được duyệt. Input screen 320×240, camera 160×120; chưa là tải nhiều camera 720p thật.
- Output bind từ Windows qua filesystem `v9fs`, block size 4.096 byte. Preflight chỉ kiểm còn ít nhất 256 MiB free; đây không phải reservation/quota của M2. Ca ENOSPC dùng tmpfs riêng 64 KiB. `/proc` IO counters trên mount này bằng 0; không suy thành disk I/O bằng 0, chưa đo IOPS disk staging thật.

```powershell
.\scripts\run-recording-dynamic-poc.ps1 -Build -OutputRoot C:\Temp\colearnia-scrum122 -RunName full-01 -Cases 'zero,baseline,slow4,slow12,slow40,dynamic,readiness,late-keyframe,cancel,disk-full,drain-timeout,sync60,sync300,sync900'
```

Mỗi RunName phải mới. Runner giữ artifact tổng hợp để đối chiếu, không xóa output cũ. `--network none` vẫn cho RTP/RTCP loopback nội bộ. Timeout toàn lượt 30 phút, mỗi queue hữu hạn 60 buffer/8 MiB/2 giây; queue có thể vượt ngưỡng byte bởi một buffer đang được đưa vào, không phải hard cap đúng 8 MiB. Trên profile hiện tại một buffer raw trước encoder có thể khoảng 7,37 MB; phải tính cả phần vượt một buffer khi chọn RAM budget.

## Cách đo

- Input gate và snapshot số buffer cuối được chốt dưới cùng lock; source owner đóng Consumer/transport/Producer trước ACK input-stopped. EOS/drain chạy sau ACK và có deadline riêng. Không đọc muxer position làm mốc Stop.
- Mốc input cut lấy clock running-time pipeline; duration đọc từ MP4 sau EOS, writer NULL, remux, fsync. FFmpeg kiểm decode khi seek ở đầu và 300 ms trước cuối.
- Sampler 50 ms: RSS đồng thời cả cây, CPU/IO cộng dồn theo PID/starttime, peak bytes raw+final và queue buffers/bytes/time. Process ngắn hơn chu kỳ có thể bị bỏ qua; CPU toàn cây không phải chỉ encoder. Không đưa các số này thành capacity/SLA.
- Marker trắng/đen và burst 1 kHz có cùng timeline nguồn trong một FFmpeg, qua hai Producer/RTP stream thật. Decode ba cửa sổ 6 giây đầu/giữa/cuối, ghép rising edges; loại pulse bị cắt tại biên seek. Độ phân giải video 66,7 ms, audio 10 ms. Offset/drift là số đo cần M2/M4 review; guard của harness chưa là ngưỡng chấp nhận sản phẩm.
- Nguồn động được kiểm bằng pixel vùng share (đỏ → xanh), nền đen sau bỏ hết hình và PCM silence sau thu mic. Không chỉ dựa vào ACK hay số buffer.

## Các ca thử

| Ca                         | Kiểm chứng                                                                                      |
| -------------------------- | ----------------------------------------------------------------------------------------------- |
| zero                       | Nền đen/silence vẫn encode, Stop và EOS không treo khi không có input                           |
| baseline / slow4 / slow12  | Cùng nguồn cố định, writer chèn trễ theo buffer; đo ACK input độc lập drain                     |
| slow40                     | Writer thực sự backlog, queue đạt high water; so ACK input với thời gian EOS                    |
| dynamic                    | Camera/mic vào, thêm share/camera khác, đổi share, thu camera/mic, bỏ hết nguồn, camera vào lại |
| readiness                  | Không có RTP không được ready; timeout rồi remove và mở thế hệ mới                              |
| late-keyframe              | Bỏ 400 ms RTP ban đầu, chỉ ready khi keyframe/frame giải mã thực sự về                          |
| cancel                     | Input đã dừng, đóng writer không EOS, xóa byte dở, không có final                               |
| disk-full                  | ENOSPC thật trên tmpfs 64 KiB, đóng writer/fixture rồi dọn byte dở                              |
| drain-timeout              | ACK input đã thành công, EOS quá hạn riêng; không công bố artifact, writer được đóng            |
| sync60 / sync300 / sync900 | Clip thật 1/5/15 phút; marker đầu/giữa/cuối, duration, decode/seek, tài nguyên                  |

`privateFixtureDenied`, `staleGenerationDenied` và `lateStartRejected` chỉ chứng minh fence của fixture: nguồn private không có export, lệnh thế hệ cũ không thu source mới, Stop không bị mở lại bởi start đến muộn. Chưa chứng minh ACL/context của entry thật.

## Lượt chạy và số đo

Các lượt `try-*` dùng để chẩn đoán: ban đầu cần nối pad RTP động rõ ràng thay vì chọn nhầm ghost pad; auto threads của decoder gặp lỗi khi thêm camera, cấu hình decoder một thread chạy được trong cùng giới hạn; marker seek window cần bỏ pulse bị cắt biên. Không tăng readiness deadline hoặc bỏ camera để làm xanh. Các lỗi trước sửa được giữ trong output thử.

`final-01` là profile chẩn đoán 1,2 Mbit/s/96 kbit/s; đã có clip 1 và 5 phút nhưng lượt 15 phút bị chủ động ngắt để chạy lại profile đúng docs. Không dùng số của lượt này để kết luận profile 2 Mbit/s/128 kbit/s. Lượt `final-02` hoàn tất exit 0: 14/14 ca có kết quả đúng kỳ vọng (11 clip measured, cancel và hai lỗi chủ động). [Số đo đầy đủ](2026-12-01-scrum-122-recording-poc/results.json), [manifest SHA/image](2026-12-01-scrum-122-recording-poc/host.json), [inventory/plugin](2026-12-01-scrum-122-recording-poc/inventory.json). Không có credential hoặc media người dùng trong các file này.

| Ca            | ACK input (ms) | EOS sau cut (ms) | Duration lệch cut (ms) | RSS cây peak (MiB) | Disk raw+final peak (MiB) | CPU cây (s) |
| ------------- | -------------: | ---------------: | ---------------------: | -----------------: | ------------------------: | ----------: |
| zero          |           1.47 |            14.31 |                  82.56 |              276.8 |                      0.03 |        1.75 |
| baseline      |          12.23 |            27.75 |                  54.06 |              426.1 |                      0.23 |        2.64 |
| slow4         |          15.84 |           101.36 |                  66.05 |              463.5 |                      0.23 |        2.70 |
| slow12        |          17.76 |           246.63 |                  58.45 |              464.9 |                      0.24 |        2.80 |
| slow40        |          13.76 |          5885.94 |                  30.90 |              477.0 |                      0.24 |        2.97 |
| dynamic       |          11.01 |            28.04 |                  63.84 |              558.4 |                      1.95 |        5.68 |
| readiness     |          15.94 |            40.51 |                 100.44 |              362.2 |                      0.08 |        1.80 |
| late-keyframe |          16.67 |            32.34 |                  62.95 |              366.1 |                      1.14 |        1.79 |
| sync60        |          14.82 |            38.32 |                  86.27 |              429.4 |                      2.07 |       24.63 |
| sync300       |          26.28 |            45.27 |                  79.86 |              448.8 |                     10.22 |      112.54 |
| sync900       |          28.13 |            47.25 |                  87.97 |              452.8 |                     30.43 |      329.31 |

Writer slow40 đạt 60 buffer trong write/audio queue; video queue peak 14.745.600 byte do vượt một buffer raw. ACK input 13,76 ms trong khi drain mất 5.885,94 ms. Thử drain-timeout vẫn ghi inputStopped=true/eos=false và xóa partial; cancel/ENOSPC cũng không có final. Native publisher báo Immediate exit requested khi nhận lệnh dừng có chủ đích; đây là stderr teardown RTP, không phải kết quả capture thất bại.

| Clip    | Duration (s) | Offset đầu/giữa/cuối (ms) | Drift cuối−đầu (ms) | Max absolute offset (ms) |
| ------- | -----------: | ------------------------- | ------------------: | -----------------------: |
| sync60  |       60.334 | 93.33 / 123.33 / 96.67    |                3.33 |                   123.33 |
| sync300 |      300.334 | 36.67 / 66.67 / 30.00     |               -6.67 |                    66.67 |
| sync900 |      900.334 | 26.67 / 56.67 / 30.00     |                3.33 |                    56.67 |

Clip 15 phút: peak RSS toàn cây 452,8 MiB, CPU cộng dồn 329,31 s trong 902,56 s wall (~36,5% một CPU), disk raw+final 30,43 MiB, 77 PID/thread peak. Đây là nguồn marker tổng hợp ít chuyển động, không suy ra quota/bitrate storage hoặc budget camera thật. Chênh drift vài ms dưới độ phân giải video 66,7 ms; không kết luận sync chính xác đến ms. Offset lớn nhất của ba clip khoảng 123,3 ms cần M2/M4 chốt chấp nhận hoặc điều chỉnh tại consumer, không tự coi là đạt SLA.

## Checks

- Cài `pnpm install --frozen-lockfile` trong checkout sạch cùng nền/patch; không purge `node_modules` đang có ở workspace chính.
- `pnpm check`: exit 0, harness 54 đạt/1 skip, 100 test files/1.301 test đạt, format/lint/typecheck/build đạt ở lượt kiểm cuối đã gồm helper playback. Cảnh báo chunk web >500 kB vẫn có, không sửa cổng để bỏ cảnh báo.
- `pnpm --filter @colearnia/contracts build` rồi `pnpm media:smoke`: exit 0, worker/Router Opus/VP8 thật. Lượt smoke trước build thiếu dist đã lỗi; sau build mới ghi đạt. Smoke không thay marker/RTP/browser.
- 10 regression Linux trong `scripts/test_recording_dynamic.py`: signed offset, thiếu audio, pulse cắt biên, non-MAIN/late source, owner không ACK, teardown idempotent, thiếu plugin/disk; exit 0. Không gọi mock admission là ACL thật.
- Preflight thiếu plugin chạy thật bằng cách để plugin path trống: exit 1 với `Missing plugin: rtpbin`, chưa mở fixture/capture. Có log riêng, không fake ready.
- `git diff --check` đã đạt; tài liệu/JSON số đo được kiểm format lại sau khi cập nhật.

## Điều kiện bàn giao và điểm còn mở

| Điều kiện                                  | Kết luận kỹ thuật / bên cần xác nhận                                                                                                             |
| ------------------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------ |
| Input cut độc lập muxer                    | Có phép đo native với writer chậm và timeout drain riêng; M3/M4 review mốc ACK, M2 review writer/finalize                                        |
| Nguồn động, zero-input, readiness/keyframe | Có ca native/pixel/PCM, cần M3/M4 đối chiếu consumer/session/epoch/recording generation thật trong task triển khai                               |
| MP4/profile/sync                           | Chỉ kết luận theo clip đã đo; M2/M4 chốt ngưỡng offset/drift/duration và cách xem/tua phù hợp                                                    |
| Queue/CPU/RAM/disk                         | Có high water trên profile Docker nêu trên; chưa chốt budget sản phẩm hoặc capacity, chưa có disk staging/tải app kết hợp                        |
| Sink/READY                                 | Chỉ artifact local seekable và remux/verify; M2 còn reservation/quota, receipt bền, private storage/transaction READY, restart/deny khi transfer |
| Runtime image                              | PoC image build/chạy được; image app hiện hành chưa chứa GStreamer/FFmpeg/helper và chưa có recorder admission/preflight mount thật              |
| Quyền MAIN / đổi host / end-call           | Contract hiện hành giữ hiệu lực; PoC không đổi policy, không giả đây là integration qua entry thật                                               |
| Estimate / timebox / mở implementation     | PM và M3/M2/M4 chưa xác nhận, không tự gán 0h hoặc lấy 72h cũ làm ngân sách đã duyệt                                                             |

Chưa tuyên bố S2-M2-09/S2-M3-07 được mở gate chỉ từ script xanh. M3/M2/M4 cần xác nhận từng điều kiện với số đo; PM xác nhận phạm vi/công sức. Không nghiệm thu FR-15 hoặc Done trước review/checks/merge/bàn giao. Các ca chưa chạy gồm ghi 3 giờ, camera/mic/browser nguồn thật, nhiều nguồn audio/headroom, tải cuộc gọi/share/chat/nhóm/TURN đồng thời, scope/host/revoke qua app, storage private/READY và crash/restart bền.

## Kiểm browser artifact

Player local chỉ phục vụ MP4 tổng hợp qua HTTP/Range loopback, không phải API M2. In-app browser trên Windows đã mở/phát clip sync60 và sync300, nhận hình 1280×720, decodedFrames >0 và error=null. Sau nút Tua gần cuối: sync60 currentTime=60.033998 trên duration=60.333333, decodedFrames=65; sync300 currentTime=300.034647 trên duration=300.333333, decodedFrames=71. Audio player muted; PCM/marker đo riêng bằng FFmpeg. Clip sync900 đã phát/tua: duration=900.333333, currentTime=900.033755 gần cuối, decodedFrames=62, 1280×720, error=null. Kiểm bằng player riêng với synthetic MP4, chưa phải luồng xem recording trong app.

## Review follow-up — teardown lỗi

Reviewer tái hiện tại f4bb40c: `capture.close()` ném lỗi trong finally làm bỏ qua fixture/sampler và không ghi được results.json. Bản sửa trên nền a12d28a tách từng closer và từng file cleanup; giữ `error` gốc, thêm `cleanupErrors`, luôn trả kết quả ca thử để main ghi rồi thoát nonzero; không mở pipeline tiếp sau status failed. `writerStopped` lấy từ trạng thái pipeline NULL, `writerClosed` chỉ true khi toàn bộ close hoàn tất; `fixtureStopped`/exit code và `samplerStopped` được đối chiếu riêng. Không đặt writerStopped=true vô điều kiện.

Nếu chưa xác nhận writer NULL thì giữ raw với lý do writer-stop-unconfirmed; không xóa byte có thể vẫn đang được ghi, không nhận là artifact hoàn tất. Khi writer đã NULL thì lỗi/hủy dọn raw/final độc lập; lỗi xóa một file vẫn ghi evidence file còn lại. Cleanup lỗi làm status failed kể cả ca trước đó dự kiến thành công/expected-error.

- 17 regression Linux đạt, gồm 7 ca mới: writer close lỗi cùng lỗi gốc, writer NULL nhưng close chưa xong, fixture close lỗi, sampler lỗi, chỉ close lỗi, persistence results.json trước exit 1, lỗi unlink partial. [Stub evidence](2026-12-01-scrum-122-recording-poc/writer-close-stub.json) là fault injection bằng stub, không phải tái hiện native GStreamer không đạt NULL.
- Stub writer không đạt NULL: status=failed, lỗi gốc giữ nguyên; writerClosed=false/writerStopped=false, fixtureStopped=true/samplerStopped=true; raw được giữ, final không có. Regression main xác nhận JSON được ghi trước nonzero exit.
- [Lượt native teardown-02](2026-12-01-scrum-122-recording-poc/teardown-results.json), [manifest/hash/image](2026-12-01-scrum-122-recording-poc/teardown-host.json): 11 ca ngắn đúng kỳ vọng, writerClosed/writerStopped/fixtureStopped/samplerStopped đều true, cleanupErrors rỗng.
- Cancel, ENOSPC và drain-timeout native đều partialRemoved=true, raw state=removed, final state=absent. Drain-timeout vẫn giữ inputStopped=true/eos=false và lỗi Drain deadline ban đầu. File measured giữ raw/final có chủ đích để đối chiếu.
- Không chạy lại ba clip sync 1/5/15 phút sau bản sửa teardown; số đo cũ vẫn gắn với manifest final-02, không gán cho helper mới.
- Dependency: fetch origin/main tại 5cec142; package web và lockfile của a12d28a trùng bản vá trên main. Chưa merge main hoặc push; CI remote sau SHA mới cần chạy lại. Audit đã đạt theo cấu hình hiện hành ở lượt trước, giữ ngoại lệ cũ có sẵn.
- Check follow-up: pnpm check exit 0 (100 test files / 1.301 tests), media:smoke exit 0, git diff --check đạt. Lượt check trước bị ngắt/mất phiên và lỗi ownership của checkout không được tính pass; lượt cuối chạy đầy đủ, chỉ tin cậy đúng thư mục checkout cho Git trong môi trường tiến trình, không sửa cấu hình global hoặc cổng CI.

## Review follow-up — khởi tạo dở dang

Tại 77acd4b, Fixture/Capture/Resources được dựng trước try; Capture constructor hoặc handshake sau Popen lỗi có thể bỏ qua cleanup và results.json. Bản sửa đặt toàn bộ khởi tạo/preflight của ca vào try. Fixture/Capture dùng hai bước: tạo owner rỗng rồi open; sampler được giữ trước start thread. Vì vậy lỗi giữa open vẫn có owner để đóng. Trước ready hợp lệ, Fixture.close không dùng command protocol chưa handshake; kill process group và wait/reap, đóng cả stdin/stdout bằng finally. Lỗi cleanup không thay lỗi handshake ban đầu.

Evidence thêm initializationStage và các cờ Created; tài nguyên chưa tạo có Stopped=null, không nhận là đã chạy/dừng. Preflight hoặc thư mục ca đã tồn tại vẫn trả kết quả failed; không sửa/xóa file của thư mục không do lượt hiện tại tạo. Main lưu results.json rồi exit 1, không khởi tạo ca kế tiếp.

- 26 regression Linux đạt (17 cũ + 9 khởi tạo): constructor writer lỗi sau fixture, writer open dở, sampler start lỗi, spawn lỗi, handshake timeout và cleanup lỗi, thư mục có sẵn. Hai ca dùng Node process thật: timeout handshake có ép deadline 50 ms và thông báo ready sai; đều xác nhận process đã thoát, pipes đóng. Các constructor/state injection còn lại là stub, không giả là native GStreamer failure.
- [Handshake evidence](2026-12-01-scrum-122-recording-poc/initialization-handshake.json): process thật bị thu/reap exit -9 sau timeout, fixtureStopped=true, writerCreated=false, raw/final absent. Timeout 50 ms chỉ là fault injection, deadline runtime vẫn 10 giây.
- [Lượt initialization-01](2026-12-01-scrum-122-recording-poc/initialization-results.json), [hash/image](2026-12-01-scrum-122-recording-poc/initialization-host.json): sáu ca measured; cancel gặp bind 127.0.0.1:42004 Address already in use và writer NULL chưa xác nhận. Kết quả failed đã lưu, lỗi bind gốc giữ nguyên cùng cleanupErrors writer; fixture/sampler dừng, raw retained với lý do writer-stop-unconfirmed, final absent; disk-full/drain-timeout chưa chạy ở lượt này do fail-fast. Đây là giới hạn phân bổ cổng loopback của harness, chưa kết luận đã sửa; không bỏ evidence lỗi hoặc tăng deadline.
- Ba clip sync 1/5/15 phút không chạy lại trong vòng sửa khởi tạo. Số đo trước giữ nguyên manifest gốc.
- [Lượt đối chiếu initialization-02](2026-12-01-scrum-122-recording-poc/initialization-retry-results.json), [manifest](2026-12-01-scrum-122-recording-poc/initialization-retry-host.json): cùng hash helper/giới hạn, 9 ca đúng kỳ vọng (6 measured, cancel và hai expected-error). Tất cả writer/fixture/sampler dừng xác nhận; lỗi/hủy raw removed, final absent, cleanupErrors rỗng. Lượt này không phủ nhận ca trùng cổng đã ghi ở initialization-01.
- Checks sau sửa khởi tạo: pnpm check exit 0, 103 test files / 1.324 tests; media:smoke exit 0; 26 regression Linux đạt; git diff --check đạt. Lượt check đầu dừng ở format hai JSON vừa thêm, đã format và chạy lại đầy đủ; không tính lượt đó là pass.
