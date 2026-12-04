// On-demand audio/video streaming Quick Look preview (browser view only).
// Small media uses a Blob; larger files use the local Range stream.

const MEDIA_VIDEO_EXTS = new Set(['.mp4', '.m4v', '.webm', '.ogv', '.mov', '.mkv', '.avi', '.wmv', '.flv']);
const MEDIA_AUDIO_EXTS = new Set(['.mp3', '.wav', '.ogg', '.oga', '.flac', '.aac', '.m4a', '.opus', '.wma']);
const MEDIA_PLAYBACK_RATES = [0.75, 1, 1.25, 1.5, 2];

let activeMediaPreview = null;

function isMediaQuickLookItem(item) {
  if (!item || item.isDirectory || item.isBrokenLink) return false;
  const ext = getQuickLookItemExt(item);
  return MEDIA_VIDEO_EXTS.has(ext) || MEDIA_AUDIO_EXTS.has(ext);
}

function formatMediaDuration(seconds) {
  if (typeof seconds !== 'number' || !Number.isFinite(seconds) || seconds < 0) return '';
  const total = Math.round(seconds);
  const h = Math.floor(total / 3600);
  const m = Math.floor((total % 3600) / 60);
  const s = total % 60;
  const pad = (n) => String(n).padStart(2, '0');
  return h > 0 ? `${h}:${pad(m)}:${pad(s)}` : `${m}:${pad(s)}`;
}

function cleanupActiveMediaPreview() {
  if (!activeMediaPreview) return;
  const { node, objectUrl, token } = activeMediaPreview;
  activeMediaPreview = null;
  if (token) {
    try {
      rpc.callServerTool('revoke_media_stream', { token }, { priority: 'low' }).catch(() => {});
    } catch {
      // Ignore revoke errors during teardown.
    }
  }
  if (objectUrl) URL.revokeObjectURL(objectUrl);
  if (!node) return;
  try {
    if (typeof node.pause === 'function') node.pause();
  } catch {
    // Ignore pause failures on detached elements.
  }
  try {
    if (typeof node.removeAttribute === 'function') node.removeAttribute('src');
  } catch {
    // Ignore.
  }
  try {
    if (typeof node.load === 'function') node.load();
  } catch {
    // Ignore load failures on detached elements.
  }
}

