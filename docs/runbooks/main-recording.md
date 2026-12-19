# Recorder MAIN runtime — SCRUM-123

[Bằng chứng local và các ca chưa nghiệm thu](../test-evidence/2026-12-08-scrum-123-main-recorder.md).

Runtime dùng registry cuộc gọi hiện có, PlainTransport loopback và pipeline GStreamer của SCRUM-122. M2 là writer/finalizer duy nhất. Không mount RTP fixture vào image ứng dụng. UI ghi/xem lại thuộc SCRUM-124.

## Admission và cấu hình

Mặc định tắt: để trống `RECORDING_RUNTIME_CONFIG_JSON`. Thiếu Linux/helper/plugin, index, private scratch hoặc finalizer/R2 admission thì START trả `DEPENDENCY_UNAVAILABLE`; system status có trường `recording` disabled/disconnected/connected. Feature chưa cấu hình không làm hỏng cuộc gọi.

Image server chứa Python GI, GStreamer base/good/bad/ugly/libav và FFmpeg; helper `/app/recording/recording-helper.py`. Một app process/mediasoup worker/recording slot; không triển khai app replica thứ hai trên cùng scratch.

### Lưới camera bật/tắt

Recorder nhận roster MAIN đã kiểm quyền dưới cùng Workspace gate với source snapshot:
chỉ `participantId`, `displayName` (tối đa 64 ký tự Unicode) và `callGeneration`.
Không truyền auth/native object hoặc URL avatar. Ô tắt camera dùng tên/chữ cái đại diện;
camera bật ghép vào đúng participant/generation, tên giữ ở thanh dưới ô. Không share
thì dùng lưới; share thì dùng vùng lớn cùng cột ô người tham gia. Người vào nhóm riêng,
mất kết nối hoặc bị thu quyền không thuộc roster MAIN. Đọc authority không thành công
thì xóa cả nguồn và roster đang giữ, không suy từ snapshot cũ.

Helper IPC thêm lệnh `participants`, chỉ gửi khi roster thay đổi; tối đa 64 người,
không cắt bớt roster khi quá budget. Metadata không mở thêm capture/audio graph.
Lệnh muộn sau cut không mở lại hình; helper/roster thuộc đúng recording attempt.
Pipeline cần **textoverlay/Pango và font DejaVu**: image server/test/PoC đã thêm
`gstreamer1.0-x` và `fonts-dejavu-core`. Phải build image mới; chỉ copy file Python
vào image cũ thiếu plugin sẽ không đủ. Preflight từ chối khi thiếu textoverlay.

Sân khấu recorder theo giao diện sáng `meeting-v3.css`: nền `#f6f8fc`, các ô pastel,
avatar tròn với chữ cái hai từ cuối, nhãn tên nhỏ ở góc dưới, viền/bo góc và khoảng
cách giữa ô. Không share dùng lưới (5 người xếp 2+3); share giữ tỉ lệ nội dung cùng
cột camera bên phải. Camera center-crop phủ ô, tên được vẽ sau composition nên vẫn
hiện trên video. `recording_stage.py` dùng Cairo/Pango; image cần `python3-cairo`,
`python3-gi-cairo`, `gir1.2-pango-1.0`, plugin `cairooverlay` và `aspectratiocrop`.
Preflight từ chối nếu thiếu dependency. Không dựng DOM, không ghi toolbar/chat,
không thêm nguồn nhóm riêng. Đây là sân khấu chung trên server: không có `(Bạn)`,
không theo theme/pin/viewport cá nhân; không vẽ badge host/mic nếu chưa có metadata
được server kiểm quyền. Video cũ không được render lại.

Test palette/Unicode/geometry và capture lifecycle trên Linux:

```sh
python3 -m unittest discover -s scripts -p 'test_recording*.py'
```

Kiểm native opt-in sau build server, trong image test Linux có dependency trên:

```sh
node scripts/test-recording-grid.native.mjs
```

