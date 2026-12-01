/**
 * director/turn/speech.ts
 * 流式文案收口：合并流式文本与工具 reply，处理更正流、approve 短语与兜底文案。
 * 合并/净化规则只服务本模块，不对外导出。
 */

export interface FinalizeSpeechParams<TIntent = any> {
  capturedIntent: TIntent | null;
  fullRawText: string;
  streamedReplyText: string;
  rawToolReply: string;
  streamedOutputSource: 'text' | 'tool' | null;
  onTextChunk?: (chunk: string) => void;
}

interface MergeStreamedParams {
  streamedOutputSource: 'text' | 'tool' | null;
  fullRawText: string;
  streamedReplyText: string;
  toolReply: string;
}

interface MergeStreamedResult {
  finalText: string;
  appendChunk: string;
}

/**
 * 流式已吐出的文本与工具 reply 谁是真身：工具回执优先，其次是模型流式正文，
 * 两者互相包含时不重复追加，交叉出现时补差值。
 */
export function mergeStreamedAndToolReply(params: MergeStreamedParams): MergeStreamedResult {
  const raw = params.fullRawText.trim();
  const reply = (params.toolReply || params.streamedReplyText || '').trim();

  if (params.streamedOutputSource === 'tool') {
    const finalText = reply || raw;
    const streamed = params.streamedReplyText;
    const appendChunk =
      finalText && streamed && finalText.startsWith(streamed) && finalText.length > streamed.length
        ? finalText.slice(streamed.length)
        : '';
    return { finalText, appendChunk };
  }

  if (params.streamedOutputSource === 'text') {
    if (!reply || reply === raw || raw.includes(reply)) {
      return { finalText: raw, appendChunk: '' };
    }
    if (reply.startsWith(raw)) {
      return { finalText: reply, appendChunk: reply.slice(raw.length) };
    }
    const idx = reply.indexOf(raw);
    if (idx > 0) {
      return { finalText: reply, appendChunk: reply.slice(idx + raw.length) };
    }
    const separator = '\n\n';
    return { finalText: `${raw}${separator}${reply}`, appendChunk: `${separator}${reply}` };
  }

  const finalText = reply || raw;
  return { finalText, appendChunk: finalText };
}

/** 去掉模型漏出的系统旁注、更正标记与思考块，避免出现在创作者看到的对白里 */
function sanitizeAssistantSpeech(text: string): string {
  if (!text) return '';
  return text
    .replace(/\\r\\n/g, '\n')
    .replace(/\\n/g, '\n')
    .replace(/[（(]\s*注[：:]\s*未自动生成执行卡片[^\n）)]*[）)]/gi, '')
    .replace(/[（(]\s*注[：:]\s*缺少面向创作者说明[^\n）)]*[）)]/gi, '')
    .replace(/[（(]\s*注[：:]\s*已自动为您生成上述工序卡片[^\n）)]*[）)]/gi, '')
    .replace(/[（(]\s*系统提示[：:][^\n）)]*[）)]/gi, '')
    .replace(/<system_correction>[\s\S]*?<\/system_correction>/gi, '')
    .replace(/<thinking>[\s\S]*?<\/thinking>/gi, '')
    .trim();
}

export function finalizeStreamSpeech<TIntent>(params: FinalizeSpeechParams<TIntent>): string {
  const { capturedIntent, fullRawText, streamedReplyText, rawToolReply, streamedOutputSource, onTextChunk } = params;
  const merged = mergeStreamedAndToolReply({
    streamedOutputSource,
    fullRawText,
    streamedReplyText,
    toolReply: rawToolReply || String((capturedIntent as any)?.reply || ''),
  });
  let effectiveText = merged.finalText;

  if (
    (capturedIntent as any)?.action === 'chat_only' &&
    (capturedIntent as any)?.reply &&
    (capturedIntent as any).reply !== rawToolReply
  ) {
    (capturedIntent as any).replyOverride = true;
  }
  if ((capturedIntent as any)?.replyOverride) {
    effectiveText = String((capturedIntent as any).reply || '').trim();
    onTextChunk?.(`${fullRawText || streamedReplyText ? '\n\n更正：' : ''}${effectiveText}`);
  } else if (merged.appendChunk) {
    onTextChunk?.(merged.appendChunk);
  }

  if ((capturedIntent as any)?.action === 'approve') {
    effectiveText = effectiveText.trim();
  }

  if (!effectiveText && capturedIntent) {
    const intentObj = capturedIntent as any;
    const actTitle = intentObj.title || '制片工序';
    effectiveText =
      intentObj.action === 'approve'
        ? `**授权确认，开跑。**\n\n方案已锁定，我现在授权启动【${actTitle}】工序，正在调度物理引擎落盘。`
        : intentObj.description || `已为您出具【${actTitle}】方案，请创作者审阅。`;
  }

  return sanitizeAssistantSpeech(effectiveText);
}