function renderMediaQuickLook(media, item = null) {
  cleanupActiveMediaPreview();
  const kind = media && media.kind === 'audio' ? 'audio' : 'video';
  const meta = (media && media.meta) || {};
  setQuickLookHeader(meta.name || meta.path || '音视频预览', meta.ext || (kind === 'audio' ? '音频' : '视频'));

  const wrap = document.createElement('div');
  wrap.className = `ql-media-wrap ql-media-kind-${kind} ql-content-enter`;

  const stage = document.createElement('div');
  stage.className = 'ql-media-stage';

  const mediaNode = document.createElement(kind === 'audio' ? 'audio' : 'video');
  mediaNode.className = kind === 'audio' ? 'ql-media-audio' : 'ql-media-video';
  mediaNode.setAttribute('controls', '');
  mediaNode.setAttribute('preload', 'metadata');
  if (kind === 'video') mediaNode.setAttribute('playsinline', '');
  if (media && media.mime) mediaNode.setAttribute('data-mime', String(media.mime));
  stage.appendChild(mediaNode);
  wrap.appendChild(stage);

  const bar = document.createElement('div');
  bar.className = 'ql-media-controls';

  const rateGroup = document.createElement('div');
  rateGroup.className = 'ql-media-rates';
  rateGroup.setAttribute('role', 'group');
  rateGroup.setAttribute('aria-label', '播放速度');

  const rateIndicator = document.createElement('span');
  rateIndicator.className = 'ql-media-rate-indicator';
  rateIndicator.setAttribute('aria-hidden', 'true');
  rateGroup.appendChild(rateIndicator);

  const rateButtons = [];
  let activeRateBtn = null;
  const syncRateIndicator = (immediate = false) => {
    positionSlidingIndicator(rateGroup, rateIndicator, activeRateBtn, {
      mode: 'translate',
      immediate,
    });
  };
  for (const rate of MEDIA_PLAYBACK_RATES) {
    const btn = document.createElement('button');
    btn.type = 'button';
    btn.className = 'ql-media-rate';
    btn.dataset.rate = String(rate);
    btn.textContent = `${rate}x`;
    btn.setAttribute('aria-pressed', rate === 1 ? 'true' : 'false');
    if (rate === 1) {
      btn.classList.add('active');
      activeRateBtn = btn;
    }
    btn.addEventListener('click', () => {
      try {
        mediaNode.playbackRate = rate;
      } catch {
        // Ignore unsupported playbackRate writes.
      }
      for (const other of rateButtons) {
        other.classList.remove('active');
        other.setAttribute('aria-pressed', 'false');
      }
      btn.classList.add('active');
      btn.setAttribute('aria-pressed', 'true');
      activeRateBtn = btn;
      syncRateIndicator(false);
    });
    rateButtons.push(btn);
    rateGroup.appendChild(btn);
  }
  bar.appendChild(rateGroup);

  const info = document.createElement('span');
  info.className = 'ql-media-info';
  const baseInfoParts = [kind === 'video' ? '视频' : '音频'];
  if (media && media.mime) baseInfoParts.push(String(media.mime));
  info.textContent = baseInfoParts.join(' · ');
  bar.appendChild(info);
  wrap.appendChild(bar);

  const errorBanner = document.createElement('div');
  errorBanner.className = 'ql-media-error';
  errorBanner.style.display = 'none';
  errorBanner.setAttribute('role', 'status');
  wrap.appendChild(errorBanner);

  const refreshMetadata = () => {
    if (activeMediaPreview?.node !== mediaNode) return;
    const dynamicParts = [];
    if (kind === 'video' && mediaNode.videoWidth && mediaNode.videoHeight) {
      dynamicParts.push(`${mediaNode.videoWidth}×${mediaNode.videoHeight}`);
    }
    const dur = formatMediaDuration(mediaNode.duration);
    if (dur) dynamicParts.push(dur);
    info.textContent = [...baseInfoParts, ...dynamicParts].join(' · ');
    renderQuickLookMeta(meta, dynamicParts);
  };

  mediaNode.addEventListener('loadedmetadata', refreshMetadata);
  mediaNode.addEventListener('error', () => {
    if (activeMediaPreview?.node !== mediaNode) return;
    const code = mediaNode.error?.code;
    const detail = code === 2 ? '无法读取音视频数据。'
      : code === 3 ? '读取成功，但无法解码音视频。'
        : code === 4 && objectUrl ? '当前播放器不支持该媒体格式或编码。'
          : '播放器无法加载此媒体来源。';
    const msgSpan = document.createElement('span');
    msgSpan.textContent = detail;
    const openBtn = document.createElement('button');
    openBtn.type = 'button';
    openBtn.className = 'pill-btn';
    openBtn.textContent = '默认程序打开';
    openBtn.addEventListener('click', () => {
      const targetPath = item?.path || meta.path || state.quickLookItem?.path;
      if (targetPath) actions.openDefault(targetPath);
    });
    errorBanner.replaceChildren(msgSpan, openBtn);
    errorBanner.style.display = 'flex';
  });

  let objectUrl = null;
  if (typeof media.dataBase64 === 'string') {
    const bytes = Uint8Array.from(atob(media.dataBase64), (char) => char.charCodeAt(0));
    objectUrl = URL.createObjectURL(new Blob([bytes], { type: media.mime }));
  }
  activeMediaPreview = { node: mediaNode, objectUrl, token: media.token || null };
  el.qlBody.replaceChildren(wrap);
  consumeQuickLookDirEnter(wrap);
  scheduleRaf(() => syncRateIndicator(true));
  renderQuickLookMeta(meta);
  mediaNode.setAttribute('src', objectUrl || media.url);
}

function openMediaQuickLook(item, seq) {
  cleanupActiveMediaPreview();
  return runQuickLookToolCall(
    item,
    seq,
    'prepare_media_stream',
    { path: item.path, preferInline: true },
    {
      errorPrefix: '加载音视频预览失败',
      onStale: (res) => {
        const token = res?.structuredContent?.media?.token;
        if (token) rpc.callServerTool('revoke_media_stream', { token }, { priority: 'low' }).catch(() => {});
      },
      onSuccess: (res) => {
        const media = res?.structuredContent?.media;
        if (!media || (!media.url && typeof media.dataBase64 !== 'string')) {
          setEmptyMessage(el.qlBody, '无法准备音视频流式预览', 'ql-placeholder');
          consumeQuickLookDirEnter();
          return;
        }
        renderMediaQuickLook(media, item);
      },
    }
  );
}
