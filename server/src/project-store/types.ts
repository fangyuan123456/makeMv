/**
 * project-store/types.ts
 * 全局项目单一事实来源强类型契约 (Project Store Types SSOT)
 */

export interface ProjectMetadata {
  projectId: string;
  title: string;
  genre?: string;
  /** 项目级一等故事创意简报（落盘在 project.json，与执行范围及单轮提案解耦） */
  storyBrief?: string;
  createdAt: string;
  updatedAt: string;
  currentStage: 'gdd_planning' | 'text_game_authoring' | 'film_compiling' | 'completed';
}

export interface ProjectChatMessage {
  id: string;
  role: 'user' | 'assistant' | 'system';
  content: string;
  createdAt: string;
  status?: 'streaming' | 'done' | 'error';
  /** 本轮失败原因：单独存字段，不再拼进聊天正文 */
  errorMessage?: string;
  proposal?: Record<string, any>;
  proposalResolved?: boolean;
  taskRunId?: string;
  taskStage?: 'plan_gdd' | 'extract_visual_spec' | 'build_text_game' | 'compile_film';
  nextProposalResolved?: boolean;
}

export interface ProjectData {
  meta: ProjectMetadata;
  artifacts: {
    gdd?: any;               // 策划案阶段产物
    text_game?: any;         // 文游阶段产物
    film_spec?: any;         // 影游切片阶段产物
    [key: string]: any;
  };
  chat?: ProjectChatMessage[];
}
