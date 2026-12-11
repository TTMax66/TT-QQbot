/**
 * 语音条的**统一写法**。
 *
 * 语音不是图片、也不是纯文字：模型看到「语音×1」并不知道里面说了什么，
 * 看到「[语音：你好]」又会以为是转述。群友发一条语音，模型该看到的是一句
 * **带来源标记的转写**：`[语音消息：你好]`——一眼就知道"这是语音里的内容，
 * 不是他打出来的字"，引用、回答、记进摘要时都不会把语气搞错。
 *
 * 这份逻辑放在主程序里、而不是文本转语音插件里，是因为它管的是**入站**语音：
 * 没装 tts、后台没配语音服务，群友发语音时一样要用。
 *
 * 约定（提示词、回顾、`qq_lookup`、存档搜索都走这里，别再各写一套）：
 * - 有平台转写 → `[语音消息：内容]`（多条时 `[语音消息×N：内容1 / 内容2]`）
 * - 没转写     → `[语音消息（没转写）]` / `[语音消息×N（都没转写）]`
 */

/** 只认 `kind`，不认 `contentType`：归一化那步已经把两者统一成 kind 了。 */
export function isVoice(att) {
  return String(att?.kind ?? '') === 'voice';
}

/** 附件里的平台转写（QQ 的 `asr_refer_text`，归一化时存成 `asrText`）。 */
export function voiceTextOf(att) {
  return String(att?.asrText ?? '').trim();
}

/**
 * 压成一行并截断。
 *
 * 语音转写可能是多行（带换行的朗读文本），放进提示词的单行消息里必须压平，
 * 否则会把后面的提示词段落挤出结构（和 `inlineText` 同一个理由）。
 */
export function flattenOneLine(text, max = 0) {
  const t = String(text ?? '')
    .replace(/\s+/g, ' ')
    .trim();
  if (!(Number(max) > 0) || t.length <= Number(max)) return t;
  return `${t.slice(0, Number(max))}…`;
}

/**
 * 一条语音的标记：`[语音消息：…]` / `[语音消息（没转写）]`。
 */
export function voiceLabelOf(att, { max = 80 } = {}) {
  const text = voiceTextOf(att);
  return text ? `[语音消息：${flattenOneLine(text, max)}]` : '[语音消息（没转写）]';
}

/**
 * 消息里**所有**语音合成的那个标记片段；没有语音就返回空串（调用方好判断）。
 *
 * 多条语音合并成一条中括号，别把一行消息撑成好几个 `[语音消息：…]`：
 * 回顾/查询里一屏能看几行是有限的。
 */
export function voiceMarkOf(atts, { max = 100 } = {}) {
  const list = (Array.isArray(atts) ? atts : []).filter(isVoice);
  if (!list.length) return '';
  const texts = list.map(voiceTextOf).filter(Boolean);
  const n = list.length > 1 ? `×${list.length}` : '';
  if (!texts.length) return `[语音消息${n}（没转写）]`;
  return `[语音消息${n}：${flattenOneLine(texts.join(' / '), max)}]`;
}

/**
 * 正文里是不是已经写了语音标记。
 *
 * 出站语音的存档正文就是 `[语音消息：…]`（见 `voiceRecordText`），
 * 展示层（回顾、`qq_lookup`）如果还按附件再补一个标记，同一句话会出现两遍。
 * 展示层先用它判断，命中就不再重复补。
 */
export function hasVoiceMark(text) {
  return /\[语音消息/.test(String(text ?? ''));
}

/**
 * 出站语音写进存档时的正文（`[语音消息：…]`）。
 *
 * 存档里的 `text` 是**展示文本**：网页、`qq_lookup`、摘要都直接读它，
 * 所以这里就把标记写好，后面不用再各拼一次；存档的 `attachments` 里还留
 * 一份 `asrText`，按语音内容搜索时用得上。
 */
export function voiceRecordText(text, { max = 120 } = {}) {
  const t = flattenOneLine(text, max);
  return t ? `[语音消息：${t}]` : '[语音消息]';
}

/** 一条 voice 附件的存档形态（出入站共用，字段和 `attachmentsOf` 对齐）。 */
export function voiceAttachment({ text = '', name = '', durationMs = 0, via = '' } = {}) {  /** @type {{kind:string,name:string,asrText:string,durationMs:number,via:string}} */
  const att = { kind: 'voice', name: String(name ?? ''), asrText: String(text ?? '') };
  if (Number(durationMs) > 0) att.durationMs = Number(durationMs);
  if (via) att.via = String(via);
  return att;
}
