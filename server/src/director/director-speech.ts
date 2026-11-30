/**
 * director/director-speech.ts
 * 流式文案收口：合并流式文本与工具 reply，处理更正流、approve 短语与兜底文案。
 */

import {
  mergeStreamedAndToolReply,
  sanitizeAssistantSpeech,
} from './context.js';

export function finalizeStreamSpeech<TIntent>(params: {
  capturedIntent: TIntent | null;
  fullRawText: string;
  streamedReplyText: string;
  rawToolReply: string;
  streamedOutputSource: 'text' | 'tool' | null;
  onTextChunk?: (chunk: string) => void;
}): string {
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
