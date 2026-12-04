/**
 * tools/base/task-tool.ts
 * 通用任务工具抽象基类 (Base Task Tool SSOT)
 *
 * 核心机制：
 * 1. 两次回调规范：
 *    - 第一次回调 onTaskId：任务认领即刻触发，交付语义化 taskId 给调用方；
 *    - 第二次回调 onResult：内部 Workflow 执行完成后异步触发，交付终态结果或错误；
 * 2. 内部结构：采用 Mastra 微内核原生的 Workflow 与 Step 设计，具备完整的步骤追踪与状态自洽；
 * 3. 工具组合 (Tool Composition)：支持父工具通过 callSubTool 安全嵌套调用子工具，自动维护父子任务追踪。
 */

import { EventEmitter } from 'events';
import { tool } from 'ai';
import { z } from 'zod';
import type { Workflow } from '@mastra/core/workflows';
import { withRunContext } from '../../utils/run-context.js';

/**
 * 任务工具双阶段回调契约
 */
export interface TaskToolCallbacks<TOutput> {
  /**
   * ⚡ 第一次回调：任务派发/认领时立即触发，交付 taskId
   */
  onTaskId: (taskId: string) => void | Promise<void>;

  /**
   * 🎯 第二次回调：内部工作流完全执行完毕后触发，交付终态结果或异常
   */
  onResult: (result: TaskResult<TOutput>) => void | Promise<void>;

  /**
   * (可选) 中间过程进度上报
   */
  onProgress?: (progress: { percent: number; note: string }) => void | Promise<void>;
}

/**
 * 任务终态结果载荷
 */
export interface TaskResult<TOutput> {
  taskId: string;
  toolName: string;
  success: boolean;
  data?: TOutput;
  error?: string;
  durationMs: number;
}

/**
 * 任务执行上下文 (透传给内部 Workflow 和 Step)
 */
export interface TaskExecutionContext {
  taskId: string;
  toolName: string;
  parentTaskId?: string;
  abortSignal?: AbortSignal;
  reflectionContext?: string;
  reportProgress: (percent: number, note: string) => void;
}

/**
 * 任务调度选项
 */
export interface TaskDispatchOptions {
  customTaskId?: string;
  parentTaskId?: string;
  mediaResumeRunId?: string;
  abortSignal?: AbortSignal;
}

/**
 * 通用任务工具抽象基类
 */
export abstract class BaseTaskTool<TInput, TOutput> extends EventEmitter {
  /** 工具唯一标识符 (如 "planner.screenplay_writer") */
  public abstract readonly toolName: string;

  /** 工具业务描述 */
  public abstract readonly description: string;

  /** 工具输入参数强类型 Zod 契约 (SSOT 单一事实来源) */
  public inputSchema?: z.ZodType<TInput, any, any>;

  /** 工具输出强类型 Zod 契约 (可选) */
  public outputSchema?: z.ZodType<TOutput, any, any>;

  /**
   * 声明单目标并发互斥键（多态扩展点，零调度器硬编码）：
   * - 返回 null（默认）：工具需要项目级独占排他执行；
   * - 返回具体实体键（如 `${projectId}:character:${id}`）：不同实体可按项目并发池受控并发，同实体严格互斥。
   */
  public resolveConcurrencyKey(_projectId: string, _input?: Record<string, any>): string | null {
    return null;
  }

  /**
   * 将当前物理工具输出为标准合规的 Mastra / AI SDK Tool 实体 (Mastra Tool SSOT)
   * 自动清洗为合规合法的下划线真名，大模型原生 Function Calling 直通底层
   */
  public toMastraTool() {
    return tool({
      description: this.description,
      inputSchema: this.inputSchema || (z.record(z.any()) as any),
    });
  }

  /**
   * 子类实现：构建内部执行的 Mastra Workflow (使用 Step 设计)
   * 支持传入任务输入参数，用于根据入参 (如正向生成 vs 局部精修) 动态选择执行流水线
   */
  protected abstract buildWorkflow(input?: TInput): Workflow<any, any>;

  /**
   * 生成全局唯一的语义化任务 ID
   */
  protected generateTaskId(parentTaskId?: string): string {
    const timestamp = Date.now();
    const rand = Math.random().toString(36).slice(2, 6);
    const sanitizedName = this.toolName.replace(/\./g, '_');
    return parentTaskId
      ? `task_${sanitizedName}_sub_${timestamp}_${rand}`
      : `task_${sanitizedName}_${timestamp}_${rand}`;
  }

