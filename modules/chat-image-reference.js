// ============================================================
// 聊天垫图生图（Chat Image Reference）
//
// 目的：用户在聊天里发一张图片之后，角色可以拿【这张图】当垫图（参考图）
//       去调生图接口 —— 和宠物每天垫图生新衣服走的是同一条路：
//       POST {baseUrl}/images/edits，multipart，image[] 字段带参考图。
//
// ⚠️ 为什么单独一个模块（不塞进 pet-image.js / openai-compatible-image-settings.js）：
//   · 宠物那边的 callEdits() 是宠物专用的：强制 background=transparent、
//     强制 output_format=png、参考图【裁成正方形】。
//     聊天垫图不能裁方（用户要保留自己照片的构图），也不要透明底。
//   · 生图通道的配置存在 localStorage 的 openaiCompatImage* 三个 key 里，
//     宠物那边（modules/pet-image.js）也是直接读这三个 key —— 这里保持一致，
//     不去改 openai-compatible-image-settings.js（少动一个文件少一份风险）。
//
// 对外接口：
//   window.ChatImageReference.isConfigured()                  → 垫图通道配好了没
//   window.ChatImageReference.instruction(scope)              → 写给模型的能力说明
//   window.ChatImageReference.findLatestUserImage(chatId, ms) → 最近那张用户发的图
//   window.ChatImageReference.lastUserMessageIsImage(ms)      → 用户最后一条是不是图
//   window.ChatImageReference.generate(prompt, imageUrl)      → 用这张图当垫图生成
// ============================================================

