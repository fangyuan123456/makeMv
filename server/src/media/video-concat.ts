/**
 * media/video-concat.ts
 * 基于内置 ffmpeg-static 将同一分幕下的多个镜头视频按顺序拼接为整幕成片。
 * 每次合成生成独立时间戳文件名（不覆盖旧版本），天然兼容快照撤回与单镜重做后的重新剪辑。
 */

import fs from 'node:fs';
import path from 'node:path';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import ffmpegPath from 'ffmpeg-static';
import { getProjectDir } from '../project-store/artifact-fs.js';
import { MediaResolver } from './MediaResolver.js';

const execFileAsync = promisify(execFile);

function resolveFfmpegBinary(): string {
  const binary =
    typeof ffmpegPath === 'string'
      ? ffmpegPath
      : (ffmpegPath as unknown as { default?: string })?.default || 'ffmpeg';
  return binary;
}

/**
 * 将指定分幕下已生成的镜头视频按顺序拼接成一条完整分幕成片。
 * 返回项目本地媒体路由 `/media/<projectId>/videos/<clipId>_merged_v<ts>.mp4`。
 */
export async function concatClipVideos(params: {
  projectId: string;
  clipId: string;
  videoUrls: string[];
}): Promise<string | null> {
  const { projectId, clipId, videoUrls } = params;
  const diskPaths: string[] = [];
  for (const url of videoUrls) {
    if (!url) continue;
    const resolved = MediaResolver.resolveDiskPath(url);
    if (resolved.isValid && resolved.diskPath && fs.existsSync(resolved.diskPath)) {
      diskPaths.push(resolved.diskPath);
    }
  }
  if (diskPaths.length === 0) return null;
  if (diskPaths.length === 1) return videoUrls[0];

  const projectDir = getProjectDir(projectId);
  const videosDir = path.join(projectDir, 'videos');
  fs.mkdirSync(videosDir, { recursive: true });

  const safeClip = clipId.replace(/[^a-zA-Z0-9_-]/g, '_');
  const filename = `${safeClip}_merged_v${Date.now()}.mp4`;
  const tempOutput = path.join(videosDir, `${filename}.tmp.mp4`);
  const finalOutput = path.join(videosDir, filename);
  const listFile = path.join(videosDir, `${safeClip}_concat_${Date.now()}.txt`);

  const ffmpeg = resolveFfmpegBinary();
  const listContent = diskPaths
    .map((p) => `file '${p.replace(/\\/g, '/').replace(/'/g, "'\\''")}'`)
    .join('\n');
  fs.writeFileSync(listFile, listContent, 'utf-8');

  try {
    // 优先极速无损拼接（同编码同参数，通常 < 1s）
    try {
      await execFileAsync(
        ffmpeg,
        ['-y', '-f', 'concat', '-safe', '0', '-i', listFile, '-c', 'copy', '-movflags', '+faststart', tempOutput],
        { timeout: 60_000 }
      );
    } catch {
      // 参数不一致时自动回退统一重编码（保证音画同步与浏览器兼容）
      await execFileAsync(
        ffmpeg,
        [
          '-y',
          '-f',
          'concat',
          '-safe',
          '0',
          '-i',
          listFile,
          '-c:v',
          'libx264',
          '-preset',
          'veryfast',
          '-crf',
          '20',
          '-pix_fmt',
          'yuv420p',
          '-c:a',
          'aac',
          '-b:a',
          '128k',
          '-movflags',
          '+faststart',
          tempOutput,
        ],
        { timeout: 120_000 }
      );
    }

    if (fs.existsSync(tempOutput) && fs.statSync(tempOutput).size > 0) {
      fs.renameSync(tempOutput, finalOutput);
      return MediaResolver.toMediaUrl(projectId, 'videos', filename);
    }
    return null;
  } catch (err: any) {
    console.warn(`[VideoConcat] 分幕 ${clipId} 自动合片失败:`, err?.message || err);
    return null;
  } finally {
    if (fs.existsSync(listFile)) {
      try { fs.unlinkSync(listFile); } catch {}
    }
    if (fs.existsSync(tempOutput)) {
      try { fs.unlinkSync(tempOutput); } catch {}
    }
  }
}
