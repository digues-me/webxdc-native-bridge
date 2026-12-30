import type { AssistantTaskSnapshot } from "chat-primitives/primitives";
import {
  buildAssistantTaskEnvelope as buildBaseEnvelope,
  type AssistantTaskEnvelope as BaseEnvelope,
} from "chat-primitives/webxdc";

export {
  MAX_TASK_PHRASES,
  MAX_TASK_RESULT_SUMMARY_CODE_POINTS,
  MAX_TASK_STATUS_LINE_CODE_POINTS,
  MAX_TASK_STEP_LABEL_CODE_POINTS,
  MAX_TASK_STEPS,
  MAX_TASK_TITLE_CODE_POINTS,
  TERMINAL_ASSISTANT_TASK_STATES,
  VALID_ASSISTANT_TASK_STATES,
  VALID_ASSISTANT_TASK_STEP_STATES,
  applyAssistantTaskTick,
  buildAssistantTaskSnapshot,
  buildAssistantTaskTick,
  isAssistantTaskStopAction,
  isAssistantTaskTerminalState,
  parseAssistantTaskSnapshot,
  parseAssistantTaskTick,
  parseIncomingAssistantTaskStopAction,
  reduceAssistantTaskUpdates,
  type AssistantTaskReducedState,
  type AssistantTaskSnapshot,
  type AssistantTaskSnapshotInput,
  type AssistantTaskState,
  type AssistantTaskStep,
  type AssistantTaskStepState,
  type AssistantTaskStopAction,
  type AssistantTaskTerminalState,
  type AssistantTaskTick,
  type AssistantTaskTickInput,
} from "chat-primitives/primitives";

export { getAssistantTaskXdcBuffer } from "chat-primitives/webxdc";

export type AssistantTaskEnvelope = BaseEnvelope & { document: string };

export function buildAssistantTaskEnvelope(
  snapshot: AssistantTaskSnapshot,
  opts?: { notify?: boolean },
): AssistantTaskEnvelope {
  return buildBaseEnvelope(snapshot, {
    includeDocument: true,
    notify: opts?.notify ?? snapshot.seq === 1,
  }) as AssistantTaskEnvelope;
}