Mặc định dùng temp do test sở hữu và dọn sau kiểm. Muốn giữ video/ảnh synthetic,
đặt `COLEARNIA_RECORDING_GRID_OUTPUT` tới thư mục evidence mới; không ghi đè tệp
đã tồn tại. Native proof gồm MP4 decode/pixel, camera off/on, generation cũ,
share/grid, roster rời MAIN và cut/drain. Không thay nghiệm thu browser/R2/TURN
hoặc chứng minh 25/50 người/soak 3 giờ.

| Biến server-only                    | Điều kiện                                                                                                 |
| ----------------------------------- | --------------------------------------------------------------------------------------------------------- |
| `RECORDING_SCRATCH_ROOT`            | Đường tuyệt đối, mode 0700, riêng với upload scratch, volume bền; Compose mount `/app/storage/recordings` |
| `RECORDING_FFPROBE_PATH`            | `/usr/bin/ffprobe`, dùng bởi finalizer M2                                                                 |
| `RECORDING_RUNTIME_CONFIG_JSON`     | JSON bên dưới; trống là tắt, không chứa secret                                                            |
| Cấu hình upload/R2 hiện hành của M2 | Finalizer thật cần preflight riêng; operator cấp credential qua môi trường, không đưa vào evidence        |

Ví dụ **profile kiểm tích hợp**, chưa là quota/capacity sản phẩm:

```json
{
  "pythonPath": "/usr/bin/python3",
  "helperPath": "/app/recording/recording-helper.py",
  "processBytes": 4000000000,
  "reservedBytes": 3500000000,
  "maxChunkBytes": 1048576,
  "sourceLimit": 16,
  "leaseMs": 10860000,
  "queryMs": 4000
}
```

Giữ trước `reservedBytes` (tối đa 5 GB theo finalizer), `processBytes >= reservedBytes`; thiếu disk/budget không mở capture. Write tuần tự, chunk 64 KiB–1 MiB. Source limit cấu hình 1–64, queue mỗi nhánh tối đa 8 MiB/60 buffer/2 giây. Một native attach đang chạy; IPC tối đa 64 request và 64 KiB/packet. Command tối đa 4 in flight, một/socket. Capture tối đa 3 giờ từ decoded fallback đầu tiên; không reset khi đổi host. Lease tối thiểu 3 giờ + startup/drain allowance. Vượt budget dừng recording, không cắt quyền cuộc gọi.

Operator đối chiếu disk/CPU/memory/container limit và tải chat/media trước khi mở trên build tích hợp. Số đo PoC không chứng minh 25/50 người hoặc soak 3 giờ. Compose giữ named volume `recording-scratch`; không xóa volume/thay root khi PROCESSING/cleanupPending. Root khác cần mount/ownership tương ứng, không dùng filesystem tạm của container.

## Index và preflight

Không tự migrate dữ liệu người dùng. Xuất manifest để M2/M4/operator review và áp dụng sau backup:

```powershell
pnpm --filter @colearnia/contracts build
pnpm --filter @colearnia/server exec tsx scripts/recording-preflight.ts --print-indexes
```

Nguồn: `recordingIndexes` và `recordingFinalizationIndex`. Delta: `recordings.ix_recording_session_history` (sessionId/epoch/createdAt), `recordings.ix_recording_recovery` (state/_id). Giữ unique START/session/file và pending finalization M2. CLI không tạo index/sửa dữ liệu. Khi operator cấp cấu hình, chạy CLI trong Linux có code/dev tools. CLI chỉ kiểm helper/index/disk, không xác nhận R2; kiểm recording admission trên app thật sau startup. Image production dùng cùng checks khi khởi tạo recorder.

Thêm `files.uq_recording_process_slot`: unique purpose RECORDING khi temporary.deletedAt là null. Ràng buộc slot qua cả commit trễ/restart và giữ tới cleanup, không chỉ dựa một biến JS. Operator phải đối soát backlog trước tạo unique index; không xóa bản ghi/byte người dùng để ép index thành công.

