/**
 * server/src/api/routes/chat.route.ts
 * 导演 Agent 对话路由。
 *
 * 保持现有 HTTP/SSE 契约，委托 director 执行对话与任务派发。
 */

import fs from 'node:fs';
import path from 'node:path';
import { Router } from 'express';
import { DirectorAgent } from '../../director/director.js';
import { AgentSessionStore } from '../../director/session/session-store.js';
import { restoreTurnSnapshot } from '../../director/session/snapshot.js';
import { dispatchApprovedIntent } from '../../director/plan/plan-orchestrator.js';
import { recoverPendingSummaries } from '../../director/session/summary-runner.js';
import { recoverPendingCheckpoints } from '../../director/plan/checkpoint-runner.js';
import type { ChatImageAttachment } from '../../director/types.js';
import { ProjectStore } from '../../project-store/ProjectStore.js';
import { normalizeAtMentionsToBraces } from '../../utils/entity-mention.js';
import { MediaResolver } from '../../media/MediaResolver.js';
import { sendSuccess, sendError } from '../helpers.js';

export const chatRouter = Router();

const MAX_CHAT_UPLOAD_BYTES = 12 * 1024 * 1024;
const ALLOWED_CHAT_IMAGE_EXT: Record<string, string> = {
  'image/png': '.png',
  'image/jpeg': '.jpg',
  'image/jpg': '.jpg',
  'image/webp': '.webp',
  'image/gif': '.gif',
};

/**
 * 0. 聊天区图片上传落盘
 * POST /api/chat/uploads
 * Body: { projectId: string, dataUrl: string, filename?: string }
 */
chatRouter.post('/uploads', (req, res) => {
  try {
    const { projectId, dataUrl, filename } = req.body || {};
    if (!projectId || typeof projectId !== 'string') {
      return sendError(res, 400, '缺少有效参数: projectId');
    }
    if (!dataUrl || typeof dataUrl !== 'string') {
      return sendError(res, 400, '缺少有效参数: dataUrl');
    }

    const matches = dataUrl.match(/^data:(image\/[a-zA-Z0-9+.-]+);base64,(.+)$/);
    if (!matches || matches.length !== 3) {
      return sendError(res, 400, '图片格式无效，请上传 PNG/JPG/WebP 图片');
    }
    const mimeType = matches[1].toLowerCase();
    const ext = ALLOWED_CHAT_IMAGE_EXT[mimeType];
    if (!ext) {
      return sendError(res, 400, `暂不支持的图片类型: ${mimeType}`);
    }

    const buffer = Buffer.from(matches[2], 'base64');
    if (buffer.length === 0 || buffer.length > MAX_CHAT_UPLOAD_BYTES) {
      return sendError(res, 400, '图片大小必须在 1B ~ 12MB 之间');
    }

    const store = ProjectStore.getInstance();
    const chatDir = path.join(store.getProjectDir(projectId), 'assets', 'chat');
    fs.mkdirSync(chatDir, { recursive: true });

    const safeFilename = `chat_${Date.now()}_${Math.random().toString(36).slice(2, 6)}${ext}`;
    fs.writeFileSync(path.join(chatDir, safeFilename), buffer);

    const mediaUrl = MediaResolver.toMediaUrl(projectId, 'assets/chat', safeFilename);
    sendSuccess(
      res,
      {
        url: mediaUrl,
        name: typeof filename === 'string' && filename.trim() ? filename.trim() : safeFilename,
      },
      '聊天图片上传成功'
    );
  } catch (err: any) {
    sendError(res, 500, err?.message || '上传聊天图片失败');
  }
});

/**
 * 1. 查询指定会话全部历史对白
 * GET /api/chat/sessions/:sessionId?projectId=...
 */
chatRouter.get('/sessions/:sessionId', (req, res) => {
  const { sessionId } = req.params;
  const { projectId } = req.query;

  if (!projectId || typeof projectId !== 'string') {
    return sendError(res, 400, '缺少有效参数: projectId (字符串)');
  }

  try {
    recoverPendingSummaries(projectId, sessionId);
    recoverPendingCheckpoints(projectId, sessionId);
    const messages = new AgentSessionStore(projectId, sessionId).getMessages();
    sendSuccess(res, messages, '获取会话历史成功');
  } catch (err: any) {
    sendError(res, 500, err?.message || '获取会话历史失败');
  }
});

chatRouter.post('/sessions/:sessionId/proposals/:proposalId/approve', async (req, res) => {
  const { projectId } = req.body || {};
  if (!projectId || typeof projectId !== 'string') {
    return sendError(res, 400, '缺少有效参数: projectId');
  }
  try {
    const store = new AgentSessionStore(projectId, req.params.sessionId);
    const targetMsg = store.getMessages().find((m) => m.id === req.params.proposalId);
    const session = new DirectorAgent({
      projectId,
      sessionId: req.params.sessionId,
      clipId: targetMsg?.clipId,
    });
    const result = session.approveProposal(req.params.proposalId);
    await dispatchApprovedIntent(session, result);
    sendSuccess(res, result, '提案已批准');
  } catch (err: any) {
    sendError(res, 409, err?.message || '批准提案失败');
  }
});

