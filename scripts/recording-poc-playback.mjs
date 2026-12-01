// Local-only playback/seek evidence for synthetic SCRUM-122 artifacts.
import { createServer } from 'node:http';
import { createReadStream, existsSync, readFileSync, statSync } from 'node:fs';
import { resolve, join } from 'node:path';

const root = resolve(process.argv[2] ?? '');
if (!process.argv[2] || !existsSync(join(root, 'results.json')))
  throw new Error('Provide the output run directory containing SCRUM-122 results.json');
const results = JSON.parse(readFileSync(join(root, 'results.json'), 'utf8'));
const allowed = ['dynamic', 'sync60', 'sync300', 'sync900'].filter((name) =>
  results.some((row) => row.case === name && row.status === 'measured'),
);
const html = `<!doctype html><html lang="vi"><meta charset="utf-8"><title>SCRUM-122 MP4 playback</title>
<style>body{font:16px system-ui;margin:24px}video{width:min(100%,960px);background:black}button,select{padding:10px;margin:6px}pre{white-space:pre-wrap}</style>
<h1>Kiểm MP4 tổng hợp SCRUM-122</h1><p>Chỉ kiểm artifact PoC; âm thanh player được tắt. PCM được kiểm riêng bằng FFmpeg.</p>
<label>Clip <select id="clip">${allowed.map((name) => `<option>${name}</option>`).join('')}</select></label>
<button id="load">Mở clip</button><button id="play">Phát</button><button id="seek">Tua gần cuối</button>
<video id="video" controls muted playsinline></video><pre id="state">Chưa mở clip</pre>
<script>
const video=document.getElementById('video');
let lastEvent='idle';
function report(event){lastEvent=event;document.getElementById('state').textContent=JSON.stringify({event,clip:document.getElementById('clip').value,currentTime:video.currentTime,duration:Number.isFinite(video.duration)?video.duration:null,width:video.videoWidth,height:video.videoHeight,decodedFrames:video.getVideoPlaybackQuality().totalVideoFrames,error:video.error?.code??null},null,2);}
document.getElementById('load').onclick=()=>{video.src='/media/'+document.getElementById('clip').value+'.mp4';video.load();};
document.getElementById('play').onclick=()=>video.play().then(()=>report('play')).catch(()=>report('play-failed'));
document.getElementById('seek').onclick=()=>{if(Number.isFinite(video.duration))video.currentTime=Math.max(0,video.duration-0.3);};
for(const event of ['loadedmetadata','loadeddata','playing','seeked','ended','error'])video.addEventListener(event,()=>report(event));
</script></html>`;
const server = createServer((request, response) => {
  response.setHeader('Cache-Control', 'no-store');
  if (request.url === '/') {
    response.setHeader('Content-Type', 'text/html; charset=utf-8');
    return response.end(html);
  }
  const name = allowed.find((candidate) => request.url === `/media/${candidate}.mp4`);
  if (!name) {
    response.writeHead(404).end();
    return;
  }
  const path = join(root, name, 'final.mp4');
  const size = statSync(path).size;
  const range = request.headers.range;
  const match = range && /^bytes=(\d+)-(\d*)$/.exec(range);
  const start = match ? Number(match[1]) : 0;
  const end = match?.[2] ? Math.min(size - 1, Number(match[2])) : size - 1;
  if (
    (range && !match) ||
    !Number.isSafeInteger(start) ||
    !Number.isSafeInteger(end) ||
    start > end ||
    start >= size
  ) {
    response.writeHead(416, { 'Content-Range': `bytes */${size}` }).end();
    return;
  }
  response.setHeader('Content-Type', 'video/mp4');
  response.setHeader('Accept-Ranges', 'bytes');
  response.setHeader('Content-Length', end - start + 1);
  if (range) response.writeHead(206, { 'Content-Range': `bytes ${start}-${end}/${size}` });
  const stream = createReadStream(path, { start, end });
  response.once('close', () => stream.destroy());
  stream.on('error', () => response.destroy());
  stream.pipe(response);
});
server.listen(5922, '127.0.0.1', () => console.log('Synthetic MP4 review: http://127.0.0.1:5922'));