## Control và bàn giao SCRUM-124

Socket.IO `recording.command`; contracts `recordingCommandSchema`/`recordingCommandAckSchema`. Gửi requestId UUID ổn định, sessionId/epoch/callGeneration/expectedPolicyRevision, action START/STOP/CANCEL/STATUS. STOP/CANCEL cần recordingId/attemptId/generation. Không truyền artifactRef/native object/credential.

PR #221 thêm action `RESOLVE_START` yêu cầu `startRequestId` gốc, dùng envelope host/policy hiện hành. Kết quả completed mang `state: START_RESOLVED`, session/epoch/startRequestId, outcome FOUND/FENCED/PENDING và recording public (chỉ FOUND có giá trị). Đây là đối soát/fence operation cũ, không replay START bằng revision mới và không grant capture. Read-back majority theo actor server; kiểm lại authority cùng gate trước khi fence. Không FENCED khi request/claim còn chạy hoặc DB chưa xác nhận. Client chỉ nhận kết quả đúng key/context và đọc STATUS mới trước mở điều khiển. Marker có budget và teardown theo [runbook UI](recording-ui.md).

SCRUM-124 bổ sung `data.serverTime` ISO UTC vào ACK sau kiểm ACL/ownership; field optional để client mới vẫn đọc được server cũ. UI dùng mốc này với đồng hồ monotonic để hiển thị thời gian còn lại, không dùng đồng hồ UI để gửi Stop hoặc tự ghi đoạn mới. Chi tiết [control/player và kiểm chứng SCRUM-124](recording-ui.md). Triển khai cặp web/server cùng build; chưa có mẫu clock thì UI chỉ hiện deadline tuyệt đối và ghi rõ thời gian còn lại chưa đồng bộ.

START/STOP/CANCEL kiểm current host trong gate hiện hành. Mất ACK dùng STATUS hoặc retry cùng actor/requestId; không tạo requestId thay thế. STATUS chỉ participant có context/ACL hiện hành, ACK không giao sau revoke. Đổi/hoàn host giữ attempt; starter cũ rời không dừng. Host help không kéo recorder sang nhóm. Chỉ producer MAIN/PUBLISHING hợp lệ đi vào recorder, độc lập audience của host.

Commit reservation chưa rõ trả ACK `status: pending`, result `state: START_UNCERTAIN` cùng startRequestId/sessionId/epoch, chưa gán recordingId giả. Runtime giữ slot, không mở writer/helper và chỉ đọc lại đúng khóa đã nhận bằng majority read. Khi xác nhận reservation chưa có writer, input được xác nhận chưa mở và attempt hội tụ FAILED/cleanup; không tự bắt đầu capture từ ACK muộn. Chưa xác nhận được thì tiếp tục pending, không mint attempt thay thế hoặc báo đã nhả quota. Operator đối soát offline nếu kết quả vẫn không xác định.

STOP đóng native input giữ/pending, xác nhận helper cut (hoặc process chết) trước ACK. SESSION_ENDED giữ permissionRevoked=false tới cut; EOS/writer/transfer không giữ gate end-call. Stop STARTING hủy helper; ready muộn không mở lại. CANCEL được nhận trong drain trước handoff; sau handoff trả CONFLICT, không xóa output có commit chưa rõ. `inputStoppedAt` giữ mốc cut, tách writer close/READY.

MP4 streaming: `mp4mux fragment-duration=1000 streamable=true` → fd 3 → writer M2 tuần tự. Đây là delta từ filesink seekable của PoC; cần kiểm media/seek trên build tích hợp. EOS không là READY: chỉ M2 kiểm byte/media/private R2 rồi commit receipt. Slot giữ cả khi READY/FAILED mà temp chưa dọn. DB lỗi giữ identity và đọc lại cùng attempt, không mở writer mới hoặc xóa artifact chưa phân giải.

