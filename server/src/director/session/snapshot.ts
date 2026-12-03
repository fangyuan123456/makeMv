/**
 * director/session/snapshot.ts
 * 轻量级轮次快照与一键回退（Undo to this point）。
 * 仅快照项目目录中的元数据 JSON（几十 KB），不拷贝图片/视频大文件。
 */

import fs from 'node:fs';
import path from 'node:path';
import { getProjectDir } from '../../project-store/artifact-fs.js';
import { ProjectStore } from '../../project-store/ProjectStore.js';
import { TaskStore } from '../../task-engine/task-store.js';
import { pauseActiveMasterPlanForProject } from '../plan/plan-orchestrator.js';
import { AgentSessionStore } from './session-store.js';

const MAX_SNAPSHOTS = 20;

const SNAPSHOT_REL_FILES = [
  'project.json',
  'outline.json',
  'outline.md',
  'screenplay.json',
  'screenplay.md',
  'reviews/screenplay.json',
  'scenes/entities.json',
  'storyboards.json',
  'film_spec.json',
  'storyboard_canvas.json',
  'prd.json',
  'prd.md',
  'freshness.json',
  'tasks.json',
  'chat/director.json',
] as const;

interface SnapshotManifest {
  messageId: string;
  createdAt: number;
  files: string[];
  trackedFiles?: string[];
}

function getSnapshotsRoot(projectId: string): string {
  return path.join(getProjectDir(projectId), '.snapshots');
}

function sanitizeId(id: string): string {
  return String(id || '').replace(/[^a-zA-Z0-9_-]/g, '_');
}

/** 在用户发出新消息前打一份轻量快照，绑定到该用户消息的 messageId */
export function captureTurnSnapshot(projectId: string, messageId: string): void {
  if (!projectId || !messageId) return;
  try {
    const projectDir = getProjectDir(projectId);
    const snapRoot = getSnapshotsRoot(projectId);
    const snapDir = path.join(snapRoot, sanitizeId(messageId));
    fs.mkdirSync(snapDir, { recursive: true });

    const copied: string[] = [];
    for (const rel of SNAPSHOT_REL_FILES) {
      const src = path.join(projectDir, rel);
      if (!fs.existsSync(src)) continue;
      const dst = path.join(snapDir, rel);
      fs.mkdirSync(path.dirname(dst), { recursive: true });
      fs.copyFileSync(src, dst);
      copied.push(rel);
    }

    const manifest: SnapshotManifest = {
      messageId,
      createdAt: Date.now(),
      files: copied,
      trackedFiles: [...SNAPSHOT_REL_FILES],
    };
    fs.writeFileSync(path.join(snapDir, 'manifest.json'), JSON.stringify(manifest, null, 2), 'utf-8');

    // 自动淘汰最旧的快照，保持磁盘整洁
    const entries = fs
      .readdirSync(snapRoot, { withFileTypes: true })
      .filter((e) => e.isDirectory())
      .map((e) => {
        const dirPath = path.join(snapRoot, e.name);
        return { name: e.name, dirPath, mtime: fs.statSync(dirPath).mtimeMs };
      })
      .sort((a, b) => b.mtime - a.mtime);

    for (const old of entries.slice(MAX_SNAPSHOTS)) {
      fs.rmSync(old.dirPath, { recursive: true, force: true });
    }
  } catch (err) {
    console.warn(`[TurnSnapshot] 保存快照失败 (${projectId}/${messageId}):`, err);
  }
}

/** 撤回到指定用户消息之前（还原元数据 JSON + 清理 Mastra Memory 对应 thread） */
export async function restoreTurnSnapshot(
  projectId: string,
  sessionId: string,
  messageId: string
): Promise<{ restoredSnapshot: boolean; messageCount: number }> {
  // 1. 先停掉当前项目可能仍在运行的联合计划
  pauseActiveMasterPlanForProject(projectId, sessionId);

  const projectDir = getProjectDir(projectId);
  const snapDir = path.join(getSnapshotsRoot(projectId), sanitizeId(messageId));
  const manifestPath = path.join(snapDir, 'manifest.json');

  let restoredSnapshot = false;
  if (fs.existsSync(manifestPath)) {
    const manifest = JSON.parse(fs.readFileSync(manifestPath, 'utf-8')) as SnapshotManifest;
    const presentSet = new Set(manifest.files || []);
    // 兼容旧版快照：仅删除当时 manifest.trackedFiles 明确追踪过但不存在的文件，绝不误删新增追踪项
    const trackedList = Array.isArray(manifest.trackedFiles) ? manifest.trackedFiles : manifest.files || [];
    for (const rel of trackedList) {
      const target = path.join(projectDir, rel);
      if (presentSet.has(rel)) {
        const src = path.join(snapDir, rel);
        if (fs.existsSync(src)) {
          fs.mkdirSync(path.dirname(target), { recursive: true });
          fs.copyFileSync(src, target);
        }
      } else if (fs.existsSync(target)) {
        try {
          fs.unlinkSync(target);
        } catch {}
      }
    }
    restoredSnapshot = true;
  } else {
    // 兼容无快照的历史消息：直接截断对话到该消息之前
    const session = new AgentSessionStore(projectId, sessionId);
    const msgs = session.getMessages();
    const idx = msgs.findIndex((m) => m.id === messageId);
    if (idx >= 0) {
      const kept = msgs.slice(0, idx);
      const prev = kept[kept.length - 1];
      if (prev?.proposal) prev.proposalResolved = false;
      const chatFile = path.join(projectDir, 'chat', `${sessionId}.json`);
      fs.writeFileSync(chatFile, JSON.stringify(kept, null, 2), 'utf-8');
    }
  }

  // 2. 清空 ProjectStore 与 TaskStore 内存缓存，确保后续读取全部从还原后的磁盘 JSON 重新水合
  // 对话记忆直接投影自 chat/director.json，还原磁盘即 100% 同步模型记忆
  const store = ProjectStore.getInstance() as any;
  if (store?.cache instanceof Map) {
    store.cache.delete(projectId);
  }
  TaskStore.getInstance().invalidateProjectCache(projectId);

  const session = new AgentSessionStore(projectId, sessionId);
  return { restoredSnapshot, messageCount: session.getMessages().length };
}