  /**
   * 核心派发入口：监听/接收任务执行，刚性分两次回调
   */
  public async dispatch(
    input: TInput,
    callbacks: TaskToolCallbacks<TOutput>,
    options?: TaskDispatchOptions
  ): Promise<string> {
    const taskId = options?.customTaskId || this.generateTaskId(options?.parentTaskId);
    const startTime = Date.now();

    // -------------------------------------------------------------
    // ⚡ 第一次回调：立即认领任务，派发 taskId 给调用方 / 前端进行槽位挂载
    // -------------------------------------------------------------
    try {
      await callbacks.onTaskId(taskId);
      this.emit('task:accepted', { taskId, toolName: this.toolName, input });
    } catch (cbErr: any) {
      console.error(`[${this.toolName}] 第一次回调 onTaskId 异常:`, cbErr);
    }

    // -------------------------------------------------------------
    // 异步执行内部 Workflow (基于 Step 编排)
    // -------------------------------------------------------------
    const executionPromise = (async () => {
      let isExecutionSuccess = false;
      let finalResultPayload: TaskResult<TOutput> | null = null;

      try {
        // 刚性取消预检
        if (options?.abortSignal?.aborted) {
          throw new Error(`[${this.toolName}] 任务已被外部中止 (Aborted)`);
        }

        const context: TaskExecutionContext = {
          taskId,
          toolName: this.toolName,
          parentTaskId: options?.parentTaskId,
          abortSignal: options?.abortSignal,
          reflectionContext: (input as any)?._reflectionContext,
          reportProgress: (percent, note) => {
            try {
              callbacks.onProgress?.({ percent, note });
            } catch (pErr: any) {
              console.error(`[${this.toolName}] onProgress 回调异常:`, pErr);
            }
            this.emit('task:progress', { taskId, percent, note });
          },
        };

        // 1. 实例化内部 Workflow (传入 input 以支持按需路由至生成轨或精修轨)
        const workflow = this.buildWorkflow(input);

        // 2. 启动执行并透传 input 与 context (同时兼容 Mastra triggerData 与 inputData)
        const run = await workflow.createRun();
        const payload = {
          ...input,
          abortSignal: options?.abortSignal,
          _context: context,
        };
        const runResult = await withRunContext(
          {
            projectId: (input as any)?.projectId || 'global',
            runId: taskId,
            lane: 'interactive',
            idempotencyKey: (input as any)?.__idempotencyKey,
            mediaResumeRunId: options?.mediaResumeRunId,
            abortSignal: options?.abortSignal,
          },
          async () => {
            return await run.start({
              inputData: payload,
            });
          }
        );

        // 3. 提取执行结果：基于 Mastra 1.86.0 原生 runResult (status / result / steps)
        let finalData: any = runResult;
        if (runResult && typeof runResult === 'object') {
          if ((runResult as any).status === 'failed') {
            const errObj = (runResult as any).error;
            throw new Error(errObj?.message || String(errObj || '工作流执行失败'));
          }
          const stepsMap = (runResult as any).steps;
          if ((runResult as any).result !== undefined) {
            finalData = (runResult as any).result;
          } else if (stepsMap && typeof stepsMap === 'object') {
            const stepKeys = Object.keys(stepsMap);
            if (stepKeys.length > 0) {
              // 刚性遍历每个工序，若有任何中间工序失败，立即阻断
              for (const key of stepKeys) {
                const stepRes = stepsMap[key];
                if (stepRes?.status === 'failed') {
                  const errMsg = stepRes.error?.message || stepRes.error || `工序步骤 [${key}] 执行失败`;
                  throw new Error(errMsg);
                }
              }
              const lastKey = stepKeys[stepKeys.length - 1];
              const stepResult = stepsMap[lastKey];
              finalData = stepResult?.output !== undefined ? stepResult.output : stepResult;
            }
          }
        }

        // 4. 业务级刚性校验：绝不允许内部带着 success: false 的脏数据伪装成成功结果
        if (finalData && typeof finalData === 'object' && (finalData as any).success === false) {
          throw new Error((finalData as any).error || `[${this.toolName}] 内部工序执行返回失败标记`);
        }

        const durationMs = Date.now() - startTime;
        finalResultPayload = {
          taskId,
          toolName: this.toolName,
          success: true,
          data: finalData,
          durationMs,
        };
        isExecutionSuccess = true;
      } catch (err: any) {
        const durationMs = Date.now() - startTime;
        finalResultPayload = {
          taskId,
          toolName: this.toolName,
          success: false,
          error: err?.message || String(err),
          durationMs,
        };
        isExecutionSuccess = false;
      }

      // -------------------------------------------------------------
      // 🎯 第二次回调：执行完成，正交交付给调用方（防御外部回调异常污染工具状态）
      // -------------------------------------------------------------
      if (finalResultPayload) {
        try {
          await callbacks.onResult(finalResultPayload);
        } catch (cbErr: any) {
          console.error(
            `[${this.toolName}] 第二次回调 onResult 交付异常 (调用方代码抛出):`,
            cbErr
          );
        }

        if (isExecutionSuccess) {
          this.emit('task:completed', finalResultPayload);
        } else {
          this.emit('task:failed', finalResultPayload);
        }
      }
    })().catch((unhandledErr) => {
      console.error(`[${this.toolName}] 内部异步派发发生严重未捕获异常:`, unhandledErr);
    });

    // 返回的 Promise 要覆盖完整执行生命周期，避免上层调度器过早释放取消句柄。
    await executionPromise;
    return taskId;
  }

  /**
   * 统一执行门面 (与 dispatch 等价，支持对象入参)
   */
  public async execute(params: {
    input: TInput;
    callbacks: TaskToolCallbacks<TOutput>;
    options?: TaskDispatchOptions;
  }): Promise<string> {
    return this.dispatch(params.input, params.callbacks, params.options);
  }

  /**
   * 工具调用工具 (Tool Composition)：父工具安全嵌套调用子工具
   */
  public async callSubTool<SubInput, SubOutput>(
    subTool: BaseTaskTool<SubInput, SubOutput>,
    subInput: SubInput,
    currentContext: TaskExecutionContext,
    subCallbacks?: Partial<TaskToolCallbacks<SubOutput>>
  ): Promise<SubOutput> {
    return new Promise((resolve, reject) => {
      subTool.dispatch(
        subInput,
        {
          onTaskId: async (subTaskId) => {
            if (subCallbacks?.onTaskId) {
              await subCallbacks.onTaskId(subTaskId);
            }
          },
          onResult: async (result) => {
            if (subCallbacks?.onResult) {
              await subCallbacks.onResult(result);
            }
            if (result.success && result.data !== undefined) {
              resolve(result.data);
            } else {
              reject(new Error(`[${subTool.toolName}] 子工具执行失败: ${result.error}`));
            }
          },
          onProgress: subCallbacks?.onProgress,
        },
        {
          parentTaskId: currentContext.taskId,
          abortSignal: currentContext.abortSignal,
        }
      );
    });
  }
}