Writer claim mất ACK trước khi mở file: runtime lưu `recordingArtifact.temporary.writerClaimId` UUID nội bộ trong cùng transaction claim, gắn với recording/attempt/generation/artifact. Process giữ bằng chứng riêng rằng invocation đã kết thúc mà chưa nhận FD, hoặc `file.close()` đã thành công. Chỉ bằng chứng đó và CAS đúng claim mới được ghi `closedAt` để retry discard/cleanup và trả quota. Không đặt `closedAt` theo timeout; claim khác hoặc writer còn sống vẫn BUSY. Lỗi ghi xác nhận đóng giữ proof cho lần retry sau. Field là optional, không đổi public schema/index và không migrate dữ liệu; claim cũ thiếu ID không được suy là an toàn, tiếp tục theo cold recovery sau khi xác nhận process đã dừng.

Capture-ready mang mốc frame thực của helper, được kiểm lại ở Node/M2. Helper tự chặn RTP/decoded/fallback qua monotonic deadline, kể cả Node đang chờ DB hoặc event loop trễ; timer Node không reset hạn. Stop cắt native input và gate helper, giữ buffer đã nhận để EOS drain ngoài gate; thu từng source vẫn xóa branch/cache của source đó.

Nếu capture-ready đã commit nhưng mất ACK, stop đọc lại đúng recordingId/attemptId/generation và revision không lùi; STARTING/RECORDING được CAS lại bằng revision đã xác nhận (tối đa hai lần trong một lượt đối soát). Không ép revision hoặc nhả slot khi chưa xác định được kết quả.

Lỗi poll Workspace/DB tạm thời thu toàn bộ native export và branch/cache đang giữ, chỉ còn fallback đen/im lặng. Retry tối đa ba lượt lỗi liên tiếp; snapshot mới hợp lệ mới được nối lại nguồn và reset bộ đếm, giữ nguyên attempt/writer/deadline. Hết retry hoặc xác nhận session/quyền đã kết thúc thì stop và drain phần đã ghi hợp lệ, không discard chỉ vì một lượt đọc nguồn lỗi. Lỗi helper/writer/native thực và CANCEL vẫn đi theo nhánh abort/cleanup. Snapshot lỗi đến sau khi stop đã thắng không được hủy output đang drain.

Helper dùng Linux PDEATHSIG và kiểm parent PID. Sau cold bootstrap, provider chỉ fail capture cũ khi session đúng epoch đã ENDED; không resume capture hoặc coi MP4 dở là READY. PROCESSING vẫn finalize. CAPTURE_FAILED giữ DELETE_PENDING/closedAt/ref/quota để M2 sweep idempotent. Recovery giới hạn 32/cold pass; thiếu proof thì admission đóng, đối soát offline.

## Kiểm chứng và giới hạn

- `pnpm check`, `pnpm media:smoke`; Mongo test riêng theo `COLEARNIA_DB_TEST_PORT`.
- `scripts/test-recording-helper.native.mjs`: Linux image PoC, server dist mount `/server`, scripts `/spikes`, fixture Node `/opt/fixture/dynamic.mjs`. RTP tổng hợp + writer thật, không là browser/ACL/R2 evidence.
- `main-recording.integration.ts`: opt-in `COLEARNIA_RECORDING_NATIVE_TEST=1`, Linux có helper `/repo/scripts`, GStreamer/FFprobe/Mongo replica. Entry/auth/Socket.IO/writer/helper thật; finalizer admission được giả, không chứng minh R2.
- Nghiệm thu bổ sung có SHA/image thật: hai browser nghe/xem MAIN, đổi camera/share, help/transfer/restore, stop STARTING/end/deadline, slow writer/helper/storage lỗi/mất ACK, private source không lọt; R2 read-back/seek; tải hỗn hợp/3 giờ theo gate. Ghi ca chưa chạy, che cookie/credential/resume ticket.