async function streamSessionHandler(req: any, res: any, targetSessionId: string) {
  const { projectId, message, focus, attachments } = req.body || {};

  if (!projectId || typeof projectId !== 'string') {
    return sendError(res, 400, '缺少有效参数: projectId (字符串)');
  }

  const validAttachments: ChatImageAttachment[] = Array.isArray(attachments)
    ? attachments
        .filter((item: any) => item && typeof item.url === 'string' && item.url.trim().length > 0)
        .slice(0, 4)
        .map((item: any) => ({
          url: item.url.trim(),
          ...(typeof item.name === 'string' && item.name.trim() ? { name: item.name.trim() } : {}),
        }))
    : [];

  const cleanMessage = typeof message === 'string' ? message.trim() : '';
  if (!cleanMessage && validAttachments.length === 0) {
    return sendError(res, 400, '缺少有效消息文本或图片附件');
  }
  const rawEffectiveMessage = cleanMessage || '请查看我发送的图片，结合当前制片阶段给出你的专业观察与建议。';
  const effectiveMessage = normalizeAtMentionsToBraces(
    rawEffectiveMessage,
    ProjectStore.getInstance().getArtifact<any>(projectId, 'lookdev_entities')
  );

  // 设置 SSE 响应头
  res.setHeader('Content-Type', 'text/event-stream; charset=utf-8');
  res.setHeader('Cache-Control', 'no-cache, no-transform');
  res.setHeader('Connection', 'keep-alive');
  res.flushHeaders?.();

  const abortController = new AbortController();
  let completed = false;
  res.on('close', () => {
    if (!completed && !res.writableEnded) {
      abortController.abort();
    }
  });

  const emitSseEvent = (payload: Record<string, any>) => {
    if (abortController.signal.aborted || res.writableEnded) return;
    res.write(`data: ${JSON.stringify(payload)}\n\n`);
    res.flush?.();
  };

  try {
    const validFocus = focus && typeof focus === 'object' && typeof focus.location === 'string' ? focus : undefined;
    const finalResult = await DirectorAgent.dispatchStream({
      projectId,
      sessionId: targetSessionId,
      message: effectiveMessage,
      attachments: validAttachments.length > 0 ? validAttachments : undefined,
      focus: validFocus,
      abortSignal: abortController.signal,
      onTextChunk: (chunk) => emitSseEvent({ type: 'text', chunk }),
    });

    if (abortController.signal.aborted || res.writableEnded) return;
    completed = true;
    emitSseEvent({
      type: 'done',
      cleanText: finalResult.cleanText,
      intent: finalResult.intent,
      messageId: finalResult.messageId,
      ...(finalResult.clipId ? { clipId: finalResult.clipId } : {}),
      task: finalResult.task,
      dispatchError: finalResult.dispatchError,
    });
    res.end();
  } catch (err: any) {
    if (abortController.signal.aborted || err?.name === 'AbortError') return;
    console.error(`[AgentRoute Error: ${targetSessionId}]:`, err);
    if (!res.headersSent) {
      sendError(res, 500, err?.message || '流式服务启动失败');
    } else if (!res.writableEnded) {
      completed = true;
      res.write(`data: ${JSON.stringify({ type: 'error', error: err?.message || '流式服务启动失败' })}\n\n`);
      res.end();
    }
  }
}

/**
 * 4. 驱动指定会话的单跳直出流式推演
 * POST /api/chat/sessions/:sessionId/stream
 * Body: { projectId: string, message: string }
 */
chatRouter.post('/sessions/:sessionId/stream', async (req, res) => {
  await streamSessionHandler(req, res, req.params.sessionId);
});

/**
 * 5. 一键撤回到指定用户消息之前（Undo to this point）
 * POST /api/chat/sessions/:sessionId/undo
 * Body: { projectId: string, messageId: string }
 */
chatRouter.post('/sessions/:sessionId/undo', async (req, res) => {
  try {
    const { projectId, messageId } = req.body || {};
    if (!projectId || typeof projectId !== 'string') {
      return sendError(res, 400, '缺少有效参数: projectId');
    }
    if (!messageId || typeof messageId !== 'string') {
      return sendError(res, 400, '缺少有效参数: messageId');
    }
    const result = await restoreTurnSnapshot(projectId, req.params.sessionId, messageId);
    sendSuccess(res, result);
  } catch (err: any) {
    sendError(res, 500, err?.message || '撤回失败');
  }
});