(function () {
  const STORAGE_KEYS = {
    baseUrl: 'openaiCompatImageBaseUrl',
    apiKey: 'openaiCompatImageApiKey',
    model: 'openaiCompatImageModel',
    aspectRatio: 'openaiCompatImageAspectRatio'
  };

  /** 参考图最长边上限 —— 太大请求慢，中转站也可能拒 */
  const MAX_REFERENCE_EDGE = 1024;
  /** 往前找用户图片时看多少条消息 */
  const LOOKBACK_MESSAGES = 120;

  // ============================================================
  // 通道配置
  // ============================================================

  function getChannel() {
    let baseUrl = '', apiKey = '', model = '', aspectRatio = '1:1';
    try {
      baseUrl = (localStorage.getItem(STORAGE_KEYS.baseUrl) || '').trim().replace(/\/+$/, '');
      apiKey = (localStorage.getItem(STORAGE_KEYS.apiKey) || '').trim();
      model = (localStorage.getItem(STORAGE_KEYS.model) || '').trim();
      aspectRatio = (localStorage.getItem(STORAGE_KEYS.aspectRatio) || '1:1').trim() || '1:1';
    } catch (e) { /* localStorage 不可用就当没配 */ }
    return { baseUrl, apiKey, model, aspectRatio };
  }

  function isConfigured() {
    const c = getChannel();
    return !!(c.baseUrl && c.apiKey && c.model);
  }

  function getTargetSize(aspectRatio) {
    // 复用生图设置模块的尺寸换算（跟 /images/generations 一致）
    if (typeof window.getOpenAICompatibleImageSize === 'function') {
      try { return window.getOpenAICompatibleImageSize(aspectRatio); } catch (e) { /* 落到默认 */ }
    }
    return '1024x1024';
  }

  // ============================================================
  // 找图
  // ============================================================

  /** 这条消息是不是「用户发的一张图片」 */
  function isUserImageMessage(msg) {
    return !!msg && msg.role === 'user'
      && Array.isArray(msg.content)
      && msg.content[0]?.type === 'image_url'
      && !!msg.content[0]?.image_url?.url;
  }

  function getImageUrl(msg) {
    return isUserImageMessage(msg) ? String(msg.content[0].image_url.url) : '';
  }

  /** 倒着找最后一条用户发的图片 */
  function findUserImageIn(messages) {
    if (!Array.isArray(messages)) return null;
    for (let i = messages.length - 1; i >= 0; i--) {
      if (isUserImageMessage(messages[i])) return messages[i];
    }
    return null;
  }

  /**
   * 找聊天里最近一张用户发的图片
   * @param {string} chatId
   * @param {Array}  [messages] 已经拿到的一段消息（优先用，省一次查询）
   */
  async function findLatestUserImage(chatId, messages) {
    const fromGiven = findUserImageIn(messages);
    if (fromGiven) return fromGiven;

    const chat = window.state?.chats?.[chatId];
    const fromMemory = findUserImageIn(chat?.history);
    if (fromMemory) return fromMemory;

    if (window.messageStore?.getRecentMessages) {
      try {
        const rows = await window.messageStore.getRecentMessages(chatId, LOOKBACK_MESSAGES);
        const hit = findUserImageIn(rows);
        if (hit) return hit;
      } catch (e) {
        console.warn('[垫图] 读历史消息失败:', e);
      }
    }
    return null;
  }

  /**
   * 用户【最后一条】消息是不是就是图片
   * —— 用于「刚发完图就生图」时自动垫图（用户最后一条不是图就别乱垫）
   */
  function lastUserMessageIsImage(messages) {
    if (!Array.isArray(messages)) return false;
    for (let i = messages.length - 1; i >= 0; i--) {
      const msg = messages[i];
      if (msg.role !== 'user') continue;
      return isUserImageMessage(msg);
    }
    return false;
  }

  // ============================================================
  // 图片 → Blob
  // ============================================================

  function dataUrlToBlob(dataUrl) {
    const comma = String(dataUrl).indexOf(',');
    if (comma < 0) return null;
    const meta = String(dataUrl).slice(0, comma);
    const mimeMatch = meta.match(/data:([^;,]+)/i);
    const mime = mimeMatch ? mimeMatch[1] : 'image/png';
    const payload = String(dataUrl).slice(comma + 1);
    try {
      if (/;base64/i.test(meta)) {
        const bin = atob(payload);
        const arr = new Uint8Array(bin.length);
        for (let i = 0; i < bin.length; i++) arr[i] = bin.charCodeAt(i);
        return new Blob([arr], { type: mime });
      }
      return new Blob([decodeURIComponent(payload)], { type: mime });
    } catch (e) {
      return null;
    }
  }

  function loadImageElement(src) {
    return new Promise((resolve, reject) => {
      const img = new Image();
      img.onload = () => resolve(img);
      img.onerror = () => reject(new Error('参考图解码失败'));
      img.src = src;
    });
  }

  function canvasToBlob(canvas, type) {
    return new Promise(resolve => {
      try {
        canvas.toBlob(blob => resolve(blob), type);
      } catch (e) {
        resolve(null);   // 画布被污染（跨域图片）时会抛
      }
    });
  }

  /**
   * 参考图预处理
   *   · 超过 MAX_REFERENCE_EDGE 的才缩 —— 缩完转 PNG
   *   · 本来就不大的【原样发】：JPEG 转成 PNG 体积会翻好几倍,
   *     小图没必要为了"统一格式"把请求撑大
   *   · 缩不了（跨域图片画布被污染）→ 原样发
   */
  async function prepareReference(src, rawBlob) {
    try {
      const img = await loadImageElement(src);
      const w = img.naturalWidth || img.width || 0;
      const h = img.naturalHeight || img.height || 0;
      if (!w || !h) return rawBlob;
      if (w <= MAX_REFERENCE_EDGE && h <= MAX_REFERENCE_EDGE) return rawBlob;

      const scale = MAX_REFERENCE_EDGE / Math.max(w, h);
      const cw = Math.max(1, Math.round(w * scale));
      const ch = Math.max(1, Math.round(h * scale));
      const canvas = document.createElement('canvas');
      canvas.width = cw;
      canvas.height = ch;
      const ctx = canvas.getContext('2d');
      if (!ctx) return rawBlob;
      ctx.imageSmoothingEnabled = true;
      ctx.imageSmoothingQuality = 'high';
      ctx.drawImage(img, 0, 0, cw, ch);
      const blob = await canvasToBlob(canvas, 'image/png');
      if (!blob || !blob.size) return rawBlob;
      return blob;
    } catch (e) {
      return rawBlob;
    }
  }

  function filenameForType(type) {
    const t = String(type || '').toLowerCase();
    if (t.includes('jpeg') || t.includes('jpg')) return 'reference.jpg';
    if (t.includes('webp')) return 'reference.webp';
    if (t.includes('gif')) return 'reference.gif';
    if (t.includes('svg')) return 'reference.svg';
    return 'reference.png';
  }

  /**
   * 任意图片地址 → 能直接塞进 multipart 的 Blob
   *  · data: URL —— 直接解字节（最常见，聊天里发的图就是这种）
   *  · http URL  —— fetch 下来
   *  · 太大的才缩（见 prepareReference），缩不了就原样发
   */
  async function toReferenceBlob(imageUrl) {
    const url = String(imageUrl || '').trim();
    if (!url) throw new Error('没有参考图');

    let rawBlob = null;
    let src = url;
    if (/^data:/i.test(src)) {
      rawBlob = dataUrlToBlob(src);
    } else {
      const res = await fetch(src);
      if (!res.ok) throw new Error('参考图下载失败 HTTP ' + res.status);
      rawBlob = await res.blob();
    }
    if (!rawBlob || !rawBlob.size) throw new Error('参考图是空的');

    return await prepareReference(src, rawBlob);
  }

  // ============================================================
  // 调生图接口
  // ============================================================

  /**
   * 用这张图当垫图生成新图
   * @param {string} prompt   英文提示词
   * @param {string} imageUrl 参考图地址（data: URL 或 http URL）
   * @returns {{imageUrl:string, fullPrompt:string, prompt:string, model:string, provider:string, usedReference:boolean}}
   */
  async function generate(prompt, imageUrl) {
    const finalPrompt = String(prompt || '').trim();
    if (!finalPrompt) throw new Error('垫图生图失败：prompt 不能为空。');

    const c = getChannel();
    if (!c.baseUrl) throw new Error('垫图生图失败：请先在「设置 → 生图」里填写生图 API 地址。');
    if (!c.apiKey) throw new Error('垫图生图失败：请先在「设置 → 生图」里填写生图 API Key。');
    if (!c.model) throw new Error('垫图生图失败：请先在「设置 → 生图」里填写生图模型名。');

    const referenceBlob = await toReferenceBlob(imageUrl);

    const form = new FormData();
    form.append('model', c.model);
    form.append('prompt', finalPrompt);
    form.append('size', getTargetSize(c.aspectRatio));
    form.append('n', '1');
    form.append('output_format', 'png');
    form.append('image[]', referenceBlob, filenameForType(referenceBlob.type));

    let res;
    try {
      res = await fetch(c.baseUrl + '/images/edits', {
        method: 'POST',
        headers: { 'Authorization': 'Bearer ' + c.apiKey },
        body: form
      });
    } catch (e) {
      throw new Error('垫图请求没能发出去（多半是跨域被拦了）：' + (e.message || e));
    }

    if (!res.ok) {
      const text = await res.text().catch(() => '');
      throw new Error('垫图生图报错 HTTP ' + res.status + (text ? ': ' + text.slice(0, 300) : ''));
    }

    const data = await res.json();
    const first = data && Array.isArray(data.data) ? data.data[0] : null;
    if (!first) throw new Error('垫图生图返回里没有 data[0]');

    let outUrl = '';
    if (typeof first.b64_json === 'string' && first.b64_json.trim()) {
      outUrl = 'data:image/png;base64,' + first.b64_json.trim();
    } else if (typeof first.url === 'string' && first.url.trim()) {
      outUrl = first.url.trim();
    }
    if (!outUrl) throw new Error('垫图生图返回里既没有 b64_json 也没有 url');

    return {
      imageUrl: outUrl,
      fullPrompt: finalPrompt,
      prompt: finalPrompt,
      model: c.model,
      provider: 'openaiCompatible',
      usedReference: true
    };
  }

  // ============================================================
  // 给模型的能力说明
  // ============================================================

  /**
   * 追加到 systemPrompt 末尾的能力说明
   * ⚠️ 走代码追加而不是模板占位符 —— 用户如果自己改过提示词模板，
   *    模板里没有占位符，加在代码里才保证一定送到模型面前。
   */
  function instruction(scope = 'single') {
    if (!isConfigured()) return '';
    const nameField = scope === 'group' ? ', "name": "你的角色本名"' : '';
    return `
### 图片垫图（基于用户发来的那张图生图）
-   **基于用户发来的图片生图**: \`{"type": "reference_image"${nameField}, "prompt": "详细的英文描述词..."}\`
-   **【什么时候必须用它】** 用户发来了图片，并且要求你基于这张图做点什么 —— 换背景、换衣服、换画风、把照片变成插画、把画面往外扩、去掉某个东西、改成夜景…… 这时候必须用这条，应用会自动把用户发的那张图当垫图传给生图接口。
-   **【什么时候不要用】** 用户只是让你凭空画一张新的、根本没提他发的那张图 —— 用普通的图片分享指令，不要用垫图。
-   **【绝不能暴露】** 不要告诉用户"我用你的图当垫图生成了"这种技术细节，也不要说这是 AI 生成的图片。就当成是你自己画/拍的。
-   prompt 请用英文，并且写清楚【保留什么】和【改什么】——垫图生图时，模型默认会照抄参考图，你不说清楚它就只会微调。`;
  }

  window.ChatImageReference = {
    isConfigured,
    instruction,
    findLatestUserImage,
    lastUserMessageIsImage,
    getImageUrl,
    isUserImageMessage,
    toReferenceBlob,
    generate
  };
})();
